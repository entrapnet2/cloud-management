#Requires -Version 5.1
#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Installs the hyperv-agent on a Hyper-V host as a startup Scheduled Task.

.DESCRIPTION
  Copies agent/ to C:\hyperv-agent (override with -InstallDir), installs
  its npm dependencies, writes a locked-down wrapper holding this host's
  HOST_SECRET / NEGOTIATE_URL / HYPERV_HOST_ID, and registers a SYSTEM
  task that starts at boot and restarts on failure. Run in an elevated
  PowerShell on the Hyper-V host itself.

  Prerequisites on the host: Node.js 20 LTS (https://nodejs.org) and the
  Hyper-V PowerShell module (present by default with the Hyper-V role).
  Outbound HTTPS to Azure Web PubSub must be reachable.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\Install-Agent.ps1 `
    -HostId host-1 -HostSecret 9f2c... -NegotiateUrl https://portal.example.com/negotiate

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\Install-Agent.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [string]$HostId = $env:COMPUTERNAME,
  [string]$HostSecret,
  [string]$NegotiateUrl,
  [string]$InstallDir = "C:\hyperv-agent",
  [string]$AgentSource = (Join-Path (Split-Path (Split-Path $MyInvocation.MyCommand.Path -Parent) -Parent) "agent"),
  [string]$TaskName = "HyperVAgent",
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

function Remove-AgentInstall([string]$Dir, [string]$Name) {
  $task = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
  if ($task) {
    Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $Name -Confirm:$false
    Write-Host "Removed scheduled task $Name." -ForegroundColor DarkGray
  }
  if (Test-Path $Dir) {
    Remove-Item $Dir -Recurse -Force
    Write-Host "Removed $Dir." -ForegroundColor DarkGray
  }
}

function Invoke-InstallAgent {
  param(
    [string]$HostId,
    [string]$HostSecret,
    [string]$NegotiateUrl,
    [string]$InstallDir,
    [string]$AgentSource,
    [string]$TaskName
  )

foreach ($p in @("HostSecret", "NegotiateUrl")) {
  if ([string]::IsNullOrWhiteSpace((Get-Variable -Scope Local $p -ValueOnly))) {
    throw "Missing -$p. Example: -HostSecret <from .env HOST_SECRETS> -NegotiateUrl https://<portal>/negotiate (HostId defaults to this machine's name: $env:COMPUTERNAME)"
  }
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  throw "Node.js not found. Install Node.js 20 LTS from https://nodejs.org, reopen an elevated PowerShell, and re-run this script."
}
$nodeVersion = (& node --version) 2>$null
if ($nodeVersion -notmatch "^v(2\d|20)\.") {
  Write-Host "Warning: $nodeVersion found; Node.js 20 LTS is recommended." -ForegroundColor Yellow
}

$npm = Get-Command npm -ErrorAction SilentlyContinue
if (-not $npm) { throw "npm not found next to node. Reinstall Node.js 20 LTS (includes npm)." }

if (-not (Test-Path (Join-Path $AgentSource "src\agent.js"))) {
  throw "Agent source not found at $AgentSource. Run from the repo, or pass -AgentSource <path-to-agent-dir>."
}

$hypervModule = Get-WindowsFeature -Name Hyper-V -ErrorAction SilentlyContinue
if ($hypervModule -and -not $hypervModule.Installed) {
  throw "Hyper-V role is not installed on this machine. Install it first (Server Manager -> Add Roles)."
}

# Fresh copy so upgrades never mix old and new files.
if (Test-Path $InstallDir) { Remove-Item $InstallDir -Recurse -Force }
New-Item $InstallDir -ItemType Directory | Out-Null
Copy-Item (Join-Path $AgentSource "src") (Join-Path $InstallDir "src") -Recurse
Copy-Item (Join-Path $AgentSource "package.json") (Join-Path $InstallDir "package.json")
& npm install --omit=dev --prefix $InstallDir --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw "npm install failed in $InstallDir." }

# Wrapper holds the secrets; locked to SYSTEM + Administrators.
$wrapper = Join-Path $InstallDir "run-agent.ps1"
# Build wrapper lines as plain assignments first: string concatenation
# with + inside an array literal after a comma is unreliable, so the
# array below holds only finished variables.
$wStop    = '$ErrorActionPreference = "Stop"'
$wHost    = '$env:HYPERV_HOST_ID = ''' + ($HostId -replace "'", "''") + ''''
$wSecret  = '$env:HOST_SECRET = ''' + ($HostSecret -replace "'", "''") + ''''
$wUrl     = '$env:NEGOTIATE_URL = ''' + ($NegotiateUrl -replace "'", "''") + ''''
$wDir     = 'Set-Location "' + $InstallDir + '"'
$wTask    = '$env:AGENT_TASK_NAME = ''' + ($TaskName -replace "'", "''") + ''''
$wRun     = '& node "' + (Join-Path $InstallDir "src\agent.js") + '"'
$wrapperContent = @($wStop, $wHost, $wSecret, $wUrl, $wDir, $wTask, $wRun)
Set-Content $wrapper ($wrapperContent -join "`r`n") -Encoding UTF8
icacls $wrapper /inheritance:r /grant:r "SYSTEM:(R)" "Administrators:(R)" | Out-Null

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$wrapper`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit 0
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 5

$info = Get-ScheduledTaskInfo -TaskName $TaskName
$state = (Get-ScheduledTask -TaskName $TaskName).State
Write-Host "Task $TaskName state: $state; last run: $($info.LastRunTime), result: $($info.LastTaskResult)" -ForegroundColor Green
Write-Host "Verify in the portal: this host's VMs appear and a test power action on a spare VM completes with live logs."
Write-Host "Agent files live in $InstallDir (wrapper $wrapper holds this host's secret)."
}

# Run when executed as a script (-File); skip when dot-sourced for testing.
if ($MyInvocation.InvocationName -ne ".") {
  if ($Uninstall) {
    Remove-AgentInstall $InstallDir $TaskName
    Write-Host "Uninstalled." -ForegroundColor Green
  } else {
    Invoke-InstallAgent -HostId $HostId -HostSecret $HostSecret -NegotiateUrl $NegotiateUrl -InstallDir $InstallDir -AgentSource $AgentSource -TaskName $TaskName
  }
}
