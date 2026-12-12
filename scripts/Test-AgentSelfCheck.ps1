#Requires -Version 5.1
<#
.SYNOPSIS
  Agent host self-check: prove the agent itself can provision, power, and serve.

.DESCRIPTION
  This script tests the agent — it does not provision anything on its own.
  Every mutation goes through the agent's loopback API: creating the test
  switch and the test VM goes through POST /provision/start, power-on goes
  through POST /ops/power, the IP hint comes from GET /ops/suggest-range,
  and the Windows image downloads through the agent's own fetch-to-cache
  (so a later provision of the same URL is a cache hit). Only read-only
  checks (Get-VM, heartbeat, Test-Connection) and the final cleanup run
  locally — the agent API intentionally has no delete endpoints, so
  removing the test VM/switch is harness-side and always runs, even on
  failure. A plain-text report is written for pasting back for diagnosis.

  Default image is the Microsoft Server Datacenter Eval VHDX you supplied
  (~11GB). The first run pays the download once into the agent images
  dir; re-runs are fast.

  First boot is fully automatic: the script boots a differencing child of
  the agent-cached VHDX (the shared cache is never mutated) and injects
  your answer file offline into Windows\Panther before first boot, the
  same two commands as a manual run. Pass -GuestPassword matching the
  Administrator password in that file and the script also assigns the
  guest IP plus the host vNIC address and opens ICMP, so ping and
  PowerShell Direct login are real end-to-end proofs. Pass
  -UnattendXmlUrl "" to skip injection (boot then stops at OOBE, as
  before).

.EXAMPLE
  # Run elevated on the Hyper-V host, from the unzipped folder
  # (-GuestPassword must match the Administrator password in your
  # answer file):
  powershell -ExecutionPolicy Bypass -File .\Test-AgentSelfCheck.ps1 -GuestPassword 'the-password-in-your-unattend-file'
  # -> selfcheck-report.txt in the same folder; paste it back here.
#>
[CmdletBinding()]
param(
  [string]$ImageUrl = "https://software-static.download.prss.microsoft.com/dbazure/888969d5-f34g-4e03-ac9d-1f9786c66749/26100.1742.amd64fre.ge_release_svc_refresh.240906-0331_server_serverdatacentereval_en-us.vhdx",
  [string]$SwitchName = "selfcheck-switch",
  [string]$Customer = "SELFCHECK",
  [string]$Server = "TEST",
  [string]$Memory = "4GB",
  [string]$AgentDir = "",
  [string]$ReportPath = "",
  [string]$GuestUser = "",
  [string]$GuestPassword = "",
  [string]$UnattendXmlUrl = "https://d-ms.ai/monitor/ad_unattended.xml",
  [int]$TimeoutMinutes = 90
)

$ErrorActionPreference = "Stop"

# Param defaults evaluate in the caller's scope (and before any script
# scope exists), so neither $MyInvocation nor $PSScriptRoot may appear up
# there — both come back empty in some hosts (console launch, ISE, jobs).
# Resolve lazily here instead, with a chain that always lands somewhere.
$script:ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } elseif ($MyInvocation.MyCommand.Path) { Split-Path $MyInvocation.MyCommand.Path -Parent } else { (Get-Location).Path }
if ([string]::IsNullOrWhiteSpace($ReportPath)) { $ReportPath = Join-Path $script:ScriptDir "selfcheck-report.txt" }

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

# The agent keeps its VHDs in <agentDir>\images with cache names the agent
# assigns; the self-check never invents paths — it reads the agent state
# (catalog, custom URL history, cached files) for the report only.
function Get-AgentDir([string]$hint) {
  if (-not [string]::IsNullOrWhiteSpace($hint)) {
    if (Test-Path $hint -PathType Leaf) { return Split-Path $hint -Parent }
    return $hint
  }
  if (Test-Path (Join-Path $script:ScriptDir "agent.exe")) { return $script:ScriptDir }
  if (Test-Path "C:\hyperv-agent\agent.exe") { return "C:\hyperv-agent" }
  return $script:ScriptDir
}

# One loopback call with the body preserved on HTTP errors (the agent
# answers 400/503 with a plain-text reason the report should quote).
function Invoke-AgentApi([string]$Method, [string]$Url, [hashtable]$Form) {
  # Loopback must never go through a machine proxy/PAC: a proxy entry that
  # only matches some URL shapes (or a broken PAC) surfaces as a client-side
  # UriFormatException, and loopback has no business leaving the host anyway.
  # Bypassed around API calls only and restored after, so the image download
  # keeps the system proxy (BITS never uses this path).
  $prevProxy = [System.Net.WebRequest]::DefaultWebProxy
  try {
    try {
      $bypass = New-Object System.Net.WebProxy
      $bypass.BypassProxyOnLocal = $true
      [System.Net.WebRequest]::DefaultWebProxy = $bypass
    } catch { }
    if ($Method -eq "GET") {
      $r = Invoke-RestMethod -Uri $Url -Method Get -UseBasicParsing -TimeoutSec 60
    } else {
      $body = ($Form.GetEnumerator() | ForEach-Object { "$($_.Key)=$([Uri]::EscapeDataString([string]$_.Value))" }) -join "&"
      $r = Invoke-RestMethod -Uri $Url -Method Post -Body $body -ContentType "application/x-www-form-urlencoded" -UseBasicParsing -TimeoutSec 60
    }
    return @{ ok = $true; status = 200; json = $r; raw = "" }
  } catch {
    $code = $null; $text = $_.Exception.Message
    try {
      $resp = $_.Exception.Response
      if ($resp) {
        $code = [int]$resp.StatusCode
        $sr = New-Object IO.StreamReader($resp.GetResponseStream())
        $text = $sr.ReadToEnd(); $sr.Close()
      }
    } catch { }
    if ([string]::IsNullOrWhiteSpace($text) -and $_.ErrorDetails) { $text = $_.ErrorDetails.Message }
    $typeName = ""
    try {
      $typeName = $_.Exception.GetType().FullName
      if ($_.FullyQualifiedErrorId) { $typeName += " [$($_.FullyQualifiedErrorId)]" }
    } catch { }
    if ($typeName) { $text = "$typeName :: $text" }
    return @{ ok = $false; status = $code; json = $null; raw = "$text" }
  } finally {
    try { [System.Net.WebRequest]::DefaultWebProxy = $prevProxy } catch { }
  }
}

# Poll a provision or power job to a terminal state. Parked counts as
# failure here: the self-check image is a VHDX, so parking means something
# is wrong (an ISO would park for manual setup by design).
function Wait-AgentRun([string]$StatusUrl, [string]$Id, [int]$TimeoutMin, [string]$What) {
  $deadline = (Get-Date).AddMinutes($TimeoutMin)
  $last = $null
  # Build the poll URL by concatenation with an escaped id: interpolation
  # hides unprintable characters that break System.Uri parsing, and the
  # logged lengths make them visible instead of a mystery "Invalid URI".
  $pollUrl = $StatusUrl + "?id=" + [Uri]::EscapeDataString([string]$Id)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 15
    $r = Invoke-AgentApi GET $pollUrl
    if (-not $r.ok) { Write-Step "$What`: status check HTTP $($r.status) ($($r.raw)) url=$pollUrl (base len $($StatusUrl.Length) id len $([string]$Id).Length)"; continue }
    $last = $r.json
    Write-Step "$What`: $($last.status) ..."
    if ($last.status -eq "done") { return $last }
    if ($last.status -eq "failed" -or $last.status -eq "parked") {
      $tail = @($last.log | Select-Object -Last 20) -join "`n"
      throw "$What ended as $($last.status):`n$tail"
    }
  }
  throw "$What timed out after $TimeoutMin min"
}

$createdSwitch = $false
$createdVm = $false
$composedName = $null
$fetchComposedName = $null
$childVhd = $null
$hostIpAdded = $false
$hostIp = $null
$hostNic = $null

# Agent cache file name, byte-identical to the agent's os-images
# cachePathFor: sha256 hex of the URL (first 16) + sanitized basename.
function Get-AgentCacheFileName([string]$Url) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $digest = ([BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Url)))).Replace("-", "").ToLowerInvariant().Substring(0, 16)
  } finally { $sha.Dispose() }
  $base = ""
  try {
    $uri = [Uri]$Url
    $segs = $uri.AbsolutePath.Split("/", [StringSplitOptions]::RemoveEmptyEntries)
    if ($segs.Count -gt 0) { $base = $segs[-1] }
  } catch { $base = "" }
  if ([string]::IsNullOrEmpty($base)) {
    $t = ($Url.Split("?")[0].Split("#")[0].Split("/") | Where-Object { $_ -ne "" } | Select-Object -Last 1)
    if ($t) { $base = $t }
  }
  try { $base = [System.Uri]::UnescapeDataString($base) } catch { }
  $base = $base -replace '[\\/:*?"<>|]', '_' -replace '\s+', '_' -replace '^\.+', ''
  if ([string]::IsNullOrEmpty($base)) { $base = "image.bin" }
  return "${digest}-${base}"
}

# Offline unattend injection without touching the shared agent cache:
# boot a differencing child of the cached VHDX, mount it, drop the
# answer file into Windows\Panther, dismount. Writes land in the child
# blocks only; the parent bytes never change.
function Install-UnattendToVhd([string]$ParentPath, [string]$ChildPath, [string]$UnattendUrl) {
  New-VHD -ParentPath $ParentPath -Path $ChildPath -Differencing -ErrorAction Stop | Out-Null
  Mount-VHD -Path $ChildPath -ErrorAction Stop
  $tempLetters = @()
  try {
    $disk = Get-DiskImage -ImagePath $ChildPath -ErrorAction Stop | Get-Disk -ErrorAction Stop
    $used = @(Get-Volume -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter } | ForEach-Object { [string]$_.DriveLetter })
    $pool = @("T", "U", "V", "W", "X", "Y", "Z") | Where-Object { $used -notcontains $_ }
    $osDrive = $null
    foreach ($part in ($disk | Get-Partition -ErrorAction SilentlyContinue)) {
      $vol = $null
      try { $vol = $part | Get-Volume -ErrorAction Stop } catch { continue }
      if (-not $vol -or [string]::IsNullOrWhiteSpace($vol.DriveLetter)) {
        if ($pool.Count -eq 0) { throw "no free drive letter for offline servicing" }
        $letter = $pool[0]; $pool = @($pool | Select-Object -Skip 1)
        $part | Set-Partition -NewDriveLetter $letter -ErrorAction Stop | Out-Null
        $tempLetters += $letter
        $vol = Get-Volume -DriveLetter $letter -ErrorAction Stop
      }
      if (Test-Path "$($vol.DriveLetter):\Windows\System32\config\SOFTWARE") { $osDrive = "$($vol.DriveLetter):" }
    }
    if (-not $osDrive) { throw "no Windows volume found in $ChildPath" }
    $panther = Join-Path $osDrive "Windows\Panther"
    if (-not (Test-Path $panther)) { New-Item $panther -ItemType Directory -Force | Out-Null }
    $dest = Join-Path $panther "unattend.xml"
    if (Get-Command Start-BitsTransfer -ErrorAction SilentlyContinue) {
      Start-BitsTransfer -Source $UnattendUrl -Destination $dest -ErrorAction Stop
    } else {
      Invoke-WebRequest -Uri $UnattendUrl -OutFile $dest -UseBasicParsing -ErrorAction Stop
    }
    if (-not (Test-Path $dest) -or (Get-Item $dest).Length -lt 100) { throw "unattend.xml download looks empty: $dest" }
  } finally {
    foreach ($letter in $tempLetters) {
      try { Remove-PartitionAccessPath -AccessPath "$($letter):\" -ErrorAction Stop } catch { }
    }
    try { Dismount-VHD -Path $ChildPath -ErrorAction Stop } catch { }
  }
}

try {
  Set-Content $script:ReportFile @(
    "Hyper-V agent self-check report"
    "Date: $(Get-Date -Format o)"
    "Host: $env:COMPUTERNAME"
    "OS: $((Get-CimInstance Win32_OperatingSystem).Caption)"
    "ImageUrl: $ImageUrl"
    "Customer: $Customer Server: $Server Switch: $SwitchName"
    ""
  ) -Encoding UTF8

  # 1. Prerequisites: elevated for the read-only Hyper-V checks and cleanup.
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

  # 2. Agent: locate it, prove its loopback API answers, record its state.
  #    The VHD under test is whichever file the agent itself fetches into
  #    its images dir — this step only reports what the agent knows.
  try {
    $agentDir = Get-AgentDir $AgentDir
    $agentExe = Join-Path $agentDir "agent.exe"
    if (-not (Test-Path $agentExe)) { throw "agent.exe not found in $agentDir - pass -AgentDir <folder-with-agent.exe>" }
    $agentVersion = (& $agentExe --version 2>$1 | Out-String).Trim()
    if ($agentVersion -notmatch "^hyperv-agent \S+") { throw "unexpected --version output: $agentVersion" }
    Write-Step "agent: $agentVersion at $agentExe"
    $noteFile = Join-Path $agentDir "provision.url"
    if (-not (Test-Path $noteFile)) { throw "loopback note not found at $noteFile - is the agent running?" }
    $provisionUrl = @(Get-Content $noteFile | Where-Object { $_ -match "/provision" } | Select-Object -First 1)
    if (-not $provisionUrl) { throw "no /provision URL in $noteFile" }
    $script:BaseUrl = "$provisionUrl".Trim() -replace "/provision$", ""
    $page = Invoke-AgentApi GET "$script:BaseUrl/provision"
    if (-not $page.ok) { throw "GET /provision failed (HTTP $($page.status)): $($page.raw)" }
    Write-Step "agent: loopback API answers at $script:BaseUrl"
    $catalogNames = @()
    try {
      $catalogFile = Join-Path $agentDir "os-images.json"
      if (Test-Path $catalogFile) {
        $c = Get-Content $catalogFile -Raw -ErrorAction Stop | ConvertFrom-Json
        $entries = if ($c -is [Array]) { $c } elseif ($c.images) { $c.images } else { @() }
        $catalogNames = @($entries | ForEach-Object { $_.name } | Where-Object { $_ })
      }
    } catch { }
    $historyNames = @()
    try {
      $historyFile = Join-Path $agentDir "custom-image-urls.json"
      if (Test-Path $historyFile) {
        $h = Get-Content $historyFile -Raw -ErrorAction Stop | ConvertFrom-Json
        $urls = if ($h -is [Array]) { $h } elseif ($h.urls) { $h.urls } else { @() }
        $historyNames = @($urls | ForEach-Object { if ($_ -is [string]) { $_ } else { $_.url } } | Where-Object { $_ })
      }
    } catch { }
    Write-Step ("agent: catalog presets [{0}]" -f ($catalogNames -join ", "))
    Write-Step ("agent: custom URL history [{0}]" -f ($historyNames -join ", "))
    $cached = @(Get-ChildItem (Join-Path $agentDir "images") -Filter *.vhdx -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name) ({0:N1} GB)" -f ($_.Length / 1GB) })
    Write-Step ("agent: images dir holds {0} vhdx: {1}" -f $cached.Count, ($cached -join "; "))
    Add-Result "agent-api" $true "$agentVersion"
  } catch {
    Write-Step "agent-api: FAIL $_"
    Add-Result "agent-api" $false "$_"
    throw
  }

  # 3. Switch, through the agent (mode=switch is idempotent server-side).
  try {
    if (Get-VMSwitch -Name $SwitchName -ErrorAction SilentlyContinue) {
      Write-Step "switch: reuse existing $SwitchName"
    } else {
      $started = Invoke-AgentApi POST "$script:BaseUrl/provision/start" @{ mode = "switch"; switchName = $SwitchName }
      if (-not $started.ok) { throw "POST /provision/start failed (HTTP $($started.status)): $($started.raw)" }
      Wait-AgentRun "$script:BaseUrl/provision/status" $started.json.id 5 "switch run"
      $createdSwitch = $true
      Write-Step "switch: agent created $SwitchName"
    }
    Add-Result "create-switch" $true $SwitchName
  } catch {
    Write-Step "create-switch: FAIL $_"
    Add-Result "create-switch" $false "$_"
    throw
  }

  # 4. Address hint + leftover guard, both from live agent state.
  try {
    $range = Invoke-AgentApi GET "$script:BaseUrl/ops/suggest-range?switch=$([Uri]::EscapeDataString($SwitchName))"
    if (-not $range.ok -or -not $range.json.base) { throw "suggest-range failed (HTTP $($range.status)): $($range.raw)" }
    $ip = "$($range.json.base).9"
    Write-Step "agent: next free group $($range.json.base).x -> test IP $ip"
    $composedName = "$Customer - $Server - $ip"
    if (Get-VM -Name $composedName -ErrorAction SilentlyContinue) { throw "leftover test VM $composedName still exists - remove it first: Stop-VM '$composedName' -TurnOff; Remove-VM '$composedName' -Force" }
    Add-Result "suggest-ip" $true "$ip"
  } catch {
    Write-Step "suggest-ip: FAIL $_"
    Add-Result "suggest-ip" $false "$_"
    throw
  }

  # 5. Image: ensure the agent cache holds the VHDX, then boot a
  #    differencing child of it with your answer file injected offline.
  #    The shared cache is never mutated: a changed cache would poison
  #    later provisions (checksum re-downloads, or worse, your OOBE
  #    answers applied to customer VMs).
  try {
    $imagesDir = Join-Path $agentDir "images"
    if (-not (Test-Path $imagesDir)) { New-Item $imagesDir -ItemType Directory -Force | Out-Null }
    $cacheFile = Join-Path $imagesDir (Get-AgentCacheFileName $ImageUrl)
    $needCache = -not [string]::IsNullOrWhiteSpace($UnattendXmlUrl)
    if ((-not (Test-Path $cacheFile)) -and $needCache) {
      Write-Step "image: cache miss - fetching through the agent to populate it ..."
      $fetchIp = $ip -replace '\.\d+$', '.8'
      $fetchComposedName = "$Customer - FETCH - $fetchIp"
      if (Get-VM -Name $fetchComposedName -ErrorAction SilentlyContinue) { throw "leftover fetch VM $fetchComposedName still exists - remove it first: Stop-VM '$fetchComposedName' -TurnOff; Remove-VM '$fetchComposedName' -Force" }
      $started = Invoke-AgentApi POST "$script:BaseUrl/provision/start" @{
        mode = "empty"; customer = $Customer; server = "FETCH"; ip = $fetchIp
        switchName = $SwitchName; memory = $Memory; osSource = "custom"; vhdUrl = $ImageUrl
      }
      if (-not $started.ok) { throw "POST /provision/start (fetch) failed (HTTP $($started.status)): $($started.raw)" }
      Wait-AgentRun "$script:BaseUrl/provision/status" $started.json.id $TimeoutMinutes "fetch run"
      Write-Step "image: fetch done, cache populated"
    } elseif (Test-Path $cacheFile) {
      Write-Step "image: cache hit $cacheFile"
    }
    Add-Result "image-cache" $true "$cacheFile"
    if ([string]::IsNullOrWhiteSpace($UnattendXmlUrl)) {
      Write-Step "image: no -UnattendXmlUrl, skipping offline injection (boot will stop at OOBE)"
    } else {
      if ([string]::IsNullOrWhiteSpace($GuestPassword)) { throw "-GuestPassword is required when -UnattendXmlUrl is set (must match the Administrator password in that answer file)" }
      if ([string]::IsNullOrWhiteSpace($GuestUser)) { $GuestUser = "Administrator"; Write-Step "image: -GuestUser defaulted to Administrator" }
      $childVhd = Join-Path ([IO.Path]::GetTempPath()) ("selfcheck-" + [guid]::NewGuid().ToString("N") + ".vhdx")
      Install-UnattendToVhd $cacheFile $childVhd $UnattendXmlUrl
      Write-Step "image: differencing child ready at $childVhd"
    }
  } catch {
    Write-Step "image: FAIL $_"
    Add-Result "image-cache" $false "$_"
    throw
  }

  # 6. Test VM, through the agent: attach the prepared child (or the
  #    custom URL download + attach when injection is skipped).
  try {
    if ($childVhd) {
      $osArgs = @{ osSource = "local"; vhdPath = $childVhd }
      Write-Step "test vm: attaching prepared child $childVhd"
    } else {
      $osArgs = @{ osSource = "custom"; vhdUrl = $ImageUrl }
      Write-Step "test vm: agent will download $ImageUrl"
    }
    $form = @{ mode = "empty"; customer = $Customer; server = $Server; ip = $ip
      switchName = $SwitchName; memory = $Memory } + $osArgs
    $started = Invoke-AgentApi POST "$script:BaseUrl/provision/start" $form
    if (-not $started.ok) { throw "POST /provision/start failed (HTTP $($started.status)): $($started.raw)" }
    $final = Wait-AgentRun "$script:BaseUrl/provision/status" $started.json.id $TimeoutMinutes "empty-vm run"
    if ($final.log -match "cache hit") { Write-Step "agent: image cache hit reused" }
    $createdVm = $true
    Write-Step "agent: provisioned $composedName"
    Add-Result "provision-vm" $true "$composedName"
  } catch {
    Write-Step "provision-vm: FAIL $_"
    Add-Result "provision-vm" $false "$_"
    throw
  }

  # 7. Power on, through the agent.
  try {
    $started = Invoke-AgentApi POST "$script:BaseUrl/ops/power" @{ vmName = $composedName; action = "poweron" }
    if (-not $started.ok) { throw "POST /ops/power failed (HTTP $($started.status)): $($started.raw)" }
    Wait-AgentRun "$script:BaseUrl/ops/power-status" $started.json.id 5 "poweron"
    Write-Step "power: agent reports poweron done for $composedName"
    Add-Result "power-on" $true "$composedName"
  } catch {
    Write-Step "power-on: FAIL $_"
    Add-Result "power-on" $false "$_"
    throw
  }

  # 8. Boot proof (read-only): Heartbeat OK means the OS booted and the
  #    logon stack is ready — with the answer file injected there is no
  #    OOBE blocking it.
  $guestIp = $null
  try {
    Write-Step "boot: waiting for Heartbeat (up to 10 min) ..."
    $deadline = (Get-Date).AddMinutes(10)
    $hbOk = $false
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 15
      $hb = (Get-VMIntegrationService -VMName $composedName -Name Heartbeat -ErrorAction SilentlyContinue).PrimaryStatusDescription
      $state = (Get-VM -Name $composedName).State
      Write-Step "boot: state=$state heartbeat=$hb"
      if ($hb -eq "OK") { $hbOk = $true; break }
    }
    if (-not $hbOk) { throw "heartbeat never reached OK within 10 min" }
    Write-Step "boot: PASS (VM Running, Heartbeat OK)"
    Add-Result "boot-heartbeat" $true "Heartbeat OK"
  } catch {
    Write-Step "boot-heartbeat: FAIL $_"
    Add-Result "boot-heartbeat" $false "$_"
    throw
  }

  # 9. Login + guest network: with credentials, verify the PowerShell
  #    Direct logon, assign the test IP inside the guest, and open ICMP.
  #    Without credentials the check cannot configure the guest: SKIP and
  #    let ping speak for whatever address the guest picked up.
  try {
    if ([string]::IsNullOrWhiteSpace($GuestUser) -or [string]::IsNullOrWhiteSpace($GuestPassword)) {
      Write-Step "login: SKIP (no -GuestUser/-GuestPassword; Heartbeat OK is the logon-ready signal)"
      Add-Result "login" $true "SKIP - no credentials"
    } else {
      $sec = ConvertTo-SecureString $GuestPassword -AsPlainText -Force
      $cred = New-Object PSCredential ($GuestUser, $sec)
      $hostName = Invoke-Command -VMName $composedName -Credential $cred -ScriptBlock {
        param($ip)
        $ad = Get-NetAdapter | Where-Object { $_.Status -eq "Up" } | Select-Object -First 1
        if (-not $ad) { throw "no Up adapter in guest" }
        $has = Get-NetIPAddress -InterfaceIndex $ad.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -eq $ip }
        if (-not $has) { New-NetIPAddress -InterfaceIndex $ad.ifIndex -IPAddress $ip -PrefixLength 24 -ErrorAction Stop | Out-Null }
        if (-not (Get-NetFirewallRule -DisplayName "SelfCheck-ICMPv4" -ErrorAction SilentlyContinue)) {
          New-NetFirewallRule -DisplayName "SelfCheck-ICMPv4" -Direction Inbound -Protocol ICMPv4 -IcmpType 8 -Action Allow -Profile Any -Enabled True -ErrorAction Stop | Out-Null
        }
        $env:COMPUTERNAME
      } -ArgumentList $ip -ErrorAction Stop
      Write-Step "login: PASS (PowerShell Direct hostname=$hostName, guest IP $ip set, ICMP open)"
      Add-Result "login" $true "hostname=$hostName"
      $base = $ip.Substring(0, $ip.LastIndexOf('.'))
      $hostNic = "vEthernet ($SwitchName)"
      $hostIp = "$base.1"
      $vnic = Get-NetAdapter -Name $hostNic -ErrorAction Stop
      $hasHost = Get-NetIPAddress -InterfaceAlias $vnic.Name -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -eq $hostIp }
      if (-not $hasHost) {
        New-NetIPAddress -InterfaceAlias $vnic.Name -IPAddress $hostIp -PrefixLength 24 -ErrorAction Stop | Out-Null
        $hostIpAdded = $true
        Write-Step "login: host vNIC $($vnic.Name) assigned $hostIp"
      } else {
        Write-Step "login: host vNIC already has $hostIp"
      }
    }
  } catch {
    Write-Step "login: FAIL $_"
    Add-Result "login" $false "$_"
    throw
  }

  # 10. Ping: guest IP from the host's view, then Test-Connection (2 tries).
  try {
    $deadline = (Get-Date).AddMinutes(5)
    while ((Get-Date) -lt $deadline -and -not $guestIp) {
      $guestIp = (Get-VMNetworkAdapter -VMName $composedName -ErrorAction SilentlyContinue).IPAddresses |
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
  # 11. Cleanup, always: the agent API intentionally has no delete
  #     endpoints, so removing the test VM/switch is harness-side. The
  #     agent images cache is never touched; the differencing child and
  #     the host IP added by this run are always removed.
  try {
    if ($fetchComposedName -and (Get-VM -Name $fetchComposedName -ErrorAction SilentlyContinue)) {
      Stop-VM -Name $fetchComposedName -TurnOff -Force -ErrorAction SilentlyContinue
      Remove-VM -Name $fetchComposedName -Force -ErrorAction Stop
      Write-Step "cleanup: removed fetch VM $fetchComposedName"
    }
  } catch { Write-Step "cleanup fetch vm: $_" }
  try {
    if ($createdVm -and $composedName -and (Get-VM -Name $composedName -ErrorAction SilentlyContinue)) {
      Stop-VM -Name $composedName -TurnOff -Force -ErrorAction SilentlyContinue
      Remove-VM -Name $composedName -Force -ErrorAction Stop
      Write-Step "cleanup: removed VM $composedName"
    }
  } catch { Write-Step "cleanup vm: $_" }
  try {
    if ($createdSwitch -and (Get-VMSwitch -Name $SwitchName -ErrorAction SilentlyContinue)) {
      Remove-VMSwitch -Name $SwitchName -Force -ErrorAction Stop
      Write-Step "cleanup: removed switch $SwitchName"
    } elseif (Get-VMSwitch -Name $SwitchName -ErrorAction SilentlyContinue) {
      Write-Step "cleanup: switch $SwitchName pre-existed, left in place"
    }
  } catch { Write-Step "cleanup switch: $_" }
  try {
    if ($childVhd -and (Test-Path $childVhd)) {
      Remove-Item $childVhd -Force -ErrorAction Stop
      Write-Step "cleanup: removed differencing child"
    }
  } catch { Write-Step "cleanup child vhdx: $_" }
  try {
    if ($hostIpAdded -and $hostNic -and $hostIp) {
      Get-NetIPAddress -InterfaceAlias $hostNic -IPAddress $hostIp -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:$false -ErrorAction Stop
      Write-Step "cleanup: removed host IP $hostIp"
    }
  } catch { Write-Step "cleanup host ip: $_" }

  Add-Content $script:ReportFile "`nSummary (Step,Result,Detail):" -Encoding UTF8
  $results | Format-Table -AutoSize | Out-String | Add-Content $script:ReportFile -Encoding UTF8
  Write-Host "`nReport saved to: $script:ReportFile"
  Write-Host "Paste that file back here so we can check every step."
}

# Run when executed as a script (-File); skip when dot-sourced for testing.
if ($MyInvocation.InvocationName -ne ".") {
  # param block already drove the run; nothing else to do here.
}
