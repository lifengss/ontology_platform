# build_grant_patch.ps1 - Build the frontend grant-editor code patch package.
# Produces dist\OntologyPlatform-CodePatch-Grant-<stamp>.zip containing:
#   files\    (2 changed frontend files, install-dir-relative path)
#   manifest.json (per-file source / installPath / sha256 / size)
#   install.ps1    (shared manifest-driven installer)
#   README*.md     (human notes, UTF-8)
#
# Scope: frontend resource-level grant (授权) editor now supports MULTIPLE grants
#   and BOTH scopes (project | ontology). Backend GrantIn already supports this;
#   this is a pure frontend completion (checkpoint S106).
#   - frontend/app.js     grant column -> "N grants >" button + editGrants modal
#                         (multi-row scope/target/level, saveGrants sends array)
#   - frontend/index.html table header 6 cols -> 5 cols, updated hint text
# Layering: independent frontend-only patch; can be applied on any v2.0.x install
#   that already has the main runtime code patch (OntologyPlatform-CodePatch-2.0.0-*).
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File build_grant_patch.ps1
$ErrorActionPreference = "Stop"
$root    = Split-Path -Parent $PSScriptRoot
$staging = Join-Path $PSScriptRoot "grant_patch"
$dist    = Join-Path $PSScriptRoot "dist"
$stamp   = Get-Date -Format "yyyyMMdd"

$files = @(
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

# shared install.ps1 (manifest-driven); README via glob to keep this script ASCII-only
Copy-Item (Join-Path $PSScriptRoot "install.ps1") (Join-Path $staging "install.ps1") -Force
$readmes = Get-ChildItem (Join-Path $PSScriptRoot "README*grant*.md") -ErrorAction SilentlyContinue
if (-not $readmes) { $readmes = Get-ChildItem (Join-Path $PSScriptRoot "README-*.md") -ErrorAction SilentlyContinue | Where-Object { $_.Name -match "grant" } }
foreach ($rm in $readmes) { Copy-Item $rm.FullName (Join-Path $staging $rm.Name) -Force }

$zip = Join-Path $dist ("OntologyPlatform-CodePatch-Grant-" + $stamp + ".zip")
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $staging "*") -DestinationPath $zip -Force
Write-Host ""
Write-Host ("Patch package: {0} ({1:N1} KB)" -f $zip, ((Get-Item $zip).Length / 1KB))
Write-Host "Done."
