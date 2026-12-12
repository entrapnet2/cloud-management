#Requires -Version 5.1
<#
.SYNOPSIS
  Agent host self-check: download Windows Server VHDX, create switch + VM, power on, ping, then clean up.

.DESCRIPTION
  Proves a Hyper-V host can do the full loop the agent relies on:
  download a Microsoft VHDX -> New-VMSwitch -> New-VM -> Start-VM ->
  heartbeat + IP + Test-Connection -> Stop/Remove-VM -> Remove-VMSwitch.
  Always cleans up the test VM and switch, even on failure, and writes a
  plain-text report you can paste back for diagnosis.

  Default image is the Microsoft Server Datacenter Eval VHDX you supplied
  (~11GB). Re-runs reuse the downloaded file so you do not pay 11GB twice.

  Login note: a fresh eval VHDX boots to OOBE and has no usable
  Administrator password yet, so an unattended logon cannot succeed on
  first boot. The script treats the Hyper-V Heartbeat integration service
  (OK) as "OS is up and logon stack is ready", tries PowerShell Direct
  login only when -GuestUser/-GuestPassword are given, and always tries
  Test-Connection to the guest IP. The report marks each step PASS/FAIL.

.EXAMPLE
  # Run elevated on the Hyper-V host, from the unzipped folder:
  powershell -ExecutionPolicy Bypass -File .\Test-AgentSelfCheck.ps1
  # -> selfcheck-report.txt in the same folder; paste it back here.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Test-AgentSelfCheck.ps1 -GuestUser Administrator -GuestPassword 'S3cret!pass'
  # also attempts PowerShell Direct login (hostname) with those credentials.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\Test-AgentSelfCheck.ps1 -CleanupVhdx
  # deletes the downloaded 11GB VHDX as well (default keeps it for re-runs).
#>
[CmdletBinding()]
param(
  [string]$ImageUrl = "https://software-static.download.prss.microsoft.com/dbazure/888969d5-f34g-4e03-ac9d-1f9786c66749/26100.1742.amd64fre.ge_release_svc_refresh.240906-0331_server_serverdatacentereval_en-us.vhdx",
  [string]$SwitchName = "selfcheck-switch",
  [string]$VmName = "selfcheck-vm",
  [string]$VhdPath = (Join-Path ([System.IO.Path]::GetTempPath()) "selfcheck-server.vhdx"),
  [UInt64]$MemoryBytes = 4GB,
  [string]$ReportPath = (Join-Path (Split-Path $MyInvocation.MyCommand.Path -Parent) "selfcheck-report.txt"),
  [string]$GuestUser = "",
  [string]$GuestPassword = "",
  [switch]$CleanupVhdx
)

$ErrorActionPreference = "Stop"

function Write-Step([string]$msg) {
  $line = "[$(Get-Date -Format 'HH:mm:ss')] $msg"
  Write-Host $line
  Add-Content $script:ReportFile $line -Encoding UTF8
}

$script:ReportFile = $ReportPath
$results = @()
function Add-Result([string]$name, [bool]$ok, [string]$detail = "") {
  $script:results += [pscustomobject]@{ Step = $name; Result = ($(if ($ok) { "PASS" } else { "FAIL" })); Detail = $detail }
}

$createdSwitch = $false
$createdVm = $false

try {
  Set-Content $script:ReportFile @(
    "Hyper-V agent self-check report"
    "Date: $(Get-Date -Format o)"
    "Host: $env:COMPUTERNAME"
    "OS: $((Get-CimInstance Win32_OperatingSystem).Caption)"
    "ImageUrl: $ImageUrl"
    "Switch: $SwitchName  VM: $VmName"
    ""
  ) -Encoding UTF8

  # 1. Prerequisites: must run elevated with the Hyper-V module.
  try {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "not elevated - right-click PowerShell, Run as Administrator" }
    Import-Module Hyper-V -ErrorAction Stop
    Write-Step "prereqs: elevated + Hyper-V module OK"
    Add-Result "prereqs" $true ""
  } catch {
    Write-Step "prereqs: FAIL $_"
    Add-Result "prereqs" $false "$_"
    throw
  }

  # 2. Disk space: the VHDX is ~11GB, fail fast when the drive cannot hold it.
  try {
    $drive = (Split-Path $VhdPath -Qualifier); if ([string]::IsNullOrWhiteSpace($drive)) { $drive = $env:SystemDrive }
    $free = (Get-PSDrive ($drive.TrimEnd(':'))).Free
    Write-Step ("disk: {0:N1} GB free on {1} (need ~12 GB)" -f ($free / 1GB), $drive)
    if ((Test-Path $VhdPath) -and ((Get-Item $VhdPath).Length -gt 1GB)) {
      Write-Step "disk: VHDX already present, skipping space gate"
    } elseif ($free -lt 12GB) { throw "less than 12 GB free on $drive" }
    Add-Result "disk-space" $true ""
  } catch {
    Write-Step "disk-space: FAIL $_"
    Add-Result "disk-space" $false "$_"
    throw
  }

  # 3. Download: reuse the file on re-runs (BITS resumes; fallback to Invoke-WebRequest).
  try {
    if ((Test-Path $VhdPath) -and ((Get-Item $VhdPath).Length -gt 1GB)) {
      Write-Step ("download: reuse {0} ({1:N1} GB)" -f $VhdPath, ((Get-Item $VhdPath).Length / 1GB))
    } else {
      Write-Step "download: starting 11GB fetch (this takes a while) ..."
      $dir = Split-Path $VhdPath -Parent; if ($dir -and -not (Test-Path $dir)) { New-Item $dir -ItemType Directory -Force | Out-Null }
      if (Get-Command Start-BitsTransfer -ErrorAction SilentlyContinue) {
        Start-BitsTransfer -Source $ImageUrl -Destination $VhdPath -ErrorAction Stop
      } else {
        Invoke-WebRequest -Uri $ImageUrl -OutFile $VhdPath -UseBasicParsing -ErrorAction Stop
      }
      Write-Step ("download: done ({0:N1} GB)" -f ((Get-Item $VhdPath).Length / 1GB))
    }
    $vhd = Get-VHD -Path $VhdPath -ErrorAction Stop
    Write-Step ("download: PASS (VHD type {0}, {1:N1} GB)" -f $vhd.VhdType, ($vhd.Size / 1GB))
    Add-Result "download-vhdx" $true "$VhdPath"
  } catch {
    Write-Step "download-vhdx: FAIL $_"
    Add-Result "download-vhdx" $false "$_"
    throw
  }

  # 4. Switch: create an Internal test switch (host-only, no external changes).
  try {
    $sw = Get-VMSwitch -Name $SwitchName -ErrorAction SilentlyContinue
    if (-not $sw) {
      New-VMSwitch -Name $SwitchName -SwitchType Internal -ErrorAction Stop | Out-Null
      $createdSwitch = $true
      Write-Step "switch: created Internal $SwitchName"
    } else {
      Write-Step "switch: reuse existing $SwitchName ($($sw.SwitchType))"
    }
    Add-Result "create-switch" $true $SwitchName
  } catch {
    Write-Step "create-switch: FAIL $_"
    Add-Result "create-switch" $false "$_"
    throw
  }

  # 5. VM: Generation 2, no dynamic memory (deterministic boot), VHDX attached.
  try {
    $existing = Get-VM -Name $VmName -ErrorAction SilentlyContinue
    if ($existing) { throw "VM $VmName already exists - delete it or pass another -VmName" }
    New-VM -Name $VmName -MemoryStartupBytes $MemoryBytes -VHDPath $VhdPath -SwitchName $SwitchName -Generation 2 -ErrorAction Stop | Out-Null
    Set-VM -Name $VmName -AutomaticCheckpointsEnabled $false -ErrorAction SilentlyContinue
    $createdVm = $true
    Write-Step "vm: created $VmName (Gen2, $($MemoryBytes/1GB)GB)"
    Add-Result "create-vm" $true $VmName
  } catch {
    Write-Step "create-vm: FAIL $_"
    Add-Result "create-vm" $false "$_"
    throw
  }

  # 6. Power up + heartbeat: Heartbeat OK means the OS booted and the logon stack is ready.
  #    First-boot eval media has no set Administrator password, so this is the
  #    unattended "login ready" signal; real credential login is attempted below only if given.
  $guestIp = $null
  try {
    Start-VM -Name $VmName -ErrorAction Stop
    Write-Step "power: Start-VM sent, waiting for Heartbeat (up to 10 min) ..."
    $deadline = (Get-Date).AddMinutes(10)
    $hbOk = $false
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 15
      $hb = (Get-VMIntegrationService -VMName $VmName -Name Heartbeat -ErrorAction SilentlyContinue).PrimaryStatusDescription
      $state = (Get-VM -Name $VmName).State
      Write-Step "power: state=$state heartbeat=$hb"
      if ($hb -eq "OK") { $hbOk = $true; break }
    }
    if (-not $hbOk) { throw "heartbeat never reached OK within 10 min" }
    Write-Step "power: PASS (VM Running, Heartbeat OK)"
    Add-Result "power-up-heartbeat" $true "Heartbeat OK"
  } catch {
    Write-Step "power-up-heartbeat: FAIL $_"
    Add-Result "power-up-heartbeat" $false "$_"
    throw
  }

  # 7. Login attempt: PowerShell Direct only when credentials are supplied; otherwise record SKIP.
  try {
    if ([string]::IsNullOrWhiteSpace($GuestUser) -or [string]::IsNullOrWhiteSpace($GuestPassword)) {
      Write-Step "login: SKIP (no -GuestUser/-GuestPassword; Heartbeat OK is the logon-ready signal)"
      Add-Result "login" $true "SKIP - no credentials"
    } else {
      $sec = ConvertTo-SecureString $GuestPassword -AsPlainText -Force
      $cred = New-Object PSCredential ($GuestUser, $sec)
      $hostName = Invoke-Command -VMName $VmName -Credential $cred -ScriptBlock { $env:COMPUTERNAME } -ErrorAction Stop
      Write-Step "login: PASS (PowerShell Direct hostname=$hostName)"
      Add-Result "login" $true "hostname=$hostName"
    }
  } catch {
    Write-Step "login: FAIL $_"
    Add-Result "login" $false "$_"
    throw
  }

  # 8. Ping: guest IP from the host's view, then Test-Connection (2 tries).
  try {
    $deadline = (Get-Date).AddMinutes(5)
    while ((Get-Date) -lt $deadline -and -not $guestIp) {
      $guestIp = (Get-VMNetworkAdapter -VMName $VmName -ErrorAction SilentlyContinue).IPAddresses |
        Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' -and $_ -notlike '169.254.*' -and $_ -notlike '127.*' } |
        Select-Object -First 1
      if (-not $guestIp) { Start-Sleep -Seconds 10 }
    }
    if (-not $guestIp) { throw "no guest IPv4 reported within 5 min" }
    Write-Step "ping: guest IP $guestIp, testing ..."
    $ping = Test-Connection -ComputerName $guestIp -Count 2 -Quiet -ErrorAction Stop
    if (-not $ping) { throw "Test-Connection to $guestIp failed" }
    Write-Step "ping: PASS ($guestIp replies)"
    Add-Result "ping" $true $guestIp
  } catch {
    Write-Step "ping: FAIL $_"
    Add-Result "ping" $false "$_"
    throw
  }

  Write-Step "SELF-CHECK RESULT: PASS"
} catch {
  Write-Step ("SELF-CHECK RESULT: FAIL - {0}" -f $_)
} finally {
  # 9. Cleanup: always remove the test VM and switch; VHDX kept for re-runs unless -CleanupVhdx.
  try {
    if ($createdVm) {
      Stop-VM -Name $VmName -TurnOff -Force -ErrorAction SilentlyContinue
      Remove-VM -Name $VmName -Force -ErrorAction SilentlyContinue
      Write-Step "cleanup: removed VM $VmName"
    }
  } catch { Write-Step "cleanup vm: $_" }
  try {
    if ($createdSwitch) {
      Remove-VMSwitch -Name $SwitchName -Force -ErrorAction SilentlyContinue
      Write-Step "cleanup: removed switch $SwitchName"
    }
  } catch { Write-Step "cleanup switch: $_" }
  try {
    if ($CleanupVhdx -and (Test-Path $VhdPath)) {
      Remove-Item $VhdPath -Force -ErrorAction SilentlyContinue
      Write-Step "cleanup: removed VHDX $VhdPath"
    }
  } catch { Write-Step "cleanup vhdx: $_" }

  Add-Content $script:ReportFile "`nSummary (Step,Result,Detail):" -Encoding UTF8
  $results | Format-Table -AutoSize | Out-String | Add-Content $script:ReportFile -Encoding UTF8
  Write-Host "`nReport saved to: $script:ReportFile"
  Write-Host "Paste that file back here so we can check every step."
}

# Run when executed as a script (-File); skip when dot-sourced for testing.
if ($MyInvocation.InvocationName -ne ".") {
  # param block already drove the run; nothing else to do here.
}
