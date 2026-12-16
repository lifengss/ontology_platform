<#
apply-postgres-hotfix.ps1  (HF-16)
Purpose : Apply the "Postgres false-ready" fix to an ALREADY DEPLOYED instance.
          Replaces scripts/start-services.ps1 with the fixed version shipped
          alongside this script (start-services-fixed.ps1), with backup + parse check.

Run this on the remote desktop, in a NORMAL (non-elevated) PowerShell.
Copy BOTH files into the same folder first:
    apply-postgres-hotfix.ps1
    start-services-fixed.ps1

Usage:
  powershell -NoProfile -ExecutionPolicy Bypass -File .\apply-postgres-hotfix.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File .\apply-postgres-hotfix.ps1 -InstallDir "C:\Path\To\OntologyPlatform"
  powershell -NoProfile -ExecutionPolicy Bypass -File .\apply-postgres-hotfix.ps1 -CheckOnly

Note: this changes ONLY the deployment start script. No business code is touched.
      After success, restart the platform (start-platform.bat) to pick it up.
#>
param(
    [string]$InstallDir = "",
    [switch]$CheckOnly
)
$ErrorActionPreference = "Stop"

function Write-Step($m) { Write-Host "`n=== $m ===" -ForegroundColor Cyan }
function Write-Ok($m)   { Write-Host "  [OK] $m" -ForegroundColor Green }
function Write-Warn($m) { Write-Host "  [!!] $m" -ForegroundColor Yellow }

$fixed = Join-Path $PSScriptRoot "start-services-fixed.ps1"
if (-not (Test-Path $fixed)) { throw "start-services-fixed.ps1 not found next to this script: $fixed" }

# 1) locate installed instance
Write-Step "1/4 Locate installed instance"
if (-not $InstallDir) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\OntologyPlatform'),
        'C:\Users\Administrator\AppData\Local\Programs\OntologyPlatform',
        'C:\Program Files\OntologyPlatform',
        'C:\OntologyPlatform'
    )
    foreach ($c in $candidates) {
        if (Test-Path (Join-Path $c 'scripts\start-services.ps1')) { $InstallDir = $c; break }
    }
}
if (-not $InstallDir) { $InstallDir = Read-Host 'Install dir not auto-detected. Enter full path' }
$target = Join-Path $InstallDir 'scripts\start-services.ps1'
if (-not (Test-Path $target)) { throw "target not found: $target" }
Write-Ok "InstallDir = $InstallDir"

# 2) check whether already fixed
Write-Step "2/4 Check current state"
$cur = Get-Content $target -Raw
$hasFix = $cur -match 'function Wait-PostgresReady'
$fixedTxt = Get-Content $fixed -Raw
Write-Host "  current has Wait-PostgresReady : $hasFix"
Write-Host "  fixed   has Wait-PostgresReady : $($fixedTxt -match 'function Wait-PostgresReady')"
if ($CheckOnly) {
    if ($hasFix) { Write-Ok "Already fixed - nothing to do" } else { Write-Warn "Not fixed yet - run without -CheckOnly" }
    return
}
if ($hasFix -and ($cur.Trim() -eq $fixedTxt.Trim())) {
    Write-Ok "Already identical to fixed version - nothing to do"; return
}

# 3) backup then replace
Write-Step "3/4 Backup and replace"
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
Copy-Item $target "$target.bak-$stamp" -Force
Write-Ok "backup -> $target.bak-$stamp"
# Preserve original encoding: source files are UTF-8 with BOM in this product.
$bytes = [System.IO.File]::ReadAllBytes($fixed)
[System.IO.File]::WriteAllBytes($target, $bytes)
Write-Ok "replaced with fixed version ($($bytes.Length) bytes)"

# 4) parse check on the deployed file
Write-Step "4/4 Validate deployed script"
$errs = $null; $tokens = $null
[System.Management.Automation.Language.Parser]::ParseFile($target, [ref]$tokens, [ref]$errs) | Out-Null
if ($errs -and $errs.Count -gt 0) {
    Write-Warn "PARSE FAILED - rolling back from backup"
    Copy-Item "$target.bak-$stamp" $target -Force
    $errs | ForEach-Object { Write-Host "  ERR line $($_.Extent.StartLineNumber): $($_.Message)" }
    throw "syntax error; rolled back"
}
Write-Ok "PARSE OK ($($tokens.Count) tokens)"
Write-Host "`nDone. Now restart the platform (start-platform.bat, normal non-elevated)." -ForegroundColor Cyan
Write-Host "Expected console line: 'Postgres jiu xu (SELECT 1 probe passed)' followed by [3/5] backend and [4/5] frontend." -ForegroundColor Cyan
