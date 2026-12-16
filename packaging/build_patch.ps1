# build_patch.ps1 - Build the runtime code patch package (v2.0.0 -> current worktree).
# Produces dist\OntologyPlatform-CodePatch-2.0.0-<stamp>.zip containing:
#   files\ (changed files mirrored by install-dir-relative path)
#   manifest.json (per-file source / installPath / sha256 / size)
#   install.ps1    (pre-authored, runs on the target machine)
#   README*.md     (human notes, UTF-8)
# EXCLUDES backend\data (instance data; see build_data_update.ps1) and installer build scripts/docs.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File build_patch.ps1
$ErrorActionPreference = "Stop"
$root    = Split-Path -Parent $PSScriptRoot
$staging = Join-Path $PSScriptRoot "patch"
$dist    = Join-Path $PSScriptRoot "dist"
$stamp   = Get-Date -Format "yyyyMMdd"

# Each entry: "sourceRel | installDirRel". installDirRel defaults to sourceRel when omitted.
# Note: installer\scripts\* maps to <install>\scripts\* (runtime service scripts).
$files = @(
    "backend\main.py",
    "backend\tenant.py",
    "backend\api\auth_middleware.py",
    "backend\api\router_changesets.py",
    "backend\api\router_ingest.py",
    "backend\api\router_mcp.py",
    "backend\api\router_ontologies.py",
    "backend\api\router_projects.py",
    "backend\auth\__init__.py",
    "backend\capabilities\__init__.py",
    "backend\core\pg_instance_store.py",
    "backend\core\project_store.py",
    "backend\core\trace.py",
    "backend\dictionary\__init__.py",
    "backend\jena_adapter\client.py",
    "backend\jena_adapter\rdf_sync.py",
    "backend\mcp_server\__init__.py",
    "backend\neo4j_sync\__init__.py",
    "backend\schemas\project.py",
    "backend\modeling_translator\turtle_parser.py",
    "backend\scripts\migrate_jena_graphs.py",
    "backend\scripts\visibility_migration_checklist.py",
    "frontend\app.js",
    "frontend\index.html",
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

# copy pre-authored install.ps1 + README (glob to keep this script ASCII-only)
Copy-Item (Join-Path $PSScriptRoot "install.ps1") (Join-Path $staging "install.ps1") -Force
$readmes = Get-ChildItem (Join-Path $PSScriptRoot "README*.md") -ErrorAction SilentlyContinue
foreach ($rm in $readmes) { Copy-Item $rm.FullName (Join-Path $staging $rm.Name) -Force }

$zip = Join-Path $dist ("OntologyPlatform-CodePatch-2.0.0-" + $stamp + ".zip")
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $staging "*") -DestinationPath $zip -Force
Write-Host ""
Write-Host ("Patch package: {0} ({1:N1} KB)" -f $zip, ((Get-Item $zip).Length / 1KB))
Write-Host "Done."
