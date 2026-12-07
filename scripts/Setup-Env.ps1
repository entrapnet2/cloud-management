<#Requires -Version 5.1
<#
.SYNOPSIS
  Interactive .env writer for hyperv-manager. Prompts for each value and
  saves to .env (never commit .env).

.DESCRIPTION
  Reads the existing .env (if any) and offers current values as defaults,
  so re-running only changes what you type over. Secrets are prompted
  securely and never echoed. JWT_SECRET can be auto-generated.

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

function New-JwtSecret {
  $bytes = New-Object byte[] 24
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return ([BitConverter]::ToString($bytes)).Replace("-", "").ToLowerInvariant()
}

function Read-Secret([string]$Prompt) {
  # Read-Host -AsSecureString hangs on Linux without a TTY, so fall back
  # to a plain redirected read there (interactive Windows consoles are
  # unaffected). Either way the value stays a SecureString in memory.
  if ([Console]::IsInputRedirected) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { throw "Aborted: no input available (stdin closed)." }
    $s = New-Object Security.SecureString
    if ($null -ne $line) {
      foreach ($c in $line.ToCharArray()) { $s.AppendChar($c) }
    }
    return $s
  }
  return (Read-Host $Prompt -AsSecureString)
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

function Invoke-SetupEnv {
  param([string]$EnvFile)

$existing = Read-EnvFile $EnvFile
$out = @{}

Write-Host ""
Write-Host "== MySQL ==" -ForegroundColor Cyan
$out["MYSQL_ROOT_PASSWORD"] = Read-Value "MYSQL_ROOT_PASSWORD" "MySQL root password" $existing.Values["MYSQL_ROOT_PASSWORD"] -Secret -Required
$out["MYSQL_DATABASE"]     = Read-Value "MYSQL_DATABASE" "MySQL database" $existing.Values["MYSQL_DATABASE"] -Required -Default "portal"
$out["MYSQL_USER"]         = Read-Value "MYSQL_USER" "MySQL app user" $existing.Values["MYSQL_USER"] -Required -Default "portal"
$out["MYSQL_PASSWORD"]     = Read-Value "MYSQL_PASSWORD" "MySQL app password" $existing.Values["MYSQL_PASSWORD"] -Secret -Required

Write-Host ""
Write-Host "== API ==" -ForegroundColor Cyan
$jwtCurrent = $existing.Values["JWT_SECRET"]
if ([string]::IsNullOrWhiteSpace($jwtCurrent)) {
  $gen = Read-Host "JWT_SECRET is empty. Generate a random one? (Y/n)"
  if ($gen -notmatch "^[Nn]") { $jwtCurrent = New-JwtSecret; Write-Host "Generated." -ForegroundColor Green }
}
$out["JWT_SECRET"] = Read-Value "JWT_SECRET" "JWT secret (32+ hex chars)" $jwtCurrent -Secret -Required

Write-Host ""
Write-Host "== SMTP (login email codes) ==" -ForegroundColor Cyan
$out["SMTP_HOST"]     = Read-Value "SMTP_HOST" "SMTP host" $existing.Values["SMTP_HOST"] -Required
$out["SMTP_PORT"]     = Read-Value "SMTP_PORT" "SMTP port" $existing.Values["SMTP_PORT"] -Default "587"
$out["SMTP_USER"]     = Read-Value "SMTP_USER" "SMTP username" $existing.Values["SMTP_USER"] -Required
$out["SMTP_PASSWORD"] = Read-Value "SMTP_PASSWORD" "SMTP password" $existing.Values["SMTP_PASSWORD"] -Secret -Required
$out["SMTP_FROM"]     = Read-Value "SMTP_FROM" "SMTP from address" $existing.Values["SMTP_FROM"] -Required

Write-Host ""
Write-Host "== Azure Web PubSub (optional now; first setup can fill these) ==" -ForegroundColor Cyan
$out["WEBPUBSUB_CONNECTION_STRING"] = Read-Value "WEBPUBSUB_CONNECTION_STRING" "Connection string (blank to fill in later)" $existing.Values["WEBPUBSUB_CONNECTION_STRING"]
$out["WEBPUBSUB_HUB"]               = Read-Value "WEBPUBSUB_HUB" "Hub name" $existing.Values["WEBPUBSUB_HUB"] -Default "hyperv"
$out["WEBPUBSUB_HOOK_SECRET"]       = Read-Value "WEBPUBSUB_HOOK_SECRET" "Webhook secret (blank: setup generates one)" $existing.Values["WEBPUBSUB_HOOK_SECRET"]
$out["WEBPUBSUB_RESOURCE_GROUP"]     = Read-Value "WEBPUBSUB_RESOURCE_GROUP" "Resource group" $existing.Values["WEBPUBSUB_RESOURCE_GROUP"]
$out["WEBPUBSUB_NAME"]              = Read-Value "WEBPUBSUB_NAME" "Service name" $existing.Values["WEBPUBSUB_NAME"]
$out["WEBPUBSUB_LOCATION"]          = Read-Value "WEBPUBSUB_LOCATION" "Region" $existing.Values["WEBPUBSUB_LOCATION"] -Default "eastus"
$out["WEBPUBSUB_SKU"]               = Read-Value "WEBPUBSUB_SKU" "SKU" $existing.Values["WEBPUBSUB_SKU"] -Default "Free"
$out["AZURE_CLIENT_ID"]             = Read-Value "AZURE_CLIENT_ID" "App (client) ID, blank for managed identity/CLI" $existing.Values["AZURE_CLIENT_ID"]

Write-Host ""
Write-Host "== Host agents (optional now; per-host secrets can be added later) ==" -ForegroundColor Cyan
$out["HOST_SECRETS"] = Read-Value "HOST_SECRETS" 'JSON e.g. {"host-1":"secret"} (blank to skip)' $existing.Values["HOST_SECRETS"]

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
