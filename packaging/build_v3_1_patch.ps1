# build_v3_1_patch.ps1 - Build the V3.0.1 frontend code patch package.
#
# Base line : commit 317618a (V3.0 code patch, 2026-12-21) -- the previous shipped code patch.
# Covers    : 16d555b (instance list -> table + MCP access-token mask fix), a pure frontend
#             change on app.js / index.html (install-dir-relative path).
# Produces  dist\OntologyPlatform-CodePatch-V3.0.1-<stamp>.zip containing:
#             files\    (changed frontend files, mirror install-dir-relative path)
#             manifest.json (per-file source / installPath / sha256 / size)
#             install.ps1    (shared manifest-driven installer)
#             README*.md     (human notes, UTF-8 -- copied via glob, script stays ASCII-only)
#
# Layering: pure frontend patch; can be applied on any install that already has
#   the V3.0 code patch (OntologyPlatform-CodePatch-V3.0-*). install.ps1 is idempotent
#   (SHA-based, only updates files that differ, backs up originals).
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File build_v3_1_patch.ps1
$ErrorActionPreference = "Stop"
$root    = Split-Path -Parent $PSScriptRoot
$staging = Join-Path $PSScriptRoot "v3_1_patch"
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
$readmes = Get-ChildItem (Join-Path $PSScriptRoot "README*V3.1*.md") -ErrorAction SilentlyContinue
foreach ($rm in $readmes) { Copy-Item $rm.FullName (Join-Path $staging $rm.Name) -Force }
if (-not $readmes) { Write-Warning "No README*V3.1*.md found next to script (README will be missing from package)" }

$zip = Join-Path $dist ("OntologyPlatform-CodePatch-V3.0.1-" + $stamp + ".zip")
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $staging "*") -DestinationPath $zip -Force
Write-Host ""
Write-Host ("Patch package: {0} ({1:N1} KB)" -f $zip, ((Get-Item $zip).Length / 1KB))
Write-Host "Done."
