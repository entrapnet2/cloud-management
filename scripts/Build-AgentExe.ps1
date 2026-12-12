#Requires -Version 5.1
<#
.SYNOPSIS
  Builds hyperv-agent.exe locally on Windows (same flow as CI).

.DESCRIPTION
  Bundles agent/src/agent.js with esbuild (SEA cannot require() sibling
  files), generates the SEA blob from agent/sea-config.json, copies
  node.exe next to it, strips the binary signature, injects the blob with
  postject, and smoke-tests the result (--version prints, missing config
  fails fast). Prerequisites: Node.js 22+ on PATH with npm.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\Build-AgentExe.ps1
  # -> dist\hyperv-agent-dev.zip (plus agent.exe beside it)

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\Build-AgentExe.ps1 -Version 1.7
#>
[CmdletBinding()]
param(
  [string]$Version = "dev",
  [string]$OutDir = (Join-Path (Split-Path $PSScriptRoot -Parent) "dist")
)

$ErrorActionPreference = "Stop"
$AgentDir = Join-Path (Split-Path $PSScriptRoot -Parent) "agent"
$Version = $Version -replace "^v", ""

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "Node.js not found on PATH. Install Node.js 22+ from https://nodejs.org." }
$nodeVersion = (& node --version) 2>$null
if ($nodeVersion -notmatch "^v(22|2[3-9]|[3-9]\d)\.") {
  throw "Node.js 22+ is required for single-executable builds (found $nodeVersion)."
}

if (-not (Test-Path (Join-Path $AgentDir "sea-config.json"))) {
  throw "sea-config not found at $AgentDir\sea-config.json."
}

New-Item $OutDir -ItemType Directory -Force | Out-Null
Push-Location $AgentDir
try {
  # Stamp the version into the bundle (restored afterwards).
  $versionFile = Join-Path $AgentDir "src\version.js"
  $versionBackup = Get-Content $versionFile -Raw
  Set-Content $versionFile ("module.exports = " + (ConvertTo-Json $Version) + ";`n") -Encoding UTF8

  try {
    & npx --yes esbuild src/agent-entry.js --bundle --platform=node --format=cjs --outfile=dist/agent-entry.bundle.cjs --log-level=error
    if ($LASTEXITCODE -ne 0) { throw "esbuild bundling failed." }
    & node --experimental-sea-config sea-config.json
    if ($LASTEXITCODE -ne 0) { throw "SEA blob generation failed." }
  } finally {
    Set-Content $versionFile $versionBackup -NoNewline -Encoding UTF8
    Remove-Item (Join-Path $AgentDir "dist") -Recurse -Force -ErrorAction SilentlyContinue
  }

  $exe = Join-Path $OutDir "agent.exe"
  Copy-Item $node.Source $exe -Force

  $signtool = Get-Command signtool -ErrorAction SilentlyContinue
  if (-not $signtool) {
    $signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits" -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
      Select-Object -First 1 -ExpandProperty FullName
  }
  if (-not $signtool) { throw "signtool not found (install a Windows SDK). It is needed to strip the node signature before injection." }
  & $signtool remove /s $exe

  $raw = [System.Text.Encoding]::Latin1.GetString([System.IO.File]::ReadAllBytes($exe))
  $m = [regex]::Match($raw, "NODE_SEA_FUSE_[0-9a-f]+")
  if (-not $m.Success) { throw "SEA fuse not found in node binary." }

  $blob = Join-Path $AgentDir "sea-prep.blob"
  try {
    & npx --yes postject $exe NODE_SEA_BLOB $blob --sentinel-fuse $m.Value
    if ($LASTEXITCODE -ne 0) { throw "postject injection failed." }
  } finally {
    Remove-Item $blob -Force -ErrorAction SilentlyContinue
  }

  # Smoke test: version prints and exits 0; missing config fails fast.
  $out = & $exe --version
  if ($LASTEXITCODE -ne 0) { throw "--version must exit 0." }
  if (($out | Out-String).Trim() -ne "hyperv-agent $Version") { throw "stamped version mismatch (got '$out', want 'hyperv-agent $Version')." }
  & $exe 2>$null
  if ($LASTEXITCODE -eq 0) { throw "expected non-zero exit without config." }

  $zip = Join-Path $OutDir "hyperv-agent-$Version.zip"
  $selfcheck = Join-Path $PSScriptRoot "Test-AgentSelfCheck.ps1"
  if (-not (Test-Path $selfcheck)) { throw "self-check missing at $selfcheck." }
  Compress-Archive -Path $exe, $selfcheck -DestinationPath $zip -Force
  Write-Host "Built $zip (smoke OK, self-check included)." -ForegroundColor Green
} finally {
  Pop-Location
}
