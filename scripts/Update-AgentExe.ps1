#Requires -Version 5.1
#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Updates hyperv-agent.exe on this Hyper-V host to the latest CI build.

.DESCRIPTION
  Standalone alternative to the agent's self-update button: resolves the
  newest hyperv-agent-<major>.<minor>.zip on the continuous release,
  verifies its SHA256 against SHA256SUMS.txt, verify-boots the candidate
  (--version must print exactly "hyperv-agent <v>"), stops the scheduled
  task, swaps the binary (current -> .bak, candidate -> in place, .bak
  restored on any failure), writes a pending upgrade-result.json marker
  the new boot claims for the /ops banner. Task handling is OFF by default
  (-NoTask defaults to true): the script starts agent.exe directly in its
  own window. Pass -NoTask:$false to stop/restart the scheduled task
  instead. The install dir defaults to the script's own folder, so a
  self-contained layout (updater beside agent.exe) needs no arguments.

  Run in an elevated PowerShell on the Hyper-V host itself.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\Update-AgentExe.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\Update-AgentExe.ps1 -NoTask:$false

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\Update-AgentExe.ps1 -Version '1.13' -Force
#>
[CmdletBinding()]
param(
  [string]$InstallDir = 'C:\hyperv-agent',
  [string]$TaskName = 'HyperVAgent',
  [string]$Version = '',
  [int]$OpsPort = 8889,
  [switch]$Force,
  [switch]$NoTask = $true
)

$ErrorActionPreference = 'Stop'

$ReleasesUrl = 'https://api.github.com/repos/entrapnet2/cloud-management/releases/tags/continuous'

function Get-ZipVersion([string]$Name) {
  $m = [regex]::Match($Name, '^hyperv-agent-(\d+)\.(\d+)\.zip$')
  if (-not $m.Success) { return $null }
  return @{ Major = [int]$m.Groups[1].Value; Minor = [int]$m.Groups[2].Value; Text = ('{0}.{1}' -f [int]$m.Groups[1].Value, [int]$m.Groups[2].Value) }
}

function Compare-ZipVersion($A, $B) {
  if ($A.Major -ne $B.Major) { return ($A.Major - $B.Major) }
  return ($A.Minor - $B.Minor)
}

function Get-AgentVersion([string]$Exe) {
  $out = & $Exe --version 2>&1
  if ($LASTEXITCODE -ne 0) { throw ('verify-boot failed: {0} exited with code {1}' -f $Exe, $LASTEXITCODE) }
  $m = [regex]::Match("$out".Trim(), '^hyperv-agent (\d+)\.(\d+)$')
  if (-not $m.Success) { throw ('verify-boot version mismatch: {0}' -f "$out".Trim()) }
  return ('{0}.{1}' -f [int]$m.Groups[1].Value, [int]$m.Groups[2].Value)
}

if ((-not $PSBoundParameters.ContainsKey('TaskName')) -and $env:AGENT_TASK_NAME) {
  $TaskName = $env:AGENT_TASK_NAME
}

if (-not $PSBoundParameters.ContainsKey('InstallDir')) {
  # Default to the script's own folder: the updater runs beside the
  # agent.exe it manages. Resolved here in the body, never as a param
  # default: param defaults bind in the caller's scope, where
  # $PSScriptRoot can be empty.
  $fromScript = $PSScriptRoot
  if ([string]::IsNullOrWhiteSpace($fromScript)) { $fromScript = (Get-Location).Path }
  $InstallDir = $fromScript
  Write-Host ('Install dir: {0} (script location; pass -InstallDir to override).' -f $InstallDir)
}

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$exe = Join-Path $InstallDir 'agent.exe'
if (-not (Test-Path $InstallDir)) { throw ('Install dir not found: {0} (fresh hosts: run scripts\\Install-Agent.ps1 first)' -f $InstallDir) }

$task = $null
if (-not $NoTask) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { throw ('Scheduled task not found: {0} (fresh hosts: run scripts\\Install-Agent.ps1 first)' -f $TaskName) }
}

Write-Host ('Release: {0}' -f $ReleasesUrl)
$release = Invoke-RestMethod -Uri $ReleasesUrl -Headers @{ Accept = 'application/vnd.github+json' } -UseBasicParsing
$assets = @($release.assets)
$shaAsset = $assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1
if (-not $shaAsset) { throw 'SHA256SUMS.txt not found on the continuous release; refusing update without checksums' }

if ($Version -ne '') {
  $want = ('hyperv-agent-{0}.zip' -f $Version)
  $zipAsset = $assets | Where-Object { $_.name -eq $want } | Select-Object -First 1
  if (-not $zipAsset) { throw ('version {0} not on the continuous release (want {1})' -f $Version, $want) }
  $target = Get-ZipVersion $zipAsset.name
} else {
  $best = $null
  foreach ($a in $assets) {
    $v = Get-ZipVersion ([string]$a.name)
    if ($v -eq $null) { continue }
    if (($best -eq $null) -or ((Compare-ZipVersion $v $best) -gt 0)) { $best = $v; $zipAsset = $a }
  }
  if ($best -eq $null) { throw 'no hyperv-agent-<major>.<minor>.zip on the continuous release' }
  $target = $best
}
Write-Host ('Target: {0} ({1})' -f $target.Text, $zipAsset.name)

function Test-AgentAlive {
  return @(Get-Process -Name 'agent' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) })
}

function Start-AgentNow {
  if ($NoTask) {
    Write-Host 'Starting agent directly (no scheduled task)...'
    try {
      $proc = Start-Process -FilePath $exe -WorkingDirectory $InstallDir -PassThru
    } catch {
      throw ('could not start agent directly: {0}' -f $_.Exception.Message)
    }
    Start-Sleep -Seconds 5
    if ($proc.HasExited) { throw 'agent exited immediately; run it in a console to see the error' }
  } else {
    Write-Host ('Starting task {0}...' -f $TaskName)
    Start-ScheduledTask -TaskName $TaskName | Out-Null
    Start-Sleep -Seconds 5
  }
  $alive = Test-AgentAlive
  if ($alive.Count -eq 0) { throw 'agent process not running after start; check upgrade.log and the task history' }
  $ok = $false
  for ($i = 0; $i -lt 12; $i++) {
    try {
      $r = Invoke-WebRequest -Uri ('http://127.0.0.1:{0}/ops/vms' -f $OpsPort) -UseBasicParsing -TimeoutSec 5
      if ($r.StatusCode -eq 200) { $ok = $true; break }
    } catch { }
    Start-Sleep -Seconds 5
  }
  if ($ok) {
    Write-Host ('Agent {0} running and answering on 127.0.0.1:{1}.' -f $target.Text, $OpsPort) -ForegroundColor Green
  } else {
    Write-Host ('Agent process is up but /ops/vms did not answer (port {0}?); continuing.' -f $OpsPort) -ForegroundColor Yellow
  }
}

$current = $null
if (Test-Path $exe) {
  $current = Get-AgentVersion $exe
  Write-Host ('Current: {0}' -f $current)
  $cv = Get-ZipVersion ('hyperv-agent-{0}.zip' -f $current)
  if ((-not $Force) -and ($cv -ne $null) -and ((Compare-ZipVersion $target $cv) -le 0)) {
    Write-Host ('Up to date ({0}). Pass -Force to reinstall.' -f $current) -ForegroundColor Green
    if ((Test-AgentAlive).Count -gt 0) {
      Write-Host 'Agent is already running; nothing to do.'
      return
    }
    Write-Host 'Agent is not running; starting it.'
    Start-AgentNow
    return
  }
} else {
  Write-Host 'No agent.exe in place; installing fresh.'
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ('hv-update-{0}' -f [Guid]::NewGuid().ToString('N'))
New-Item $tmp -ItemType Directory | Out-Null
try {
  $zipPath = Join-Path $tmp $zipAsset.name
  $shaPath = Join-Path $tmp 'SHA256SUMS.txt'
  Write-Host 'Downloading zip...'
  Invoke-WebRequest -Uri $zipAsset.browser_download_url -OutFile $zipPath -UseBasicParsing
  Write-Host 'Downloading checksums...'
  Invoke-WebRequest -Uri $shaAsset.browser_download_url -OutFile $shaPath -UseBasicParsing
  $expected = $null
  foreach ($line in (Get-Content $shaPath)) {
    $m = [regex]::Match($line, '^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$')
    if (-not $m.Success) { continue }
    if ($m.Groups[2].Value.Split('/')[ -1 ] -eq $zipAsset.name) { $expected = $m.Groups[1].Value.ToLower() }
  }
  if (-not $expected) { throw ('hash entry for {0} not found in SHA256SUMS.txt; the continuous release may be mid-publish, retry in a few minutes' -f $zipAsset.name) }
  $actual = (Get-FileHash -Algorithm SHA256 -Path $zipPath).Hash.ToLower()
  if ($actual -ne $expected) { throw ('hash mismatch for {0}: zip does not match SHA256SUMS.txt' -f $zipAsset.name) }
  Write-Host 'Hash OK.'

  $stage = Join-Path $tmp 'stage'
  New-Item $stage -ItemType Directory | Out-Null
  Expand-Archive -Path $zipPath -DestinationPath $stage -Force
  $candidate = Join-Path $stage 'agent.exe'
  if (-not (Test-Path $candidate)) { throw 'agent.exe not found in the downloaded zip' }
  $booted = Get-AgentVersion $candidate
  if ($booted -ne $target.Text) { throw ('candidate booted as {0}, want {1}' -f $booted, $target.Text) }
  Write-Host ('Candidate verify-boot OK ({0}).' -f $booted)

  if ($NoTask) {
    Write-Host 'Stopping local agent processes...'
  } else {
    Write-Host ('Stopping task {0}...' -f $TaskName)
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
  }
  $deadline = (Get-Date).AddSeconds(60)
  do {
    $procs = @(Get-Process -Name 'agent' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) })
    if ($procs.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  $procs = @(Get-Process -Name 'agent' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) })
  if ($procs.Count -gt 0) {
    Write-Host ('{0} agent process(es) still alive; stopping.' -f $procs.Count) -ForegroundColor Yellow
    $procs | Stop-Process -Force
    Start-Sleep -Seconds 2
  }

  $bak = "$exe.bak"
  $swapped = $false
  try {
    if (Test-Path $exe) {
      if (Test-Path $bak) { Remove-Item -Force $bak }
      Move-Item -Force -Path $exe -Destination $bak
      $swapped = $true
    }
    Move-Item -Force -Path $candidate -Destination $exe
    $placed = Get-AgentVersion $exe
    if ($placed -ne $target.Text) { throw ('in-place binary booted as {0}, want {1}' -f $placed, $target.Text) }
    $check = Join-Path $stage 'Test-AgentSelfCheck.ps1'
    if (Test-Path $check) { Move-Item -Force -Path $check -Destination (Join-Path $InstallDir 'Test-AgentSelfCheck.ps1') }
    Write-Host ('Placed {0} ({1}).' -f $exe, $placed)
  } catch {
    if ($swapped -and (Test-Path $bak)) { Move-Item -Force -Path $bak -Destination $exe }
    throw
  }

  $marker = @{ from = $current; to = $target.Text; at = (Get-Date -Format o); restart = 'pending' }
  $marker | ConvertTo-Json | Set-Content -Path (Join-Path $InstallDir 'upgrade-result.json') -Encoding utf8

  Start-AgentNow
} finally {
  if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}
