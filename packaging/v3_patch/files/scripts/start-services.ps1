# start-services.ps1 — 按 runtime-config.json 启动全部服务（可重复执行：先按端口清理旧实例）
# 兼容 PowerShell 5.1。
param(
    [string]$InstallDir = ""
)
$ErrorActionPreference = "Stop"
if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$cfgPath = Join-Path $PSScriptRoot "runtime-config.json"
if (-not (Test-Path $cfgPath)) { Write-Host "未找到 runtime-config.json，请先运行安装（install-deps.ps1）" -ForegroundColor Red; exit 1 }
$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
$P = $cfg.ports
$logsDir = Join-Path $InstallDir "logs"
New-Item -ItemType Directory -Path $logsDir -Force | Out-Null

Write-Host "===== 启动 企业业务本体平台 =====" -ForegroundColor Cyan
Write-Host ("安装目录: {0}" -f $InstallDir)
Write-Host ("端口: backend={0} frontend={1} fuseki={2} neo4j={3}/{4} postgres={5}" -f $P.backend, $P.frontend, $P.fuseki, $P.neo4jHttp, $P.neo4jBolt, $P.postgres)

# Java 环境（config 中为斜杠路径，JAVA_HOME/PATH 还原反斜杠以兼容 .bat）
if ($cfg.java.home) {
    $javaHomeLocal = $cfg.java.home -replace '/', '\'
    $env:JAVA_HOME = $javaHomeLocal
    $env:PATH = "$javaHomeLocal\bin;$env:PATH"
}
# Postgres bin 入 PATH
$pgBin = Join-Path $InstallDir "deps\pgsql\bin"
$env:PATH = "$pgBin;$env:PATH"
# Python 定位双模式自适应（2026-11-20 绿色部署）：venv（system/MSI bundled 模式）优先，
# embedded（embeddable 绿色部署，无 venv）回退 runtime\python\python.exe
$venvPython = Join-Path $InstallDir "runtime\venv\Scripts\python.exe"
$embedPython = Join-Path $InstallDir "runtime\python\python.exe"
if (Test-Path $venvPython) {
    # venv 模式（system / MSI bundled）
} elseif (Test-Path $embedPython) {
    Write-Host "runtime\venv 不存在（embedded 绿色部署模式），使用捆绑解释器：$embedPython"
    $venvPython = $embedPython
} else {
    Write-Host "未找到 Python 解释器（$venvPython / $embedPython 均缺失，请重新运行安装）" -ForegroundColor Red
    exit 1
}

function Stop-ByPort([int]$port) {
    $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($conns) {
        $pids = $conns | Select-Object -ExpandProperty OwningProcess -Unique
        foreach ($procId in $pids) {
            try { Stop-Process -Id $procId -Force -ErrorAction Stop; Write-Host "  已停止占用端口 $port 的进程 PID=$procId" } catch {}
        }
    }
}
function Wait-Port([int]$port, [int]$seconds = 60) {
    for ($i = 0; $i -lt $seconds; $i++) {
        try {
            $c = New-Object System.Net.Sockets.TcpClient
            $c.Connect("127.0.0.1", $port)
            $c.Close()
            return $true
        } catch { Start-Sleep -Seconds 1 }
    }
    return $false
}
# 等待 Neo4j 就绪：进度条 + 快速失败。
# 真机事故（2026-10-29）：配置错误致 Neo4j 秒退，旧逻辑盲等 300s 且无输出（用户以为死机）。
# 现行为：每 10s 打印一条进度；进程存活 15s 宽限（bat→cmd→java 启动延迟）后若 java 进程
# 已退出 → 立即判定启动失败并打印启动日志尾部，不再空等。
function Show-LogTail([string]$f) {
    if (Test-Path $f) {
        $sz = (Get-Item $f).Length
        if ($sz -gt 0) {
            Write-Host ("  日志尾部（{0}）：" -f $f) -ForegroundColor Yellow
            Get-Content $f -Tail 15 | ForEach-Object { Write-Host "    $_" }
        }
    }
}
function Wait-Neo4j([string]$dir, [int]$port, [string]$consoleLog, [int]$seconds) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $lastTick = -1
    while ($sw.Elapsed.TotalSeconds -lt $seconds) {
        try {
            $c = New-Object System.Net.Sockets.TcpClient
            $c.Connect("127.0.0.1", $port)
            $c.Close()
            return $true
        } catch {}
        if ($sw.Elapsed.TotalSeconds -ge 15) {
            $alive = Get-CimInstance Win32_Process -Filter "Name='java.exe'" -ErrorAction SilentlyContinue |
                Where-Object { $_.CommandLine -and ($_.CommandLine -like "*$dir*") }
            if (-not $alive) {
                Write-Host ("  Neo4j 进程已退出（耗时 {0:N0}s）——判定为启动失败，不再等待" -f $sw.Elapsed.TotalSeconds) -ForegroundColor Red
                Show-LogTail $consoleLog
                Show-LogTail (Join-Path $dir "logs\debug.log")
                return $false
            }
        }
        $tick = [int]($sw.Elapsed.TotalSeconds / 10)
        if ($tick -ne $lastTick) {
            $lastTick = $tick
            $fill = [Math]::Min(20, [int]($sw.Elapsed.TotalSeconds / $seconds * 20))
            Write-Host ("  Neo4j 启动中 [{0}{1}] {2:N0}s/{3}s（首次启动较慢，请耐心等待）" -f ('#' * $fill), ('-' * (20 - $fill)), $sw.Elapsed.TotalSeconds, $seconds)
        }
        Start-Sleep -Seconds 1
    }
    Write-Host ("Neo4j 启动超时（{0}s）" -f $seconds) -ForegroundColor Red
    Show-LogTail $consoleLog
    Show-LogTail (Join-Path $dir "logs\debug.log")
    return $false
}
# 等待 Fuseki 就绪：端口 + 数据集真实探活（发真实 SPARQL ASK 查询）。
# 真机事故（2026-10-29）：TDB 数据目录不可写（C:\Program Files\... 下 Users 仅读+执行）→
# 数据集初始化失败但端口照常监听 → 旧逻辑 Wait-Port 判"就绪" → 后端探针报 jena unavailable。
# 端口就绪 ≠ 服务可用：query 返回 200 才算就绪；失败时做写权限诊断给出明确原因。
# 2026-10-30 修复：旧探活用 /{ds}/ping——Fuseki（Jena 5.x）根本没有 ping 端点
# （数据集只暴露 ttl 配置的 query/update/load/data 子路径），必 404 "No Fuseki dispatch"
# → 探活恒超时 60s → 启动中止、后续服务全不起（实锤：控制台日志 29 次 404）。
function Wait-Fuseki([int]$port, [string]$installDir, [string]$consoleLog, [string]$ttl) {
    # 数据集名从安装后的 ttl 读取（与后端 JENA_DATASET=ontology 保持一致）
    $ds = "ontology"
    if (Test-Path $ttl) {
        $m = [regex]::Match([System.IO.File]::ReadAllText($ttl), 'fuseki:name\s+"([^"]+)"')
        if ($m.Success) { $ds = $m.Groups[1].Value }
    }
    if (-not (Wait-Port $port 60)) {
        Write-Host "  Fuseki 端口未监听（60s）——判定启动失败" -ForegroundColor Red
        Show-LogTail $consoleLog
        Show-LogTail (Join-Path $installDir "logs\fuseki-console.err.log")
        return $false
    }
    # 探活 = 真实 SPARQL ASK 查询（与后端 jena_adapter 探针同口径）：
    # 数据集真正可用才 200；TDB2 初始化失败会返回 5xx（端口在监听但数据层坏了照样能判出来）
    $queryUrl = "http://127.0.0.1:" + $port + "/" + $ds + "/query?query=" + [Uri]::EscapeDataString("ASK { ?s ?p ?o }")
    Write-Host "  Fuseki 端口已监听，数据集 $ds 真实探活（SPARQL ASK 查询）..."
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $lastTick = -1
    $lastStatus = 0
    while ($sw.Elapsed.TotalSeconds -lt 60) {
        try {
            $req = [System.Net.HttpWebRequest]::Create($queryUrl)
            $req.Method = "GET"
            $req.Timeout = 3000
            $req.ReadWriteTimeout = 3000
            $resp = $req.GetResponse()
            $code = [int]$resp.StatusCode
            $resp.Close()
            if ($code -eq 200) { return $true }
            $lastStatus = $code
        } catch [System.Net.WebException] {
            $r = $_.Exception.Response
            if ($r) { $lastStatus = [int]$r.StatusCode; $r.Close() }
        } catch {}
        $tick = [int]($sw.Elapsed.TotalSeconds / 10)
        if ($tick -ne $lastTick) {
            $lastTick = $tick
            Write-Host ("  Fuseki 探活中... {0:N0}s/60s（上次状态={1}）" -f $sw.Elapsed.TotalSeconds, $lastStatus)
        }
        Start-Sleep -Seconds 2
    }
    Write-Host ("Fuseki 数据集不可用（端口监听中，但 query 状态={0}）——不判就绪" -f $lastStatus) -ForegroundColor Red
    # 根因诊断：TDB 数据目录是否可写（真机事故根因）
    $tdb = Join-Path $installDir "backend\data\fuseki"
    $writable = $false
    try {
        New-Item -ItemType Directory -Path $tdb -Force -ErrorAction Stop | Out-Null
        $probeFile = Join-Path $tdb (".wprobe_" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
        [System.IO.File]::WriteAllText($probeFile, "ok")
        Remove-Item $probeFile -Force
        $writable = $true
    } catch {}
    if (-not $writable) {
        Write-Host ("  根因: TDB 数据目录不可写: {0}" -f $tdb) -ForegroundColor Yellow
        Write-Host "  （C:\Program Files\... 默认 Users 仅读+执行——重跑安装器完成 7.5 步授权，或手动 icacls 授予当前用户完全控制后重启）" -ForegroundColor Yellow
    }
    Show-LogTail $consoleLog
    Show-LogTail (Join-Path $installDir "logs\fuseki-console.err.log")
    return $false
}

# Postgres 真实探活（2026-11-24 hotfix：端口就绪 != 服务可用）。
# 强杀后数据目录进入 crash recovery：进程已监听 5432，但一切查询报
# "FATAL: the database system is starting up"。此时 Wait-Port 会误判为就绪，
# 后续 createdb / psql 二次确认必然失败并 exit 1，导致后端与前端从未启动。
# 这里只认 `SELECT 1` 真正返回 1；期间每 5s 打印进度（含上次错误），
# 超时打印最后错误 + Postgres 日志尾部并 return $false。
function Wait-PostgresReady([string]$pgBin, [int]$port, [string]$user,
                            [string]$errLog, [int]$seconds = 90) {
    $psql = Join-Path $pgBin "psql.exe"
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"   # 启动期 psql 往 stderr 写错误，勿触发 NativeCommandError
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $lastTick = -1
    $lastErr = ""
    try {
        while ($sw.Elapsed.TotalSeconds -lt $seconds) {
            $raw = & $psql -h 127.0.0.1 -p $port -U $user -tAc "SELECT 1" 2>&1 | Out-String
            $val = ("$raw").Trim()
            if ($val -eq "1") {
                Write-Host ("  Postgres 就绪（SELECT 1 探活通过，耗时 {0:N0}s）" -f $sw.Elapsed.TotalSeconds)
                return $true
            }
            $lastErr = ($val -replace "`r?`n", " ")
            if ($lastErr.Length -gt 200) { $lastErr = $lastErr.Substring(0, 200) }
            $tick = [int]($sw.Elapsed.TotalSeconds / 5)
            if ($tick -ne $lastTick) {
                $lastTick = $tick
                Write-Host ("  Postgres 探活中... {0:N0}s/{1}s（{2}）" -f $sw.Elapsed.TotalSeconds, $seconds, $lastErr)
            }
            Start-Sleep -Seconds 2
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }
    Write-Host ("Postgres 未就绪（{0}s 内 SELECT 1 未返回 1）：{1}" -f $seconds, $lastErr) -ForegroundColor Red
    Show-LogTail $errLog
    return $false
}

# 1) 先清理本安装目录可能残留的旧实例（按当前配置端口 + 按命令行匹配本目录进程）
Write-Host "[1/5] 清理旧实例（若存在）..."
foreach ($port in @($P.backend, $P.frontend, $P.fuseki, $P.neo4jHttp, $P.neo4jBolt, $P.postgres)) { Stop-ByPort $port }
# 兜底：上次安装/运行若分配过不同端口，按端口杀不到；凡命令行包含本安装目录的
# java/python 进程均属于本安装，直接清理（开发态进程在别的目录，不受影响）
Get-CimInstance Win32_Process -Filter "Name='java.exe' OR Name='javaw.exe' OR Name='python.exe' OR Name='pythonw.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and ($_.CommandLine -like "*$InstallDir*") } | ForEach-Object {
        Write-Host "  已停止残留进程 PID=$($_.ProcessId) ($($_.Name))"
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
Start-Sleep -Seconds 2
$stillBusy = @()
foreach ($port in @($P.backend, $P.frontend, $P.fuseki, $P.neo4jHttp, $P.neo4jBolt, $P.postgres)) {
    $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($conns) { $stillBusy += $port }
}
if ($stillBusy.Count -gt 0) {
    Write-Host "端口仍被其他程序占用：$($stillBusy -join ', ')。请关闭占用程序或重新运行安装器自动重分配端口。" -ForegroundColor Red
    exit 1
}

# 2) 依赖服务
Write-Host "[2/5] 启动 Fuseki / Neo4j / Postgres ..."
$jenaDir = Join-Path $InstallDir "deps\apache-jena-fuseki-5.1.0"
$ttl = Join-Path $InstallDir "backend\fuseki-config.ttl"
# 控制台输出重定向到日志：隐藏窗口 + 不重定向 → 数据集初始化失败的报错无人可见
# （真机事故：TDB 目录不可写 → 数据集 503，端口照常监听，旧逻辑误判就绪）
$fusekiConsoleLog = Join-Path $logsDir "fuseki-console.log"
Start-Process (Join-Path $jenaDir "fuseki-server.bat") -ArgumentList "--port $($P.fuseki) --config `"$ttl`"" -WorkingDirectory $jenaDir -WindowStyle Hidden -RedirectStandardOutput $fusekiConsoleLog -RedirectStandardError (Join-Path $logsDir "fuseki-console.err.log")
Write-Host "  Fuseki :$($P.fuseki) 启动中（端口 + 数据集 ping 真实探活；端口就绪 ≠ 服务可用）..."
if (-not (Wait-Fuseki $P.fuseki $InstallDir $fusekiConsoleLog $ttl)) { exit 1 }
Write-Host "  Fuseki 就绪（数据集 ping OK）"

$n4jDir = Get-ChildItem (Join-Path $InstallDir "deps") -Directory -Filter "neo4j-community-*" | Select-Object -First 1
if (-not $n4jDir) { Write-Host "未找到 Neo4j 目录" -ForegroundColor Red; exit 1 }
# 控制台输出重定向到日志：隐藏窗口跑 neo4j.bat console，失败时若不重定向就无人可见
# 报错（真机事故：-Djava.io.tmpdir 未加引号 → ClassNotFoundException 静默退出）。
$n4jConsoleLog = Join-Path $n4jDir.FullName "logs\neo4j-console.log"
Start-Process (Join-Path $n4jDir.FullName "bin\neo4j.bat") -ArgumentList "console" -WorkingDirectory $n4jDir.FullName -WindowStyle Hidden -RedirectStandardOutput $n4jConsoleLog -RedirectStandardError (Join-Path $n4jDir.FullName "logs\neo4j-console.err.log")
Write-Host "  Neo4j :$($P.neo4jHttp) 启动中（首次启动通常 1-3 分钟，下方有进度条；失败会立即报错并打印日志）..."
if (-not (Wait-Neo4j $n4jDir.FullName $P.neo4jHttp $n4jConsoleLog 300)) { exit 1 }
Write-Host "  Neo4j 就绪"

$pgData = $cfg.postgres.dataDir
$pgUser = "ont"
if ($cfg.postgres.user) { $pgUser = $cfg.postgres.user }
$pgDb = "ont"
if ($cfg.postgres.dbname) { $pgDb = $cfg.postgres.dbname }
if (-not (Test-Path (Join-Path $pgData "PG_VERSION"))) { Write-Host "Postgres 数据目录未初始化，请先运行安装" -ForegroundColor Red; exit 1 }
# Postgres VC++ 运行库自检+自愈（2026-12-21 加固）：EDB postgres 依赖
# vcruntime140/_1/msvcp140，安装后 DLL 可能被杀软隔离/误删 → postgres 报
# 0xC0000135/0xC0000142 起不来。启动前校验，缺失/0字节则从捆绑 JDK bin 自愈。
$pgDllSrcCands = @()
if ($cfg.java.home) { $pgDllSrcCands += (Join-Path ($cfg.java.home -replace '/', '\') "bin") }
$pgDllSrcCands += @(Get-ChildItem (Join-Path $InstallDir "deps\jdk-21*") -Directory -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName "bin" })
$pgDllMissing = @()
foreach ($dll in @("vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll")) {
    $dst = Join-Path $pgBin $dll
    if ((Test-Path $dst) -and (Get-Item $dst).Length -gt 0) { continue }
    $found = $null
    foreach ($sb in $pgDllSrcCands) {
        $c = Join-Path $sb $dll
        if ((Test-Path $c) -and (Get-Item $c).Length -gt 0) { $found = $c; break }
    }
    if ($found) {
        Copy-Item $found $dst -Force
        Write-Host ("  Postgres 运行库自愈：$dll <- " + (Split-Path $found)) -ForegroundColor Yellow
    } else {
        $pgDllMissing += $dll
    }
}
if ($pgDllMissing.Count -gt 0) {
    Write-Host ("Postgres 缺少 VC++ 运行库（{0}）且无可用补充源——postgres 将报 0xC0000135/0xC0000142 无法启动；请重新运行安装或应用预置运行库的补丁包。" -f ($pgDllMissing -join ', ')) -ForegroundColor Red
    exit 1
}
# Postgres 启动策略（EDB 版 postgres 拒绝在高完整性令牌下运行）：
#   - 非提升态（双击 bat 的常态）：直接启动 postgres.exe
#   - 提升态（右键"以管理员身份运行"）：经一次性计划任务以 LIMITED（中完整性）身份运行
# 数据/日志同在 C:\ProgramData\OntologyPlatform（非提升态可写，见 install-deps.ps1 第 4 节注释）。
$pgDataRoot = Join-Path $env:ProgramData "OntologyPlatform"
$pgLogDir = Join-Path $pgDataRoot "logs\postgres"
New-Item -ItemType Directory -Force -Path $pgLogDir | Out-Null
$pgExe = Join-Path $pgBin "postgres.exe"
$pgErrLog = Join-Path $pgLogDir "postgres-err.log"
$curUser = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$isElevated = (New-Object System.Security.Principal.WindowsPrincipal($curUser)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
$createdOk = $false   # 非提升态分支不创建计划任务，统一探活逻辑里需有定义
if ($isElevated) {
    # 提升态降权启动，两级策略（2026-11-23 远程机实锤：安全策略禁 schtasks → "Access is
    # denied"，此前直接失败退出）：
    #   1) 首选一次性计划任务（RL LIMITED，中完整性）——干净、无窗口
    #   2) 回退 explorer.exe 派生：explorer 恒为中完整性进程，其子进程继承中完整性令牌，
    #      EDB postgres 可运行（2026-11-20 安装修复记录现场方案，效果等价；临时 bat 自删除）
    $pgStarted = $false
    $tn = "OntologyPlatform-PG-$($P.postgres)"
    $tr = 'cmd.exe /c "' + $pgExe + '" -D "' + $pgData + '" >> "' + $pgErrLog + '" 2>&1'
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $null = & schtasks.exe /Create /F /TN $tn /SC ONCE /ST 00:00:00 /RL LIMITED /TR $tr 2>&1
    $createdOk = ($LASTEXITCODE -eq 0)
    if ($createdOk) {
        $null = & schtasks.exe /Run /TN $tn 2>&1
        if ($LASTEXITCODE -eq 0) {
            $pgStarted = $true
            Write-Host "  Postgres :$($P.postgres) 经计划任务降权启动（日志 $pgLogDir\）..."
        } else {
            & schtasks.exe /Delete /F /TN $tn 2>&1 | Out-Null
        }
    }
    if (-not $pgStarted) {
        Write-Host "  计划任务降权不可用（被安全策略禁用），回退 explorer.exe 派生中完整性进程..."
        $pgBat = Join-Path $pgLogDir "_pg_start_tmp.bat"
        # bat 不写中文（PS 5.1 无 BOM 兼容）；启动后自删除
        Set-Content -Path $pgBat -Value (('@echo off', 'cd /d "' + $pgBin + '"', '"' + $pgExe + '" -D "' + $pgData + '" >> "' + $pgErrLog + '" 2>&1', 'del "%~f0"') -join "`r`n") -Encoding ascii
        Start-Process -FilePath "$env:SystemRoot\explorer.exe" -ArgumentList ('"' + $pgBat + '"')
        Write-Host "  Postgres :$($P.postgres) 经 explorer 派生降权启动（日志 $pgLogDir\）..."
        Start-Sleep -Seconds 2
        Remove-Item $pgBat -Force -ErrorAction SilentlyContinue
    }
    $ErrorActionPreference = $prevEap
    if ($createdOk) { & schtasks.exe /Delete /F /TN $tn 2>&1 | Out-Null }
} else {
    Start-Process -FilePath $pgExe -ArgumentList ('-D "{0}"' -f $pgData) -WorkingDirectory $pgBin -RedirectStandardError $pgErrLog -WindowStyle Hidden
    Write-Host "  Postgres :$($P.postgres) 等待中（日志 $pgLogDir\ 与 $pgErrLog）..."
}
# 统一真实探活：两个启动分支都只负责拉起进程，是否可用由 SELECT 1 判定。
# 90s 上限覆盖 crash recovery；端口在监听但查询被拒时不会误判为就绪。
if (-not (Wait-PostgresReady $pgBin $P.postgres $pgUser $pgErrLog 90)) {
    # 启动失败专项诊断（2026-12-21）：扫错误日志识别运行库类失败，给出可操作指引
    if (Test-Path $pgErrLog) {
        $pgTail = (Get-Content $pgErrLog -Tail 20 -ErrorAction SilentlyContinue) -join "`n"
        if ($pgTail -match "0xC0000135|0xC0000142") {
            Write-Host "  诊断：错误日志含 0xC0000135/0xC0000142（VC++ 运行库缺失/损坏）。请检查 $pgBin 下 vcruntime140.dll / vcruntime140_1.dll / msvcp140.dll 是否存在且非 0 字节（可能被杀毒软件隔离）。" -ForegroundColor Red
        }
    }
    if ($createdOk) { & schtasks.exe /Delete /F /TN $tn 2>&1 | Out-Null }
    Write-Host "Postgres 未通过真实探活，平台启动中止（详见 $pgLogDir\ 与 $pgErrLog）" -ForegroundColor Red; exit 1
}
if ($createdOk) { & schtasks.exe /Delete /F /TN $tn 2>&1 | Out-Null }
# 幂等确保业务库存在（安装期是提升态无法启动 postgres，故推迟到首次启动时创建）。
# 显式 -h 127.0.0.1：psql 默认连 localhost，IPv6 环境下会解析到 ::1 与监听地址产生歧义。
# 用户名/库名从 runtime-config.json 读取，不再硬编码 ont。
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$psqlExe = Join-Path $pgBin "psql.exe"
$createdbExe = Join-Path $pgBin "createdb.exe"
$dbQuery = "SELECT 1 FROM pg_database WHERE datname = '$pgDb'"
$dbExists = & $psqlExe -h 127.0.0.1 -p $P.postgres -U $pgUser -tAc $dbQuery 2>$null | Out-String
$ErrorActionPreference = $prevEap
if ("$dbExists" -notmatch "1") {
    Write-Host "  首次启动，创建 $pgDb 库..."
    & $createdbExe -h 127.0.0.1 -p $P.postgres -U $pgUser $pgDb
    if ($LASTEXITCODE -ne 0) {
        # 2026-11-20 幂等修复：重装/重启后库已存在但首次检测误判（psql 输出竞态）时，
        # createdb 报 "already exists" 不算失败——二次确认存在即继续
        $chk = & $psqlExe -h 127.0.0.1 -p $P.postgres -U $pgUser -tAc $dbQuery 2>$null | Out-String
        if ("$chk" -match "1") {
            Write-Host "  $pgDb 库已存在（首次检测误判），继续"
        } else {
            Write-Host "createdb $pgDb 失败" -ForegroundColor Red
            Show-LogTail $pgErrLog
            exit 1
        }
    }
    Write-Host "  $pgDb 库已创建"
}

# 3) 后端（端口经 uvicorn 命令行注入，不改源码）
Write-Host "[3/5] 启动后端 FastAPI :$($P.backend) ..."
$env:JENA_BASE_URL = $cfg.jena.baseUrl
$env:JENA_DATASET = $cfg.jena.dataset
$env:NEO4J_URI = "bolt://localhost:$($P.neo4jBolt)"
$env:NEO4J_USER = $cfg.neo4j.user
$env:NEO4J_PASSWORD = $cfg.neo4j.password
$env:POSTGRES_DSN = "postgresql://$($cfg.postgres.user):ontsecret@localhost:$($P.postgres)/$($cfg.postgres.dbname)"
$env:PYTHONUTF8 = "1"
$env:PYTHONIOENCODING = "utf-8"
# CORS 白名单：从 runtime-config.json 的 backend.corsOrigins 读取（数组，逗号连接）；
# 未配置时回退为本机前端地址（端口取重分配后的实际值）。局域网 IP 变化时只需改
# runtime-config.json 追加 origin 后重启后端，无需改本脚本
# （2026-11-20 hotfix：hotfix/修复方案-后端启动与CORS白名单.md——该变量只在一次性会话
# 设置时会随终端/重启失效，必须写进启动脚本才能持久）。
$corsOrigins = "http://localhost:$($P.frontend)"
if ($cfg.backend -and $cfg.backend.corsOrigins) { $corsOrigins = ($cfg.backend.corsOrigins -join ",") }
$env:ONTOLOGY_CORS_ORIGINS = $corsOrigins
Write-Host "  ONTOLOGY_CORS_ORIGINS = $corsOrigins"
# P0-2（2026-11-26）：生产标记——后端 import 期硬校验（生产态禁止 ONTOLOGY_AUTH_ENABLED=false，
# CORS 白名单为空时大声告警）。本地开发不经过本脚本，不受影响。
$env:ONTOLOGY_ENV = "production"
Write-Host "  ONTOLOGY_ENV = production（生产硬校验已启用）"
Start-Process $venvPython -ArgumentList "-m","uvicorn","main:app","--host","0.0.0.0","--port",$P.backend -WorkingDirectory (Join-Path $InstallDir "backend") -WindowStyle Hidden
Write-Host "  等待 /health ..."
$ok = $false
for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Seconds 1
    try {
        $r = Invoke-WebRequest -Uri "http://localhost:$($P.backend)/health" -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
        if ($r.StatusCode -eq 200) { $ok = $true; break }
    } catch {}
}
if (-not $ok) { Write-Host "后端启动超时，详见 $logsDir" -ForegroundColor Red; exit 1 }
Write-Host "  后端就绪：http://localhost:$($P.backend)（API 文档 /docs）"

# 4) 前端静态服务
Write-Host "[4/5] 启动前端 :$($P.frontend) ..."
Start-Process $venvPython -ArgumentList "-m","http.server",$P.frontend -WorkingDirectory (Join-Path $InstallDir "frontend") -WindowStyle Hidden
if (-not (Wait-Port $P.frontend 30)) { Write-Host "前端启动超时" -ForegroundColor Red; exit 1 }
Write-Host "  前端就绪：http://localhost:$($P.frontend)"

# 5) 完成
Write-Host "[5/5] 全部服务已启动" -ForegroundColor Green
Write-Host ""
Write-Host "  平台入口 : http://localhost:$($P.frontend)"
Write-Host "  后端 API : http://localhost:$($P.backend)   Swagger: http://localhost:$($P.backend)/docs"
Write-Host "  Fuseki   : http://localhost:$($P.fuseki)/fuseki"
Write-Host "  Neo4j    : http://localhost:$($P.neo4jHttp)"
Write-Host ""
Write-Host "停止服务：运行安装目录下的 stop-platform.bat"
exit 0
