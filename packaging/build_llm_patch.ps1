# build_llm_patch.ps1 - Build the LLM user-isolation code patch package (V2.0.0 baseline -> 2026-12-16).
# Produces dist\OntologyPlatform-CodePatch-LLM-2.0.0-<stamp>.zip containing:
#   files\    (5 changed files, mirrored by install-dir-relative path)
#   manifest.json (per-file source / installPath / sha256 / size)
#   install.ps1    (shared with the main code patch; manifest-driven, self-contained)
#   README*.md     (human notes, UTF-8)
#
# Scope: LLM config per-user isolation (checkpoint S102):
#   - ai_helper/config.py   two-tier (platform + per-user) resolution, contextvar request user
#   - api/router_llm.py     scope=user/platform permission split (reveal/PUT/test admin-gated)
#   - api/auth_middleware.py sets the current LLM user contextvar
#   - frontend/app.js + frontend/index.html  "My LLM / Platform default" UI
# Layering: apply AFTER OntologyPlatform-CodePatch-2.0.0-*.zip (main runtime patch).
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File build_llm_patch.ps1
$ErrorActionPreference = "Stop"
$root    = Split-Path -Parent $PSScriptRoot
$staging = Join-Path $PSScriptRoot "llm_patch"
$dist    = Join-Path $PSScriptRoot "dist"
$stamp   = Get-Date -Format "yyyyMMdd"

$files = @(
    "backend\ai_helper\config.py",
    "backend\api\router_llm.py",
    "backend\api\auth_middleware.py",
    "frontend\app.js",
    "frontend\index.html"
)

if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path (Join-Path $staging "files") -Force | Out-Null
New-Item -ItemType Directory -Path $dist -Force | Out-Null

Write-Host "===== Collect changed files + SHA256 ====="
$manifest = @()
foreach ($f in $files) {
    $srcAbs = Join-Path $root $f
    if (-not (Test-Path $srcAbs)) { throw "Missing source: $f" }
    $dstAbs = Join-Path (Join-Path $staging "files") $f
    $dstDir = Split-Path $dstAbs -Parent
    if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    Copy-Item $srcAbs $dstAbs -Force
    $sha = (Get-FileHash $srcAbs -Algorithm SHA256).Hash
    $manifest += [pscustomobject]@{
        source      = $f
        installPath = $f
        sha256      = $sha
        size        = (Get-Item $srcAbs).Length
    }
    Write-Host ("  {0}" -f $f)
}
$json = $manifest | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText((Join-Path $staging "manifest.json"), $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Host ("manifest: {0} file(s)" -f $manifest.Count)

# shared install.ps1 (manifest-driven); READMEs via glob to keep this script ASCII-only
Copy-Item (Join-Path $PSScriptRoot "install.ps1") (Join-Path $staging "install.ps1") -Force
$readmes = Get-ChildItem (Join-Path $PSScriptRoot "README*LLM*.md") -ErrorAction SilentlyContinue
if (-not $readmes) { $readmes = Get-ChildItem (Join-Path $PSScriptRoot "README-*.md") -ErrorAction SilentlyContinue | Where-Object { $_.Name -match "LLM" } }
foreach ($rm in $readmes) { Copy-Item $rm.FullName (Join-Path $staging $rm.Name) -Force }

$zip = Join-Path $dist ("OntologyPlatform-CodePatch-LLM-2.0.0-" + $stamp + ".zip")
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $staging "*") -DestinationPath $zip -Force
Write-Host ""
Write-Host ("Patch package: {0} ({1:N1} KB)" -f $zip, ((Get-Item $zip).Length / 1KB))
Write-Host "Done."
