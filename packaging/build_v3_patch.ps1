# build_v3_patch.ps1 - Build the V3.0 runtime code patch package (since last code patch).
#
# Base line : commit 39fc607 (S106 Grant, 2026-12-18) -- the last shipped code patch.
# Covers    : V3.0 four-batch 35 FP + S119 notifications + S120 email enforcement
#             + S121 usage dashboard + S122 per-user filter + resource-download skill
#             (all runtime code changed between 39fc607..HEAD, tests excluded).
# Produces  dist\OntologyPlatform-CodePatch-V3.0-<stamp>.zip containing:
#             files\    (changed files, mirrored by install-dir-relative path)
#             manifest.json (per-file source / installPath / sha256 / size)
#             install.ps1    (shared manifest-driven installer)
#             README*.md     (human notes, UTF-8 -- copied via glob, script stays ASCII-only)
#
# EXCLUDES backend\data (instance data) and installer build scripts/docs.
# Layering: this is an additive patch; install.ps1 is idempotent (SHA-based, only
#   updates files that differ, backs up originals). Safe on any install that already
#   has the S101 main runtime patch (or directly on a fresh current baseline).
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File build_v3_patch.ps1
$ErrorActionPreference = "Stop"
$root    = Split-Path -Parent $PSScriptRoot
$staging = Join-Path $PSScriptRoot "v3_patch"
$dist    = Join-Path $PSScriptRoot "dist"
$stamp   = Get-Date -Format "yyyyMMdd"

# Each entry: "sourceRel" (default installPath = sourceRel) or "sourceRel | installDirRel".
# All backend\* and frontend\* map 1:1 to the install tree (see installer\build.ps1 payload layout).
$files = @(
    # backend/api
    "backend\api\auth_middleware.py",
    "backend\api\router_audit_mcp.py",
    "backend\api\router_auth.py",
    "backend\api\router_changesets.py",
    "backend\api\router_ingest.py",
    "backend\api\router_notifications.py",
    "backend\api\router_ontologies.py",
    "backend\api\router_projects.py",
    "backend\api\router_system.py",
    "backend\api\router_usage.py",
    "backend\api\router_v3c.py",
    "backend\api\router_v3d.py",
    # backend top-level
    "backend\config.py",
    "backend\main.py",
    "backend\mcp_stdio_bridge.py",
    "backend\mcp_user_token.py",
    # backend/auth
    "backend\auth\__init__.py",
    # backend/core
    "backend\core\edit_policy.py",
    "backend\core\impact.py",
    "backend\core\ratelimit.py",
    "backend\core\trace.py",
    "backend\core\usage.py",
    # backend/mcp_server
    "backend\mcp_server\__init__.py",
    # backend/notification
    "backend\notification\__init__.py",
    "backend\notification\alerts.py",
    "backend\notification\announce.py",
    "backend\notification\email_sender.py",
    # backend/resources (resource-download center: skill bundle + manifest)
    "backend\resources\manifest.json",
    "backend\resources\ontology-platform-user.zip",
    # backend/schemas
    "backend\schemas\auth.py",
    "backend\schemas\changesets.py",
    "backend\schemas\ontology.py",
    "backend\schemas\project.py",
    # frontend
    "frontend\app.js",
    "frontend\index.html",
    # runtime service scripts (installer\scripts\* maps to <install>\scripts\* ; see installer\build.ps1)
    "installer\scripts\install-deps.ps1 | scripts\install-deps.ps1",
    "installer\scripts\start-services.ps1 | scripts\start-services.ps1"
)

if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path (Join-Path $staging "files") -Force | Out-Null
New-Item -ItemType Directory -Path $dist -Force | Out-Null

Write-Host "===== Collect changed files + SHA256 ====="
$manifest = @()
foreach ($f in $files) {
    $parts  = $f.Split("|")
    $srcRel = $parts[0].Trim()
    $dstRel = if ($parts.Count -gt 1) { $parts[1].Trim() } else { $srcRel }
    $srcAbs = Join-Path $root $srcRel
    if (-not (Test-Path $srcAbs)) { throw "Missing source: $srcRel" }
    $dstAbs = Join-Path (Join-Path $staging "files") $dstRel
    $dstDir = Split-Path $dstAbs -Parent
    if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    Copy-Item $srcAbs $dstAbs -Force
    $sha = (Get-FileHash $srcAbs -Algorithm SHA256).Hash
    $manifest += [pscustomobject]@{
        source      = $srcRel
        installPath = $dstRel
        sha256      = $sha
        size        = (Get-Item $srcAbs).Length
    }
    Write-Host ("  {0,-52} -> {1}" -f $srcRel, $dstRel)
}
$json = $manifest | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText((Join-Path $staging "manifest.json"), $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Host ("manifest: {0} file(s)" -f $manifest.Count)

# shared install.ps1 (manifest-driven); README via glob to keep this script ASCII-only
Copy-Item (Join-Path $PSScriptRoot "install.ps1") (Join-Path $staging "install.ps1") -Force
$readmes = Get-ChildItem (Join-Path $PSScriptRoot "README*V3*.md") -ErrorAction SilentlyContinue
foreach ($rm in $readmes) { Copy-Item $rm.FullName (Join-Path $staging $rm.Name) -Force }
if (-not $readmes) { Write-Warning "No README*V3*.md found next to script (README will be missing from package)" }

$zip = Join-Path $dist ("OntologyPlatform-CodePatch-V3.0-" + $stamp + ".zip")
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $staging "*") -DestinationPath $zip -Force
Write-Host ""
Write-Host ("Patch package: {0} ({1:N1} KB)" -f $zip, ((Get-Item $zip).Length / 1KB))
Write-Host "Done."
