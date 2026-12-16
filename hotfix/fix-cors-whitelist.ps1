<#
Fix-CorsWhitelist.ps1  (HF-15)
Purpose : Fix "Failed to fetch" when OntologyPlatform is opened via a LAN IP
          (e.g. http://10.124.69.160:8123/). Root cause is CORS: backend only
          allows localhost/127.0.0.1 unless ONTOLOGY_CORS_ORIGINS is injected.

What it does (deployment config only, NO business code is touched):
  1. Locate install dir automatically (or via -InstallDir).
  2. Back up runtime-config.json and start-services.ps1 with a timestamp.
  3. Add backend.corsOrigins = [localhost, 127.0.0.1, all local IPv4] to
     scripts/runtime-config.json (written as UTF-8 WITHOUT BOM).
  4. If scripts/start-services.ps1 lacks the CORS injection block, insert it
     immediately before the uvicorn Start-Process line.
  5. Optionally restart all services with -Restart.
  6. Verify the CORS preflight returns 200 + Access-Control-Allow-Origin.

Compatible: Windows PowerShell 5.1 and PowerShell 7+.
All strings are ASCII on purpose (PS 5.1 reads UTF-8-no-BOM .ps1 as ANSI).

Usage (run in a NORMAL, non-elevated PowerShell on the server):
  powershell -NoProfile -ExecutionPolicy Bypass -File .\fix-cors-whitelist.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File .\fix-cors-whitelist.ps1 -Restart
  powershell -NoProfile -ExecutionPolicy Bypass -File .\fix-cors-whitelist.ps1 -InstallDir "C:\Path\To\OntologyPlatform"
  powershell -NoProfile -ExecutionPolicy Bypass -File .\fix-cors-whitelist.ps1 -ExtraOrigin "http://my-host:8123"

NOTE ON PRIVILEGE: "Elevated" means right-click -> Run as administrator (UAC,
high integrity token). This script does NOT need it, and -Restart works better
WITHOUT it: start-services.ps1 starts postgres.exe directly in non-elevated
mode, while in elevated mode it must downgrade postgres via schtasks /RL LIMITED
(EDB postgres refuses to run under a high-integrity token), and schtasks may be
blocked by security policy (observed 2026-11-23 on a remote machine).
Elevation is only needed if the install dir is under a protected path like
C:\Program Files and you get "Access to the path ... is denied".
#>
param(
    [string]$InstallDir = "",
    [string]$ExtraOrigin = "",
    [switch]$Restart,
    [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"

function Write-Step($msg) { Write-Host "`n=== $msg ===" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "  [OK] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "  [!!] $msg" -ForegroundColor Yellow }

# ---------------------------------------------------------------- 1. locate
Write-Step "1/6 Locate installation directory"
if (-not $InstallDir) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\OntologyPlatform'),
        'C:\Users\Administrator\AppData\Local\Programs\OntologyPlatform',
        'C:\Program Files\OntologyPlatform',
        'C:\OntologyPlatform',
        (Join-Path (Get-Location).Path 'OntologyPlatform')
    )
    foreach ($c in $candidates) {
        if (Test-Path (Join-Path $c 'scripts\runtime-config.json')) { $InstallDir = $c; break }
    }
}
if (-not $InstallDir) { $InstallDir = Read-Host 'Install dir not auto-detected. Enter full path' }
$cfgPath = Join-Path $InstallDir 'scripts\runtime-config.json'
$svcPath = Join-Path $InstallDir 'scripts\start-services.ps1'
if (-not (Test-Path $cfgPath)) { throw "runtime-config.json not found at $cfgPath" }
if (-not (Test-Path $svcPath)) { throw "start-services.ps1 not found at $svcPath" }
Write-Ok "InstallDir = $InstallDir"

$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
$fe  = [int]$cfg.ports.frontend
$be  = [int]$cfg.ports.backend
Write-Ok "frontend=$fe  backend=$be"

# ---------------------------------------------------------------- 2. collect IPs
Write-Step "2/6 Collect local IPv4 addresses"
$ips = @()
try {
    $ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
        Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
        Select-Object -ExpandProperty IPAddress -Unique)
} catch {
    Write-Warn "Get-NetIPAddress unavailable, falling back to .NET DNS"
}
if ($ips.Count -eq 0) {
    $ips = @([System.Net.Dns]::GetHostAddresses([System.Net.Dns]::GetHostName()) |
        Where-Object { $_.AddressFamily -eq 'InterNetwork' } |
        ForEach-Object { $_.IPAddressToString } |
        Where-Object { $_ -notlike '127.*' -and $_ -notlike '169.254.*' } | Select-Object -Unique)
}
$origins = @("http://localhost:$fe", "http://127.0.0.1:$fe")
foreach ($ip in $ips) { $origins += "http://${ip}:$fe" }
if ($ExtraOrigin) { $origins += $ExtraOrigin }
$origins = @($origins | Select-Object -Unique)
foreach ($o in $origins) { Write-Ok "origin: $o" }

if ($CheckOnly) {
    Write-Step "CheckOnly: current state"
    Write-Host ("  runtime-config backend.corsOrigins = " + ($cfg.backend.corsOrigins -join ', '))
    $svcText0 = Get-Content $svcPath -Raw
    if ($svcText0 -match 'ONTOLOGY_CORS_ORIGINS') { Write-Ok "start-services.ps1 HAS CORS injection" }
    else { Write-Warn "start-services.ps1 MISSING CORS injection" }
    return
}

# ---------------------------------------------------------------- 3. backup
Write-Step "3/6 Backup files"
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
Copy-Item $cfgPath "$cfgPath.bak-$stamp" -Force
Copy-Item $svcPath "$svcPath.bak-$stamp" -Force
Write-Ok "backup suffix: .bak-$stamp"

# ---------------------------------------------------------------- 4. patch JSON
Write-Step "4/6 Patch runtime-config.json (UTF-8 without BOM)"
if ($cfg.PSObject.Properties.Name -contains 'backend') {
    $cfg.backend | Add-Member -NotePropertyName corsOrigins -NotePropertyValue ([string[]]$origins) -Force
} else {
    $cfg | Add-Member -NotePropertyName backend -NotePropertyValue ([pscustomobject]@{ corsOrigins = [string[]]$origins })
}
$json = $cfg | ConvertTo-Json -Depth 10
# PS 5.1 writes UTF-8 WITH BOM by default -> Python json.load would choke. Force no-BOM.
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($cfgPath, $json + "`r`n", $utf8NoBom)
$check = Get-Content $cfgPath -Raw | ConvertFrom-Json
Write-Ok ("written corsOrigins count = " + @($check.backend.corsOrigins).Count)
if (@($check.backend.corsOrigins).Count -lt 2) { throw "corsOrigins degraded to scalar - restore from backup and fix manually" }

# ---------------------------------------------------------------- 5. patch start script
Write-Step "5/6 Ensure start-services.ps1 injects ONTOLOGY_CORS_ORIGINS"
$svcText = Get-Content $svcPath -Raw
if ($svcText -match 'ONTOLOGY_CORS_ORIGINS') {
    Write-Ok "CORS injection already present - no change"
} else {
    $needle = 'Start-Process $venvPython -ArgumentList "-m","uvicorn"'
    $idx = $svcText.IndexOf($needle)
    if ($idx -lt 0) { throw "uvicorn Start-Process anchor not found; add CORS block manually (see HF-15 doc plan B)" }
    $block = @'
# CORS whitelist (HF-15): read backend.corsOrigins and inject before backend starts.
$corsOrigins = "http://localhost:$($P.frontend)"
if ($cfg.backend -and $cfg.backend.corsOrigins) { $corsOrigins = ($cfg.backend.corsOrigins -join ",") }
$env:ONTOLOGY_CORS_ORIGINS = $corsOrigins
Write-Host "  ONTOLOGY_CORS_ORIGINS = $corsOrigins"
'@
    $nl = "`r`n"
    $svcText = $svcText.Insert($idx, $block + $nl)
    [System.IO.File]::WriteAllText($svcPath, $svcText, $utf8NoBom)
    Write-Ok "CORS injection block inserted before uvicorn Start-Process"
}

# ---------------------------------------------------------------- 6. restart + verify
Write-Step "6/6 Restart and verify"
if ($Restart) {
    Write-Host "  Restarting all services (this stops/restarts postgres/neo4j/fuseki/backend/frontend)..." -ForegroundColor Yellow
    & powershell -NoProfile -ExecutionPolicy Bypass -File $svcPath -InstallDir $InstallDir
} else {
    Write-Warn "No restart performed. Env var takes effect only after restart."
    Write-Host  "  Run:  powershell -NoProfile -ExecutionPolicy Bypass -File `"$svcPath`" -InstallDir `"$InstallDir`""
}

# Verify preflight against the (possibly restarted) backend using the detected IP.
$probeOrigin = "http://$($ips[0]):$fe"
Write-Host "`n  Probing preflight with Origin: $probeOrigin"
try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$be/api/auth/login?mode=bearer" `
        -Method Options -UseBasicParsing -TimeoutSec 8 `
        -Headers @{ 'Origin' = $probeOrigin; 'Access-Control-Request-Method' = 'POST' }
    $acao = $r.Headers['Access-Control-Allow-Origin']
    if ($acao) { Write-Ok "HTTP $($r.StatusCode)  ACAO=$acao  -> CORS OK" }
    else { Write-Warn "HTTP $($r.StatusCode) but NO ACAO header -> likely NOT restarted yet" }
} catch {
    $code = ''
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    Write-Warn "Preflight HTTP $code (400 = Disallowed CORS origin, i.e. service not restarted yet)"
}

Write-Host "`nDone. If preflight still fails, restart services, then in a browser open the LAN URL and log in." -ForegroundColor Cyan
