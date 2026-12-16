# install.ps1 - Install runtime code patch for Enterprise Ontology Platform
# Auto-detects the install location, compares each file by SHA256 and updates
# ONLY the code files that changed (v2.0.0 -> current). Backs up originals first.
# Does NOT touch backend\data (instances / accounts / config); ports & dir unchanged.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
#   ... -File install.ps1 -InstallDir "C:\path"      # explicit install dir
#   ... -File install.ps1 -Yes                        # non-interactive
#   ... -File install.ps1 -Yes -NoRestart             # silent, no auto restart

param(
    [string]$InstallDir,
    [switch]$Yes,
    [switch]$NoRestart
)
$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
$manifestPath = Join-Path $here "manifest.json"
if (-not (Test-Path $manifestPath)) { Write-Error "manifest.json not found next to install.ps1"; exit 2 }
$manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

Write-Host "===== Detect install location ====="
if (-not $InstallDir) {
    $key = "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Enterprise Ontology Platform"
    if (Test-Path $key) {
        $InstallDir = (Get-ItemProperty $key -ErrorAction SilentlyContinue).InstallLocation
    }
}
if (-not $InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\OntologyPlatform" }
$marker = Join-Path $InstallDir "scripts\runtime-config.json"
if (-not (Test-Path $marker)) {
    Write-Warning ("No scripts\runtime-config.json under " + $InstallDir + " (not a platform install?)")
    if (-not $Yes) {
        $a = Read-Host "Continue using this as the install directory? [y/N]"
        if ($a -notmatch "^[Yy]") { Write-Host "Cancelled."; exit 1 }
    }
}
Write-Host ("Install directory: " + $InstallDir)

$bak = Join-Path (Split-Path $InstallDir -Parent) ("OntologyPlatform-patch-backup-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
Write-Host ("Backup directory:  " + $bak)

$updated = @(); $skipped = @(); $fail = @()
foreach ($m in $manifest) {
    $src = Join-Path $here ("files\" + $m.installPath)
    $dst = Join-Path $InstallDir $m.installPath
    if (-not (Test-Path $src)) { $fail += ($m.installPath + " (missing in package)"); continue }
    $dstDir = Split-Path $dst -Parent
    if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    $bakPath = Join-Path $bak $m.installPath
    $bakDir = Split-Path $bakPath -Parent
    if (-not (Test-Path $dst)) {
        # file not present on target (new since v2.0.0): just add it
        Copy-Item $src $dst -Force
        if (-not (Test-Path $bakDir)) { New-Item -ItemType Directory -Path $bakDir -Force | Out-Null }
        Copy-Item $src $bakPath -Force -ErrorAction SilentlyContinue
        $updated += ($m.installPath + "  [new]")
        continue
    }
    $dstSha = (Get-FileHash $dst -Algorithm SHA256).Hash
    if ($dstSha -eq $m.sha256) { $skipped += $m.installPath; continue }
    # different: back up original, then overwrite
    if (-not (Test-Path $bakDir)) { New-Item -ItemType Directory -Path $bakDir -Force | Out-Null }
    Copy-Item $dst $bakPath -Force
    Copy-Item $src $dst -Force
    $updated += $m.installPath
}

Write-Host ""
Write-Host ("Updated {0} file(s):" -f $updated.Count)
$updated | ForEach-Object { Write-Host ("  + " + $_) }
Write-Host ("Skipped (already up to date): {0} file(s)" -f $skipped.Count)
if ($fail.Count -gt 0) { Write-Warning ("Failures: " + ($fail -join ", ")); exit 2 }

Write-Host ""
if ($NoRestart) {
    Write-Host "Code updated. Restart the backend manually so the new code takes effect:"
    Write-Host ("  " + (Join-Path $InstallDir "scripts\start-services.ps1"))
} else {
    Write-Host "Code updated. Restart the backend so the new code takes effect."
    if ($Yes) {
        Write-Host "(-Yes silent mode) Restart manually: " + (Join-Path $InstallDir "scripts\start-services.ps1")
    } else {
        $r = Read-Host "Stop and restart all services now? [y/N]"
        if ($r -match "^[Yy]") {
            $stop  = Join-Path $InstallDir "scripts\stop-services.ps1"
            $start = Join-Path $InstallDir "scripts\start-services.ps1"
            if (Test-Path $stop)  { & $stop }
            Start-Sleep -Seconds 2
            if (Test-Path $start) { & $start }
            Write-Host "Services restarted."
        } else {
            Write-Host "Skipped restart. Run scripts\start-services.ps1 later."
        }
    }
}
Write-Host ("Done. Originals backed up to: " + $bak)
