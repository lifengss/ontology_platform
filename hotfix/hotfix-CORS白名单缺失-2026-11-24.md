# HF-15 · 局域网访问登录报 `Failed to fetch`：CORS 白名单未放行新 IP　【P1｜部署配置】

- **登记日期**：2026-11-24
- **适用环境**：`http://10.124.69.160:8123/`，新机器上的全新平台部署（独立实例）
- **现象**：登录时前端提示 `Failed to fetch`，但 8123 页面能打开、8000 `/health` 返回 200、密码正确
- **修复性质**：**只改部署配置/启动脚本，不改业务代码**（`backend/main.py` 等源码零改动）
- **配套一键脚本**：`hotfix/fix-cors-whitelist.ps1`（与本文档同目录，可直接复制到远程桌面执行）

---

## 〇、最快路径：一键脚本（推荐）

把 `hotfix/fix-cors-whitelist.ps1` 复制到新机器上，用**普通（非管理员）PowerShell** 执行即可 —— 详见下方「关于权限」：

> **关于权限（重要，别被"管理员"三个字带偏）**
> 「提升的 PowerShell」= 右键「以管理员身份运行」、通过 UAC 拿到高完整性令牌。但本平台**不需要**它，用了反而更麻烦：
> - 修复脚本只改 `%LOCALAPPDATA%\Programs\OntologyPlatform\scripts\` 下两个文件，这是**当前用户自己的目录**，普通权限可读写。
> - `-Restart` 会调用 `start-services.ps1`，该脚本在**提升态**下必须把 Postgres 经 `schtasks /RL LIMITED` 降权启动（EDB 版 postgres 拒绝在高完整性令牌下运行），而 11-23 远程机实测 `schtasks` 可能被安全策略禁用、还要回退 `explorer.exe` 派生。**非提升态**下直接 `Start-Process postgres.exe`，路径最短、最稳（脚本 L222-275 的分支就是这么设计的）。
> - 安装期已对 `C:\ProgramData\OntologyPlatform` 做过 `icacls` 授权，非提升态可写。
>
> **只有一种情况需要管理员**：安装目录在 `C:\Program Files\...` 或 `C:\` 根下等受保护路径，普通权限写不进 `runtime-config.json`。自检时若报 `Access to the path ... is denied`，再改用管理员。
>
> 检查当前是否已提升（可选）：
> ```powershell
> ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
> ```
> 返回 `False` = 普通权限，正是本方案推荐的状态。

```powershell
# 先只自检，不改任何东西（推荐第一步）
powershell -NoProfile -ExecutionPolicy Bypass -File .\fix-cors-whitelist.ps1 -CheckOnly

# 正式修复（自动改配置 + 补启动脚本，但不重启）
powershell -NoProfile -ExecutionPolicy Bypass -File .\fix-cors-whitelist.ps1

# 改完直接重启全部服务并验证（会中断平台 1~3 分钟，避开使用时段）
powershell -NoProfile -ExecutionPolicy Bypass -File .\fix-cors-whitelist.ps1 -Restart

# 安装目录探测不到时手动指定；或额外追加一个自定义来源
powershell -NoProfile -ExecutionPolicy Bypass -File .\fix-cors-whitelist.ps1 -InstallDir "C:\Path\To\OntologyPlatform"
powershell -NoProfile -ExecutionPolicy Bypass -File .\fix-cors-whitelist.ps1 -ExtraOrigin "http://my-host:8123"
```

脚本做的事（对应下文方案 A + B 的合并，**幂等**，可重复运行）：

| 步骤 | 动作 |
|---|---|
| 1 | 自动定位安装目录（`$env:LOCALAPPDATA\Programs\OntologyPlatform` 等常见路径，探测不到才要求手输） |
| 2 | 收集本机全部 IPv4，自动生成 `localhost / 127.0.0.1 / 各网卡IP : 前端端口` 的来源列表 |
| 3 | 备份 `runtime-config.json` 与 `start-services.ps1`（带时间戳后缀 `.bak-*`） |
| 4 | 写入 `backend.corsOrigins`，**UTF-8 无 BOM**（PS 5.1 默认写 BOM 会让 Python 读配置报错，已规避） |
| 5 | 若启动脚本缺 CORS 注入段，精确插到 `Start-Process ... uvicorn` 行之前 |
| 6 | 可选重启；最后用真实 Origin 发预检并打印 `ACAO` 结果 |

> **已在本地沙盒完整演练**：语法解析（PS 5.1，856 tokens 零错误）、JSON 无 BOM 且 `corsOrigins` 为数组、注入段位置正确、原配置字段无丢失、二次运行不重复插入也不累加 origins。**沙盒用的是本机安装版的两个真实配置文件，演练未触碰真实安装目录。**
>
> 脚本刻意全用 ASCII 字符串（PS 5.1 会把无 BOM 的 UTF-8 `.ps1` 当 ANSI 读，中文会乱码）。

下面第二~九节是**手工分步版**，用于理解原理、核对脚本行为，或脚本不适用时兜底。

---

## 一、根因（已实测复现，见下方证据）

后端 `backend/main.py` 的 CORS 中间件：

```python
_extra_origins = [o.strip() for o in os.getenv("ONTOLOGY_CORS_ORIGINS", "").split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_extra_origins,                                  # ← 外部来源靠这个环境变量
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",  # ← 只放行回环
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
```

浏览器从 `http://10.124.69.160:8123` 打开页面 → 前端把 API 基址推导为 `http://10.124.69.160:8000` → 这是**跨端口跨源**请求 → 浏览器发 CORS 预检 `OPTIONS` → 后端发现 `Origin: http://10.124.69.160:8123` 既不匹配回环正则、也不在 `ONTOLOGY_CORS_ORIGINS` 里 → 返回 **`400 Disallowed CORS origin` 且不带 `Access-Control-Allow-Origin` 头** → 浏览器直接拒绝，前端 `fetch()` 抛 `TypeError: Failed to fetch`。

**请求根本没到登录逻辑**，所以不是网络不通、不是密码错、不是后端挂了。

实测证据（在可访问该机器的终端执行）：

| 检查 | 结果 |
|---|---|
| `GET http://10.124.69.160:8000/health` | `200 {"status":"ok","version":"2.0.0", ...}` |
| 登录 POST **不带** Origin | `200 success=True`（密码 `123456Aa?` 正确） |
| 预检 `OPTIONS` 带 `Origin: http://10.124.69.160:8123` | **`400 Disallowed CORS origin`，无 ACAO 头** |
| 同上但 `Origin: http://localhost:8123` | `200` + `access-control-allow-origin: http://localhost:8123` |
| 放行清单 | `localhost`/`127.0.0.1` → 200；`10.49.32.253`、`10.128.97.164`、`10.124.69.160` → 全部 400 |
| 浏览器复现 | 提交登录后 `loginError="Failed to fetch"`；页面内 `fetch()` → `TypeError: Failed to fetch` |
| 页面 `API_BASE` 实测 | `http://10.124.69.160:8000`（**正确**，非旧版恒指 localhost 的 bug） |

### 为什么会发生在"全新部署"上

安装包 `installer/scripts/install-deps.ps1` 生成的 `runtime-config.json` 默认只写本机来源：

```json
"backend": { "corsOrigins": ["http://localhost:8123", "http://127.0.0.1:8123"] }
```

源码注释已明确写明：「部署机需要局域网访问时，在此文件数组里追加 `http://<LAN-IP>:<frontend>` 后重启后端」。**新机器部署时没有追加当前 IP，因此只有在该服务器本机用 `localhost` 打开才正常，任何局域网 IP 访问都会被拦。**

> 另注：本机（开发机）曾出现过 `C:/Users/lif_lc/.../scripts/runtime-config.json` 缺 `backend` 段、`start-services.ps1` 缺 CORS 注入段的情况（11-20 的修复只落在源码仓 installer payload，未同步到实际安装目录）。所以**第 0 步自检必须做**，不能假定启动脚本会读配置。

---

## 二、修复前自检（务必先做，决定走哪条路径）

在远程桌面打开 **PowerShell**，粘贴：

```powershell
# 0) 自动定位安装目录（若探测不到，手动改成实际路径）
$candidates = @(
  (Join-Path $env:LOCALAPPDATA 'Programs\OntologyPlatform'),
  'C:\Program Files\OntologyPlatform',
  'C:\OntologyPlatform'
)
$InstallDir = $candidates | Where-Object { Test-Path (Join-Path $_ 'scripts\runtime-config.json') } | Select-Object -First 1
if (-not $InstallDir) { $InstallDir = Read-Host '请输入安装目录完整路径' }
$cfgPath = Join-Path $InstallDir 'scripts\runtime-config.json'
$svcPath = Join-Path $InstallDir 'scripts\start-services.ps1'
Write-Host "InstallDir = $InstallDir"

# 1) 看当前配置里有没有 backend.corsOrigins，以及前端端口
$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
Write-Host "frontend port = $($cfg.ports.frontend)"
Write-Host "corsOrigins   = $($cfg.backend.corsOrigins -join ', ')"
if (-not $cfg.backend.corsOrigins) { Write-Host '>>> 缺 backend.corsOrigins，需要补' -ForegroundColor Yellow }

# 2) 看启动脚本是否会注入 ONTOLOGY_CORS_ORIGINS（关键！）
$svcText = Get-Content $svcPath -Raw
if ($svcText -match 'ONTOLOGY_CORS_ORIGINS') {
  Write-Host '>>> start-services.ps1 已含 CORS 注入段 → 走【方案 A】' -ForegroundColor Green
} else {
  Write-Host '>>> start-services.ps1 缺 CORS 注入段 → 走【方案 B】' -ForegroundColor Yellow
}

# 3) 确认当前局域网 IP（可能会有多个网卡）
Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
  Select-Object IPAddress, InterfaceAlias | Format-Table -AutoSize
```

> 若 `Get-NetIPAddress` 不可用，用 `ipconfig` 看 IPv4 地址即可。

---

## 三、方案 A（推荐，最小改动、持久、不改代码）

**适用**：自检第 2 步显示启动脚本已含 `ONTOLOGY_CORS_ORIGINS` 注入段。

### A-1 备份

```powershell
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
Copy-Item $cfgPath "$cfgPath.bak-$stamp"
Copy-Item $svcPath "$svcPath.bak-$stamp"
Write-Host "已备份：*.bak-$stamp"
```

### A-2 追加当前 IP 到白名单

**最省事的做法**：用记事本打开 `scripts\runtime-config.json`，在顶层 `ports` 段落之后加/改一行（端口以自检显示的 `frontend` 为准，若不是 8123 请替换）：

```json
"backend": { "corsOrigins": [
  "http://localhost:8123",
  "http://127.0.0.1:8123",
  "http://10.124.69.160:8123"
] },
```

**或者用 PowerShell 自动写入（会把本机所有 IPv4 都加进去，IP 再多网卡也一次覆盖）**：

```powershell
$fe = [string]$cfg.ports.frontend
$ips = Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
  Select-Object -ExpandProperty IPAddress -Unique
$origins = @("http://localhost:$fe", "http://127.0.0.1:$fe") +
           @($ips | ForEach-Object { "http://${_}:$fe" })
$origins = @($origins | Select-Object -Unique)

if ($cfg.PSObject.Properties.Name -contains 'backend') {
  $cfg.backend | Add-Member -NotePropertyName corsOrigins -NotePropertyValue $origins -Force
} else {
  $cfg | Add-Member -NotePropertyName backend -NotePropertyValue ([pscustomobject]@{ corsOrigins = $origins })
}
$cfg | ConvertTo-Json -Depth 8 | Set-Content $cfgPath -Encoding UTF8
Write-Host "已写入 corsOrigins:"; $origins | ForEach-Object { Write-Host "  $_" }
```

> ⚠️ 写完后**打开 JSON 确认 `corsOrigins` 仍是数组**（PowerShell 5.1 的 `ConvertTo-Json` 在单元素时会退化成标量）。若变成字符串，手工改回 `["..."]` 形式。

### A-3 重启服务（让环境变量生效）

```powershell
# start-services.ps1 可重复执行：会先按端口清理旧实例再拉起全部服务
& powershell -NoProfile -ExecutionPolicy Bypass -File $svcPath -InstallDir $InstallDir
```

> 该脚本会重启 **Postgres / Fuseki / Neo4j / 后端 / 前端** 全部服务，约需 1–3 分钟，请避开有人在用平台的时段。
> 也可直接双击桌面上的「启动服务」快捷方式（前提是该快捷方式指向 `start-services.ps1`）。

### A-4 验证

```powershell
# 预检必须返回 200 + Access-Control-Allow-Origin
curl.exe -i -X OPTIONS "http://10.124.69.160:8000/api/auth/login?mode=bearer" `
  -H "Origin: http://10.124.69.160:8123" `
  -H "Access-Control-Request-Method: POST"
```

期望看到 `HTTP/1.1 200 OK` 与 `access-control-allow-origin: http://10.124.69.160:8123`。然后浏览器打开 `http://10.124.69.160:8123/` 登录，应正常进入。

---

## 四、方案 B（启动脚本缺 CORS 注入段时）

**适用**：自检第 2 步显示 `start-services.ps1` 里搜不到 `ONTOLOGY_CORS_ORIGINS`。此时光改 JSON 无效，因为没人把配置注入环境变量。

### B-1 备份（同 A-1）

### B-2 在启动脚本里补注入段

用记事本打开 `scripts\start-services.ps1`，找到**启动后端的那一行**（形如）：

```powershell
Start-Process $venvPython -ArgumentList "-m","uvicorn","main:app",...
```

在它**之前**插入：

```powershell
# CORS 白名单：从 runtime-config.json 的 backend.corsOrigins 读取并注入
$corsOrigins = "http://localhost:$($P.frontend)"
if ($cfg.backend -and $cfg.backend.corsOrigins) { $corsOrigins = ($cfg.backend.corsOrigins -join ",") }
$env:ONTOLOGY_CORS_ORIGINS = $corsOrigins
Write-Host "  ONTOLOGY_CORS_ORIGINS = $corsOrigins"
```

> 这段与源码仓 `installer/scripts/start-services.ps1` L310-313 完全一致，属于**部署启动脚本**，不是业务代码。

### B-3 按 A-2 补 `runtime-config.json` 的 `backend.corsOrigins`

### B-4 按 A-3 重启、按 A-4 验证

> 若不想改启动脚本，也可在**每次启动前**于同一个 PowerShell 会话里手工执行
> `$env:ONTOLOGY_CORS_ORIGINS = "http://10.124.69.160:8123"` 再启动后端——但重启机器/换终端即失效，**不推荐作为正式方案**。

---

## 五、方案 C（治本，需改业务代码，须走审批）

以下两项能一劳永逸消除"IP 一变就复发"，但改的是 `backend/main.py` / 前端 `app.js`，**本次不做、需审批**：

1. **后端放行同主机任意端口**：把 `allow_origin_regex` 从只匹配 `localhost|127.0.0.1` 扩展为放行「与请求 Host 同主机名的任意端口」（Starlette 静态正则做不到动态比对，需自定义中间件）。
2. **前端同源化**：让后端直接托管前端静态文件，或给 8123 静态服务加 API 反向代理，使 `API_BASE` 用相对路径 —— 同源即无 CORS 问题。

> ⚠️ 注意 `allow_credentials=True` 时**不能**用 `allow_origins=["*"]`（浏览器会拒绝带凭据的通配来源），所以「图省事写 `*`」是无效且常见的坑。

---

## 六、防复发建议（不改代码即可做到）

IP 是 DHCP 分配的，这次是 `10.49.32.253` → `10.124.69.160` 变更导致旧白名单失效。建议：

- 给该服务器配置**固定 IP**或 DNS 名称，白名单写名称而非裸 IP；
- 或把方案 A-2 的「自动收集本机所有 IPv4」逻辑放进 `start-services.ps1` 的 CORS 段，每次启动自动重建白名单 —— 这样 IP 变化后只需重启服务即自动生效；
- 或在 `runtime-config.json` 里把常用网段地址都预先列出（仅内网隔离环境可用）。

---

## 七、两个容易踩的坑

1. **这个实例是全新的空平台**：实测只有 1 个项目「默认项目 `0a9433feb9b34d08`」。此前在本机 / `10.49.32.253` 导入的 15 条数据字典、维保核算本体**都不在这台机器上**。修好 CORS 后若需要那套数据，得另外做数据迁移/导入，别误以为登录进去数据就在。
2. **别覆盖前端 `app.js`**：实测 8123 当前返回的是**新版** `app.js`（`API_BASE` 按主机名推导，正确）。而安装目录里可能还留着**旧版**（恒指 `http://localhost:8000`）。若把旧版覆盖上去，会立刻变回另一种 `Failed to fetch`（浏览器去连访问者自己电脑的 8000）。当前前端是对的，**不要动它**。

---

## 八、回滚

```powershell
Copy-Item "$cfgPath.bak-$stamp" $cfgPath -Force
Copy-Item "$svcPath.bak-$stamp" $svcPath -Force
& powershell -NoProfile -ExecutionPolicy Bypass -File $svcPath -InstallDir $InstallDir
```

---

## 九、验收清单

- [ ] `curl -i -X OPTIONS ... -H "Origin: http://10.124.69.160:8123"` → `200` 且带 `access-control-allow-origin`
- [ ] 浏览器打开 `http://10.124.69.160:8123/` → 登录成功、右上角显示 `admin`
- [ ] 首页项目列表能正常加载（证明后续 GET 也带凭据跨域正常）
- [ ] 从**另一台电脑**用 `http://10.124.69.160:8123/` 也能登录（确认不是本机回环侥幸）
- [ ] 记录本次写入的 `corsOrigins` 与服务器当前 IP，写入部署台账
