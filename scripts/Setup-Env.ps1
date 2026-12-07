#Requires -Version 5.1
<#
.SYNOPSIS
  Interactive .env writer for hyperv-manager. Prompts for each value,
  explains where to find it, and writes .env (never commit .env).

.DESCRIPTION
  Reads the existing .env (if any) and offers current values as defaults,
  so re-running only changes what you type over. Secrets are never echoed.
  Secrets that only our own stack consumes (MySQL passwords, JWT_SECRET,
  webhook secret, host secrets) are auto-generated when empty — no prompt.
  Only secrets belonging to outside systems (your mailbox, Azure) ask you
  to paste a value. Every section prints where its values come from.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\Setup-Env.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\Setup-Env.ps1 -Force
#>
[CmdletBinding()]
param(
  [string]$EnvFile = (Join-Path (Split-Path (Split-Path $MyInvocation.MyCommand.Path -Parent) -Parent) ".env"),
  [switch]$Force
)

$ErrorActionPreference = "Stop"

function Read-EnvFile([string]$Path) {
  $values = @{}
  $order = New-Object System.Collections.Generic.List[string]
  if (Test-Path $Path) {
    foreach ($line in (Get-Content $Path)) {
      if ($line -match "^\s*#" -or $line -match "^\s*$") { continue }
      $idx = $line.IndexOf("=")
      if ($idx -ge 0) {
        $key = $line.Substring(0, $idx).Trim()
        $val = $line.Substring($idx + 1).Trim()
        if ($val.StartsWith('"') -and $val.EndsWith('"') -and $val.Length -ge 2) {
          $val = $val.Substring(1, $val.Length - 2) -replace '\\"', '"'
        }
        if (-not $values.ContainsKey($key)) { $order.Add($key) | Out-Null }
        $values[$key] = $val
      }
    }
  }
  return @{ Values = $values; Order = $order }
}

function New-RandomHex([int]$Bytes = 24) {
  $buf = New-Object byte[] $Bytes
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($buf) } finally { $rng.Dispose() }
  return ([BitConverter]::ToString($buf)).Replace("-", "").ToLowerInvariant()
}

function Read-Secret([string]$Prompt) {
  # Read-Host -AsSecureString hangs on Linux without a TTY, so fall back
  # to a plain redirected read there (interactive Windows consoles are
  # unaffected). Either way the value stays a SecureString in memory.
  if ([Console]::IsInputRedirected) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { throw "Aborted: no input available (stdin closed)." }
    $s = New-Object Security.SecureString
    foreach ($c in $line.ToCharArray()) { $s.AppendChar($c) }
    return $s
  }
  return (Read-Host $Prompt -AsSecureString)
}

function Use-OrGenerate([string]$Key, [hashtable]$Current, [string]$What) {
  if (-not [string]::IsNullOrEmpty($Current[$Key])) { return $Current[$Key] }
  $Current[$Key] = New-RandomHex
  Write-Host "Generated a random $What." -ForegroundColor DarkGray
  return $Current[$Key]
}

function Read-Value([string]$Key, [string]$Prompt, [string]$Current, [switch]$Secret, [switch]$Required, [string]$Default) {
  if ([string]::IsNullOrEmpty($Current)) { $Current = $Default }
  if ($Secret) {
    Write-Host "$Prompt (leave blank to keep current)" -ForegroundColor Gray
    do {
      $secure = Read-Secret $Key
      if ($secure.Length -eq 0) {
        if (-not [string]::IsNullOrEmpty($Current)) { return $Current }
        if (-not $Required) { return "" }
        Write-Host "$Key is required." -ForegroundColor Yellow
        continue
      }
      $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
      try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
      finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
    } while ($true)
  }
  if ($Current) {
    $answer = Read-Host "$Prompt [$Current]"
    if ($null -eq $answer) { throw "Aborted: no input available (stdin closed)." }
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Current }
    return $answer.Trim()
  }
  do {
    $answer = Read-Host "$Prompt"
    if ($null -eq $answer) { throw "Aborted: no input available (stdin closed)." }
    if (-not [string]::IsNullOrWhiteSpace($answer)) { return $answer.Trim() }
    if (-not $Required) { return "" }
    Write-Host "$Key is required." -ForegroundColor Yellow
  } while ($true)
}

function Format-EnvValue([string]$Value) {
  if ($Value -match '[\s#"]') { return '"' + ($Value -replace '"', '\"') + '"' }
  return $Value
}

function Show-About([string[]]$Lines) {
  foreach ($l in $Lines) { Write-Host "  $l" -ForegroundColor DarkGray }
}

function Invoke-SetupEnv {
  param([string]$EnvFile)

$existing = Read-EnvFile $EnvFile
$out = @{}

Write-Host ""
Write-Host "== MySQL (internal only: used between the api and db containers) ==" -ForegroundColor Cyan
Show-About @(
  "These passwords live only inside your own stack — safe to auto-generate.",
  "You never type them anywhere else. Generated automatically when empty."
)
$out["MYSQL_ROOT_PASSWORD"] = Use-OrGenerate "MYSQL_ROOT_PASSWORD" $existing.Values "MySQL root password"
$out["MYSQL_DATABASE"]     = Read-Value "MYSQL_DATABASE" "MySQL database" $existing.Values["MYSQL_DATABASE"] -Default "portal"
$out["MYSQL_USER"]         = Read-Value "MYSQL_USER" "MySQL app username" $existing.Values["MYSQL_USER"] -Default "portal"
$out["MYSQL_PASSWORD"]     = Use-OrGenerate "MYSQL_PASSWORD" $existing.Values "MySQL app password"

Write-Host ""
Write-Host "== API signing key (internal only) ==" -ForegroundColor Cyan
Show-About @(
  "JWT_SECRET signs login tokens. Only this API ever reads it.",
  "Generated automatically when empty — you never need to invent one."
)
$out["JWT_SECRET"] = Use-OrGenerate "JWT_SECRET" $existing.Values "JWT secret"

Write-Host ""
Write-Host "== SMTP (your mailbox: login codes are emailed from here) ==" -ForegroundColor Cyan
Show-About @(
  "Any SMTP mailbox works: your company mail, Gmail, or a relay.",
  "Gmail: use an App Password (Google Account -> Security -> 2-Step",
  "Verification -> App passwords), not your login password.",
  "Microsoft 365: an app password or an authenticated SMTP relay.",
  "Port is 587 for STARTTLS (standard) or 465 for SSL."
)
$out["SMTP_HOST"]     = Read-Value "SMTP_HOST" "SMTP host (e.g. smtp.gmail.com)" $existing.Values["SMTP_HOST"] -Required
$out["SMTP_PORT"]     = Read-Value "SMTP_PORT" "SMTP port" $existing.Values["SMTP_PORT"] -Default "587"
$out["SMTP_USER"]     = Read-Value "SMTP_USER" "SMTP username (usually the email address)" $existing.Values["SMTP_USER"] -Required
$out["SMTP_PASSWORD"] = Read-Value "SMTP_PASSWORD" "SMTP password / app password" $existing.Values["SMTP_PASSWORD"] -Secret -Required
$out["SMTP_FROM"]     = Read-Value "SMTP_FROM" "From address users see" $existing.Values["SMTP_FROM"] -Required

Write-Host ""
Write-Host "== Azure Web PubSub (portal messaging) ==" -ForegroundColor Cyan
Show-About @(
  "Find these in portal.azure.com: Subscriptions -> your subscription",
  "copies the Subscription ID; Microsoft Entra ID -> Overview copies",
  "the Tenant (directory) ID. Resource group and service name are ones",
  "you pre-create (any region near you, e.g. southeastasia or eastus).",
  "The connection string and hook secret can stay blank here — first",
  "setup in the portal validates everything and fills what is missing.",
  "SKU: Free to start (20 connections, 20k messages/day), Standard later."
)
$out["WEBPUBSUB_CONNECTION_STRING"] = Read-Value "WEBPUBSUB_CONNECTION_STRING" "Connection string (blank to fill in later)" $existing.Values["WEBPUBSUB_CONNECTION_STRING"]
$out["WEBPUBSUB_HUB"]               = Read-Value "WEBPUBSUB_HUB" "Hub name" $existing.Values["WEBPUBSUB_HUB"] -Default "hyperv"
$out["WEBPUBSUB_HOOK_SECRET"]       = Use-OrGenerate "WEBPUBSUB_HOOK_SECRET" $existing.Values "webhook secret"
$out["WEBPUBSUB_RESOURCE_GROUP"]    = Read-Value "WEBPUBSUB_RESOURCE_GROUP" "Resource group name you pre-created" $existing.Values["WEBPUBSUB_RESOURCE_GROUP"]
$out["WEBPUBSUB_NAME"]              = Read-Value "WEBPUBSUB_NAME" "Web PubSub service name" $existing.Values["WEBPUBSUB_NAME"]
$out["WEBPUBSUB_LOCATION"]          = Read-Value "WEBPUBSUB_LOCATION" "Region (e.g. southeastasia, eastus)" $existing.Values["WEBPUBSUB_LOCATION"] -Default "eastus"
$out["WEBPUBSUB_SKU"]               = Read-Value "WEBPUBSUB_SKU" "SKU (Free or Standard)" $existing.Values["WEBPUBSUB_SKU"] -Default "Free"
$out["AZURE_CLIENT_ID"]             = Read-Value "AZURE_CLIENT_ID" "App (client) ID for setup login (blank = managed identity / Azure CLI)" $existing.Values["AZURE_CLIENT_ID"]
Show-About @(
  "The client SECRET is asked for at first portal login, not stored here.",
  "Entra ID -> App registrations -> your app -> Certificates & secrets."
)

Write-Host ""
Write-Host "== Host agents (one secret per Hyper-V host) ==" -ForegroundColor Cyan
Show-About @(
  "Each Windows host gets its own secret. You paste the matching secret",
  "into that host's agent install (see docs/webpubsub-host-install.md).",
  "Type this machine's host IDs separated by commas and random secrets",
  "are generated for each; leave blank to do it later per host."
)
$hostIds = @()
if ([string]::IsNullOrWhiteSpace($existing.Values["HOST_SECRETS"])) {
  $typed = Read-Value "HOST_IDS" "Host IDs, comma separated (blank to skip)" ""
  if (-not [string]::IsNullOrWhiteSpace($typed)) {
    $pairs = @()
    foreach ($h in ($typed -split ",")) {
      $h = $h.Trim()
      if ($h) { $pairs += '"' + $h + '":"' + (New-RandomHex 16) + '"' }
    }
    if ($pairs.Count -gt 0) {
      $existing.Values["HOST_SECRETS"] = "{" + ($pairs -join ",") + "}"
      Write-Host "Generated secrets for: $(($typed -split ',').Trim() -join ', ')" -ForegroundColor DarkGray
    }
  }
} else {
  Show-About @("Keeping existing host secrets (per-host secrets are never shown).")
}
$out["HOST_SECRETS"] = $existing.Values["HOST_SECRETS"]

$lines = New-Object System.Collections.Generic.List[string]
$lines.Add("# Generated by scripts\Setup-Env.ps1. Never commit .env.") | Out-Null
foreach ($entry in $existing.Order) {
  if ($out.ContainsKey($entry)) {
    $lines.Add("$entry=$(Format-EnvValue $out[$entry])") | Out-Null
    $out.Remove($entry) | Out-Null
  }
}
foreach ($key in @("MYSQL_ROOT_PASSWORD","MYSQL_DATABASE","MYSQL_USER","MYSQL_PASSWORD","JWT_SECRET","SMTP_HOST","SMTP_PORT","SMTP_USER","SMTP_PASSWORD","SMTP_FROM","WEBPUBSUB_CONNECTION_STRING","WEBPUBSUB_HUB","WEBPUBSUB_HOOK_SECRET","WEBPUBSUB_RESOURCE_GROUP","WEBPUBSUB_NAME","WEBPUBSUB_LOCATION","WEBPUBSUB_SKU","AZURE_CLIENT_ID","HOST_SECRETS")) {
  if ($out.ContainsKey($key)) { $lines.Add("$key=$(Format-EnvValue $out[$key])") | Out-Null }
}

[System.IO.File]::WriteAllLines($EnvFile, $lines, (New-Object System.Text.UTF8Encoding $false))
Write-Host ""
Write-Host "Saved to $EnvFile" -ForegroundColor Green
}

# Run when executed as a script (-File); skip when dot-sourced for testing.
if ($MyInvocation.InvocationName -ne ".") {
  if ((Test-Path $EnvFile) -and -not $Force) {
    $overwrite = Read-Host ".env already exists. Overwrite values you re-enter? (y/N)"
    if ($overwrite -notmatch "^[Yy]") { Write-Host "Aborted. Re-run with -Force to skip this prompt."; exit 0 }
  }
  Invoke-SetupEnv -EnvFile $EnvFile
}
