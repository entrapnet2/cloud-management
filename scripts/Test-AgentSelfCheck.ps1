#Requires -Version 5.1
<#
.SYNOPSIS
  Agent host self-check: prove the agent itself can provision, serve, and clean up.

.DESCRIPTION
  This script tests the agent  -  it provisions nothing on its own. Every
  check and every mutation goes through the agent's loopback HTTP API:
  the test switch comes from GET /ops/switches (reuse) or
  POST /provision/start (mode=switch), the address hint from
  GET /ops/suggest-range, the leftover guard from GET /ops/vm/status
  (404 means absent), the test VM from POST /provision/start with
  osSource=custom plus the adminUser/adminPassword answers (the agent
  builds the answer file server-side into a private per-VM copy, so the
  shared image cache is never mutated), boot proof from the run log's
  guest hostname line plus the heartbeat in GET /ops/vm/status, the host
  address from POST /ops/switches/host-address, reachability from
  POST /ops/vm/ping, host forwarding from POST /ops/vm/nat, NSG cover
  from POST /ops/vm/nsg/sync, forward removal from
  POST /ops/vm/nat/delete, and cleanup from POST /ops/vm/delete
  (deleteDisk=true), POST /ops/switches/host-address (clear) and
  POST /ops/switches/delete. The script itself only drives HTTP and
  writes a plain-text report for pasting back for diagnosis.

  Default image is the Microsoft Server Datacenter Eval VHDX you supplied
  (~11GB). The first run pays the download once into the agent images
  dir; re-runs are cache hits.

.EXAMPLE
  # Run elevated on the Hyper-V host, from the unzipped folder
  # (-GuestPassword is optional: omitted means auto-generate a random one):
  powershell -ExecutionPolicy Bypass -File .\Test-AgentSelfCheck.ps1 -GuestPassword 'the-Administrator-password'
  # -> selfcheck-report.txt in the same folder; paste it back here.
  # Add -NoCleanup to leave a failed run's VM + switch in place for
  # post-mortem debugging (RDP in, ipconfig/ping/nslookup from the guest).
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
  [int]$TimeoutMinutes = 90,
  [switch]$NoCleanup
)

$ErrorActionPreference = "Stop"

# Param defaults evaluate in the caller's scope (and before any script
# scope exists), so neither $MyInvocation nor $PSScriptRoot may appear up
# there  -  both come back empty in some hosts (console launch, ISE, jobs).
# Resolve lazily here instead, with a chain that always lands somewhere.
$script:ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } elseif ($MyInvocation.MyCommand.Path) { Split-Path $MyInvocation.MyCommand.Path -Parent } else { (Get-Location).Path }
if ([string]::IsNullOrWhiteSpace($ReportPath)) { $ReportPath = Join-Path $script:ScriptDir "selfcheck-report.txt" }

# Secrets travel only in request bodies: the guest password is auto-generated
# when -GuestPassword is omitted (the agent builds the answer file
# server-side), and the script never stores it anywhere outside the
# provision POST (never written to the report file).
function New-SelfCheckPassword([int]$Length = 20) {
  $upper = "ABCDEFGHJKLMNPQRSTUVWXYZ".ToCharArray()
  $lower = "abcdefghijkmnpqrstuvwxyz".ToCharArray()
  $digits = "23456789".ToCharArray()
  $special = "!@#$%^&*-_+=?".ToCharArray()
  $all = $upper + $lower + $digits + $special
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $bytes = New-Object byte[] $Length
    $rng.GetBytes($bytes)
    $chars = @()
    for ($i = 0; $i -lt $Length; $i++) { $chars += $all[$bytes[$i] % $all.Length] }
    $extra = New-Object byte[] 4
    $rng.GetBytes($extra)
    $chars[0] = $upper[$extra[0] % $upper.Length]
    $chars[1] = $lower[$extra[1] % $lower.Length]
    $chars[2] = $digits[$extra[2] % $digits.Length]
    $chars[3] = $special[$extra[3] % $special.Length]
    for ($i = $chars.Length - 1; $i -gt 0; $i--) {
      $b = New-Object byte[] 4
      $rng.GetBytes($b)
      $j = ([BitConverter]::ToUInt32($b, 0) % ($i + 1))
      $tmp = $chars[$i]; $chars[$i] = $chars[$j]; $chars[$j] = $tmp
    }
    -join $chars
  } finally { $rng.Dispose() }
}
if ([string]::IsNullOrWhiteSpace($GuestPassword)) {
  $GuestPassword = New-SelfCheckPassword
  Write-Host "GuestPassword not passed: auto-generated a random Administrator password for this run (not saved to the report)."
}
$script:AdminUser = $GuestUser
if ([string]::IsNullOrWhiteSpace($script:AdminUser)) { $script:AdminUser = "Administrator" }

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

# The agent keeps a loopback note beside itself; the self-check only reads
# that note to find the API base URL  -  everything after this is HTTP.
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
  # Bypassed around API calls only and restored after.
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

# Best-effort troubleshooting bundle, written into the report on failure
# (called from finally, before cleanup, so probes still see the VM).
# Every probe is guarded: evidence must never fail the report. Reads only
# go through the agent loopback API plus local log-file tails  -  no
# Hyper-V/network cmdlets here either.
function Write-Evidence {
  try {
    Add-Content $script:ReportFile "`nEvidence (best-effort; failures here never fail the report):" -Encoding UTF8
    $dump = {
      param([string]$title, [scriptblock]$probe)
      try {
        $out = & $probe
        Add-Content $script:ReportFile "`n--- $title`n$out" -Encoding UTF8
      } catch {
        Add-Content $script:ReportFile "`n--- $title`nUNAVAILABLE: $_" -Encoding UTF8
      }
    }
    & $dump "provision run log (last 80 lines)" {
      if ($script:EvLastLog -and $script:EvLastLog.log) { @( $script:EvLastLog.log | Select-Object -Last 80 ) -join "`n" }
      else { "no run log captured (failed before the first status poll)" }
    }
    & $dump "test VM status (/ops/vm/status)" {
      if ([string]::IsNullOrWhiteSpace($composedName)) { return "no VM name composed" }
      $u = "$script:BaseUrl/ops/vm/status?name=" + [Uri]::EscapeDataString($composedName)
      $s = Invoke-AgentApi GET $u
      if ($s.ok) { $s.json | ConvertTo-Json -Compress -Depth 4 } else { "HTTP $($s.status): $($s.raw)" }
    }
    & $dump "host-side ping probe (/ops/vm/ping, count 1)" {
      if ([string]::IsNullOrWhiteSpace($composedName)) { return "no VM name composed" }
      $p = Invoke-AgentApi POST "$script:BaseUrl/ops/vm/ping" @{ vmName = $composedName; count = "1" }
      if ($p.ok) { $p.json | ConvertTo-Json -Compress -Depth 4 } else { "HTTP $($p.status): $($p.raw)" }
    }
    & $dump "switch list (/ops/switches)" {
      $s = Invoke-AgentApi GET "$script:BaseUrl/ops/switches"
      if ($s.ok) { $s.json | ConvertTo-Json -Compress -Depth 4 } else { "HTTP $($s.status): $($s.raw)" }
    }
    & $dump "agent log tail (last 40 lines)" {
      $agentDir = Get-AgentDir $AgentDir
      $latest = Get-ChildItem -Path (Join-Path $agentDir "logs") -Filter "agent-*.log" -ErrorAction Stop |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
      if (-not $latest) { return "no agent log found" }
      (Get-Content $latest.FullName -Tail 40) -join "`n"
    }
  } catch { }
}
# Poll a provision run to a terminal state. Parked counts as failure
# here: the self-check image is a VHDX, so parking means something is
# wrong (an ISO would park for manual setup by design).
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
    $script:EvLastLog = $last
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
$hostAddressSet = $false
$composedName = $null
$hostIp = $null
$script:EvLastLog = $null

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

  # 1. Prerequisites: elevated so the agent's host-side work (attach,
  #    address, ping) can succeed; the script itself runs no host cmdlets.
  try {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "not elevated - right-click PowerShell, Run as Administrator" }
    Write-Step "prereqs: elevated OK"
    Add-Result "prereqs" $true ""
  } catch {
    Write-Step "prereqs: FAIL $_"
    Add-Result "prereqs" $false "$_"
    throw
  }

  # 2. Agent: locate it via its loopback note and prove the API answers.
  try {
    $agentDir = Get-AgentDir $AgentDir
    $noteFile = Join-Path $agentDir "provision.url"
    if (-not (Test-Path $noteFile)) { throw "loopback note not found at $noteFile - is the agent running?" }
    $provisionUrl = @(Get-Content $noteFile | Where-Object { $_ -match "/provision" } | Select-Object -First 1)
    if (-not $provisionUrl) { throw "no /provision URL in $noteFile" }
    $script:BaseUrl = "$provisionUrl".Trim() -replace "/provision$", ""
    $page = Invoke-AgentApi GET "$script:BaseUrl/provision"
    if (-not $page.ok) { throw "GET /provision failed (HTTP $($page.status)): $($page.raw)" }
    Write-Step "agent: loopback API answers at $script:BaseUrl"
    Add-Result "agent-api" $true "$script:BaseUrl"
  } catch {
    Write-Step "agent-api: FAIL $_"
    Add-Result "agent-api" $false "$_"
    throw
  }

  # 3. Switch: reuse the existing one, or create it through the agent
  #    (mode=switch is idempotent server-side).
  try {
    $switches = Invoke-AgentApi GET "$script:BaseUrl/ops/switches"
    if (-not $switches.ok) { throw "GET /ops/switches failed (HTTP $($switches.status)): $($switches.raw)" }
    if (@($switches.json.switches) -contains $SwitchName) {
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

  # 4. Address hint + leftover guard, both from live agent state. A 404
  #    from the status read means no such VM, so the name is free.
  try {
    $range = Invoke-AgentApi GET "$script:BaseUrl/ops/suggest-range?switch=$([Uri]::EscapeDataString($SwitchName))"
    if (-not $range.ok -or -not $range.json.base) { throw "suggest-range failed (HTTP $($range.status)): $($range.raw)" }
    $ip = "$($range.json.base).9"
    Write-Step "agent: next free group $($range.json.base).x -> test IP $ip"
    $composedName = "$Customer - $Server - $ip"
    $guardUrl = "$script:BaseUrl/ops/vm/status?name=" + [Uri]::EscapeDataString($composedName)
    $guard = Invoke-AgentApi GET $guardUrl
    if ($guard.ok) { throw "leftover test VM $composedName still exists - re-run cleanup first (POST /ops/vm/delete)" }
    if ($guard.status -ne 404) { throw "leftover guard failed (HTTP $($guard.status)): $($guard.raw)" }
    Write-Step "leftover guard: $composedName absent (404)"
    Add-Result "suggest-ip" $true "$ip"
  } catch {
    Write-Step "suggest-ip: FAIL $_"
    Add-Result "suggest-ip" $false "$_"
    throw
  }

  # 5. Test VM, through the agent: the custom image URL downloads through
  #    the agent's own fetch-to-cache, the agent builds the answer file
  #    server-side from the adminUser/adminPassword answers into a
  #    private per-VM copy (the shared cache is never mutated), starts
  #    the VM, and finishes with the guest-network step.
  try {
    $form = @{ mode = "empty"; customer = $Customer; server = $Server; ip = $ip
      switchName = $SwitchName; memory = $Memory; osSource = "custom"; vhdUrl = $ImageUrl
      adminUser = $script:AdminUser; adminPassword = $GuestPassword }
    $started = Invoke-AgentApi POST "$script:BaseUrl/provision/start" $form
    if (-not $started.ok) { throw "POST /provision/start failed (HTTP $($started.status)): $($started.raw)" }
    $script:EvLastLog = $null
    $final = Wait-AgentRun "$script:BaseUrl/provision/status" $started.json.id $TimeoutMinutes "empty-vm run"
    if (($final.log -join "`n") -match "cache hit") { Write-Step "agent: image cache hit reused" }
    if (($final.log -join "`n") -notmatch "guest hostname:") { throw "run log has no guest hostname proof: the logon step never completed" }
    Write-Step "agent: provisioned $composedName (guest logon proved)"
    # Handover emails without ever touching the report file: the logins
    # live in the agent run log (in memory), and are shown here on the
    # console only - never Add-Content/Set-Content, so the report file
    # stays secret-free. (ASCII only: this script must stay codepage-safe.)
    Write-Host "Guest logins (paste into handover email, not saved to the report file):"
    foreach ($line in @($final.log)) {
      if ([string]$line -match "^guest login:") { Write-Host "  $line" }
    }
    Add-Result "provision-vm" $true "$composedName"
  } catch {
    Write-Step "provision-vm: FAIL $_"
    Add-Result "provision-vm" $false "$_"
    throw
  }

  # 6. Boot proof, through the agent: poll the status read until the
  #    heartbeat is OK (the logon stack is ready, no OOBE blocking it).
  try {
    Write-Step "boot: waiting for Heartbeat OK via /ops/vm/status (up to 10 min) ..."
    $deadline = (Get-Date).AddMinutes(10)
    $hbOk = $false
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 15
      $stUrl = "$script:BaseUrl/ops/vm/status?name=" + [Uri]::EscapeDataString($composedName)
      $st = Invoke-AgentApi GET $stUrl
      if (-not $st.ok) { Write-Step "boot: status check HTTP $($st.status) ($($st.raw)) url=$stUrl"; continue }
      Write-Step "boot: state=$($st.json.state) heartbeat=$($st.json.heartbeat)"
      if ($st.json.heartbeat -eq "OK") { $hbOk = $true; break }
    }
    if (-not $hbOk) { throw "heartbeat never reached OK within 10 min" }
    Write-Step "boot: PASS (VM Running, Heartbeat OK)"
    Add-Result "boot-heartbeat" $true "Heartbeat OK"
  } catch {
    Write-Step "boot-heartbeat: FAIL $_"
    Add-Result "boot-heartbeat" $false "$_"
    throw
  }

  # 7. Host address + ping, both through the agent: the .1 of the test
  #    group on the host vNIC, then a host-side probe of the guest.
  try {
    $base = $ip.Substring(0, $ip.LastIndexOf('.'))
    $hostIp = "$base.1"
    $set = Invoke-AgentApi POST "$script:BaseUrl/ops/switches/host-address" @{ switchName = $SwitchName; ip = $hostIp }
    if (-not $set.ok) { throw "POST /ops/switches/host-address failed (HTTP $($set.status)): $($set.raw)" }
    $hostAddressSet = $true
    Write-Step "host-address: $SwitchName has $hostIp"
    $ping = Invoke-AgentApi POST "$script:BaseUrl/ops/vm/ping" @{ vmName = $composedName; count = "2" }
    if (-not $ping.ok) { throw "POST /ops/vm/ping failed (HTTP $($ping.status)): $($ping.raw)" }
    Write-Step "ping: PASS ($($ping.json.ip) replies)"
    Add-Result "ping" $true "$($ping.json.ip)"
  } catch {
    Write-Step "ping: FAIL $_"
    Add-Result "ping" $false "$_"
    throw
  }

  # 8. RDP: the run log must show the guest enabled it (rdp: enabled -
  #    admin logon itself is proved by every guest step having logged on
  #    with the admin credential), and 3389 must answer the RDP handshake
  #    through the agent probe.
  try {
    if (($final.log -join "`n") -notmatch "rdp: enabled") { throw "run log has no rdp: enabled proof: the guest RDP step never completed" }
    $deadline = (Get-Date).AddMinutes(5)
    $rdpOk = $false
    $lastRaw = ""
    while ((Get-Date) -lt $deadline) {
      $probe = Invoke-AgentApi POST "$script:BaseUrl/ops/vm/port" @{ vmName = $composedName; port = "3389" }
      $lastRaw = $probe.raw
      if ($probe.ok -and $probe.json -and $probe.json.open -and $probe.json.rdp) { $rdpOk = $true; break }
      Write-Step "rdp: waiting for the 3389 handshake ..."
      Start-Sleep -Seconds 15
    }
    if (-not $rdpOk) { throw "3389 never answered the RDP handshake within 5 min (last: $lastRaw)" }
    Write-Step "rdp: PASS (3389 answers the RDP handshake)"
    Add-Result "rdp-3389" $true "3389 RDP handshake"
  } catch {
    Write-Step "rdp-3389: FAIL $_"
    Add-Result "rdp-3389" $false "$_"
    throw
  }

  # 9. Host forwarding round trip: add a test forward for this VM, prove
  #    the NSG sync covers it on Azure hosts, then remove the forward so
  #    nothing is left behind. The external port opens on this host while
  #    the test runs.
  try {
    $testPort = "18099"
    $add = Invoke-AgentApi POST "$script:BaseUrl/ops/vm/nat" @{ vmName = $composedName; externalPort = $testPort; internalPort = "3389"; protocol = "TCP" }
    if (-not $add.ok) { throw "POST /ops/vm/nat failed (HTTP $($add.status)): $($add.raw)" }
    Write-Step "nat: PASS (forward 0.0.0.0:$testPort -> 3389 for $composedName)"
    Add-Result "nat-add" $true "0.0.0.0:$testPort"
    $sync = Invoke-AgentApi POST "$script:BaseUrl/ops/vm/nsg/sync" @{ vmName = $composedName }
    if ($sync.ok) {
      Write-Step "nsg-sync: PASS (managed rule covers $testPort)"
      Add-Result "nsg-sync" $true "covered $testPort"
    } elseif ($sync.status -eq 400) {
      Write-Step "nsg-sync: SKIP (not an Azure host, nothing to sync)"
      Add-Result "nsg-sync" $true "not Azure, nothing to sync"
    } else {
      throw "POST /ops/vm/nsg/sync failed (HTTP $($sync.status)): $($sync.raw)"
    }
    $del = Invoke-AgentApi POST "$script:BaseUrl/ops/vm/nat/delete" @{ vmName = $composedName; externalPort = $testPort; protocol = "TCP" }
    if (-not $del.ok) { throw "POST /ops/vm/nat/delete failed (HTTP $($del.status)): $($del.raw)" }
    Write-Step "nat-delete: PASS (forward $testPort removed)"
    Add-Result "nat-delete" $true "removed $testPort"
  } catch {
    Write-Step "nat/nsg: FAIL $_"
    Add-Result "nat-nsg" $false "$_"
    throw
  }

  Write-Step "SELF-CHECK RESULT: PASS"
} catch {
  Write-Step ("SELF-CHECK RESULT: FAIL - {0}" -f $_)
} finally {
  # Evidence first (before cleanup removes the VM): on any failed step,
  # bundle the run log, VM status, ping probe, switch list and agent log
  # tail into the report so the failure can be diagnosed from the file.
  try {
    $failed = @($results | Where-Object { $_.Result -eq "FAIL" }).Count -gt 0
    if ($failed) { Write-Evidence }
  } catch { }
  # 9. Cleanup, always (unless -NoCleanup keeps everything for post-mortem
  #    debugging), through the agent: remove the test VM with its
  #    private disk, clear the host address set above, and remove the
  #    switch only when this run created it. Best-effort per step so one
  #    failure cannot block the rest.
  if ($NoCleanup) {
    Write-Step "cleanup: skipped (-NoCleanup  -  VM, address and switch left in place for debugging)"
  } else {
  try {
    # A parked run still leaves its VM behind, so probe by name instead of
    # trusting provision success  -  otherwise the switch delete fails with
    # "switch in use by VMs" and everything is left for the next run.
    if ($composedName) {
      try {
        $fwd = Invoke-AgentApi POST "$script:BaseUrl/ops/vm/nat/delete" @{ vmName = $composedName; externalPort = "18099"; protocol = "TCP" }
        if ($fwd.ok) { Write-Step "cleanup: removed test forward 18099" }
      } catch { }
      $probeUrl = "$script:BaseUrl/ops/vm/status?name=" + [Uri]::EscapeDataString($composedName)
      $probe = Invoke-AgentApi GET $probeUrl
      if ($probe.ok) {
        $del = Invoke-AgentApi POST "$script:BaseUrl/ops/vm/delete" @{ vmName = $composedName; deleteDisk = "true" }
        if ($del.ok) { Write-Step "cleanup: removed VM $composedName (private disk)" }
        else { Write-Step "cleanup vm: HTTP $($del.status) ($($del.raw))" }
      } elseif ($probe.status -eq 404) {
        Write-Step "cleanup: no leftover VM $composedName (absent)"
      } else {
        Write-Step "cleanup vm probe: HTTP $($probe.status) ($($probe.raw))"
      }
    }
  } catch { Write-Step "cleanup vm: $_" }
  try {
    if ($hostAddressSet) {
      $clear = Invoke-AgentApi POST "$script:BaseUrl/ops/switches/host-address" @{ switchName = $SwitchName; clear = "true" }
      if ($clear.ok) { Write-Step "cleanup: cleared host address on $SwitchName" }
      else { Write-Step "cleanup host address: HTTP $($clear.status) ($($clear.raw))" }
    }
  } catch { Write-Step "cleanup host address: $_" }
  try {
    if ($createdSwitch) {
      $rs = Invoke-AgentApi POST "$script:BaseUrl/ops/switches/delete" @{ switchName = $SwitchName }
      if ($rs.ok) { Write-Step "cleanup: removed switch $SwitchName" }
      else { Write-Step "cleanup switch: HTTP $($rs.status) ($($rs.raw))" }
    } else {
      Write-Step "cleanup: switch $SwitchName pre-existed, left in place"
    }
  } catch { Write-Step "cleanup switch: $_" }
  } # end else: normal cleanup runs

  Add-Content $script:ReportFile "`nSummary (Step,Result,Detail):" -Encoding UTF8
  $results | Format-Table -AutoSize | Out-String | Add-Content $script:ReportFile -Encoding UTF8
  Write-Host "`nReport saved to: $script:ReportFile"
  Write-Host "Paste that file back here so we can check every step."
}

# Run when executed as a script (-File); skip when dot-sourced for testing.
if ($MyInvocation.InvocationName -ne ".") {
  # param block already drove the run; nothing else to do here.
}
