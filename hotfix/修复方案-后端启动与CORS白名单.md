# 修复方案：后端启动方式与 CORS 白名单

**日期**：2026-11-20
**适用环境**：OntologyPlatform 本机安装（Windows，安装目录 `C:\Users\Administrator\AppData\Local\Programs\OntologyPlatform`）

---

## 一、问题现象

1. 手动用 `python -m uvicorn main:app --host 0.0.0.0 --port 8000` 启动后端时报错：
   ```
   C:\Program Files\Python312\python.exe: No module named uvicorn
   ```
2. 前端从局域网地址 `http://10.49.32.253:8123` 访问后端 API 时被 CORS 拦截。

## 二、根因分析

### 问题 1：用错了解释器
- 报错路径 `C:\Program Files\Python312\python.exe` 说明用的是**系统 Python**。
- 平台的 61 个依赖包（fastapi、uvicorn、neo4j、psycopg2 等）全部安装在**专属虚拟环境** `runtime\venv` 中，系统 Python 是空的。
- 平台自己的启动脚本（`scripts/start-services.ps1` 第 28 行）就是用 `$venvPython = runtime\venv\Scripts\python.exe` 启动后端的。

### 问题 2：CORS 白名单未持久化
- 后端 `main.py` 默认只放行本机来源；外部来源需通过环境变量 `ONTOLOGY_CORS_ORIGINS` 注入。
- 此前该变量只在一次性会话里设置（`$env:ONTOLOGY_CORS_ORIGINS = "http://10.49.32.253:8123"`），重启服务或换终端后即失效——环境变量不写入启动脚本就无法持久。

## 三、修复内容（本次已完成的变更）

### 1. CORS 白名单写入启动脚本（持久化）

**变更文件 1**：`scripts/runtime-config.json` —— 新增 `backend.corsOrigins` 配置项：

```json
"backend": {
  "corsOrigins": ["http://localhost:8123", "http://127.0.0.1:8123", "http://10.49.32.253:8123"]
}
```

**变更文件 2**：`scripts/start-services.ps1` —— 后端启动段（原 268 行后）新增：

```powershell
# CORS 白名单：从 runtime-config.json 的 backend.corsOrigins 读取（数组，逗号连接）；
# 未配置时回退为本机前端地址。前端 IP 变化时只需改 runtime-config.json，无需改本脚本。
$corsOrigins = "http://localhost:8123"
if ($cfg.backend -and $cfg.backend.corsOrigins) { $corsOrigins = ($cfg.backend.corsOrigins -join ",") }
$env:ONTOLOGY_CORS_ORIGINS = $corsOrigins
```

已验证：JSON 解析通过、PS1 语法解析通过、带 `Origin: http://10.49.32.253:8123` 的请求返回 `Access-Control-Allow-Origin: http://10.49.32.253:8123`。

### 2. 正确的后端手动启动方式（如需手动调试）

```powershell
cd C:\Users\Administrator\AppData\Local\Programs\OntologyPlatform\backend

# 关键：用平台 venv 的 python，不要用系统 python
$venvPy = "C:\Users\Administrator\AppData\Local\Programs\OntologyPlatform\runtime\venv\Scripts\python.exe"

$env:ONTOLOGY_CORS_ORIGINS = "http://10.49.32.253:8123"
$env:JENA_BASE_URL    = "http://localhost:3030"
$env:JENA_DATASET     = "ontology"
$env:NEO4J_URI        = "bolt://localhost:7687"
$env:NEO4J_USER       = "neo4j"
$env:NEO4J_PASSWORD   = "neo4jsecret"
$env:POSTGRES_DSN     = "postgresql://ont:ontsecret@localhost:5432/ont"
$env:PYTHONUTF8       = "1"
$env:PYTHONIOENCODING = "utf-8"

& $venvPy -m uvicorn main:app --host 0.0.0.0 --port 8000
```

**要点**：
- 必须在 `backend` 目录下运行（入口是 `main:app`）。
- 后端启动需要连接 Jena/Neo4j/Postgres，三个服务的连接环境变量缺一不可。
- 启动后用 `http://localhost:8000/health` 验证，三个依赖应全部 `healthy`。

## 四、验证方法

1. **服务状态**：检查 6 个端口监听（5432 / 3030 / 7474 / 7687 / 8000 / 8123）。
2. **健康检查**：`Invoke-WebRequest http://localhost:8000/health`，期望 200 且依赖全 healthy。
3. **CORS 生效**：
   ```powershell
   $r = Invoke-WebRequest http://localhost:8000/health -Headers @{Origin="http://10.49.32.253:8123"}
   $r.Headers["Access-Control-Allow-Origin"]   # 应返回 http://10.49.32.253:8123
   ```

## 五、后续维护说明

| 需求 | 操作 |
|---|---|
| 前端换了 IP/端口 | 只改 `scripts/runtime-config.json` 的 `backend.corsOrigins` 数组，重启即可 |
| 增加多个外部来源 | 在数组里追加多个 URL 即可，逗号自动拼接传给后端 |
| 正常启停 | 双击桌面「本体平台-启动 / 本体平台-停止」快捷方式（非管理员模式运行） |

> 注意：桌面快捷方式启动的流程现在也会自动带上 CORS 白名单（因为读的是同一个 runtime-config.json）。若当前有旧的后端进程在跑，需重启一次后端才会加载新配置。
