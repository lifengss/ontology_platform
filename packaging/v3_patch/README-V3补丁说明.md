# 代码补丁包：V3.0 功能批次（§119-§122 + V3.0 四批 35FP）

- **类型**：运行时代码增量补丁（backend + frontend，**不含** `backend/data` 实例数据）
- **基线**：commit `39fc607`（§106 Grant，2026-12-18，上一次已交付代码补丁）
- **覆盖**：`39fc607..HEAD`（`317618a`）之间全部运行时代码改动
- **生效方式**：**重启后端 + 浏览器硬刷新**（`scripts\stop-services.ps1` → `start-services.ps1`，或 `start-platform.bat`）
- **幂等**：`install.ps1` 按 SHA256 逐文件对比，只替换有差异的文件，原件先备份到 `<安装目录>\..\OntologyPlatform-patch-backup-<时间戳>\`

---

## 一、本补丁覆盖的功能

### §119 站内信 / 通知交互改造
- 铃铛移到顶栏用户名旁（SVG 图标，title "通知/站内信"），弹层展示最近 10 条（未读加粗、已读淡显）
- 「更多」→ 列表页表格化：日期/标题/发件人/类型/内容（单行省略），每页 30 条、只看未读、分页
- 后端 `publish_event` / `list_inbox` 增加 `sender` 发件人字段

### §120 用户邮箱强制
- 创建用户表单邮箱**必填**（格式校验）；用户表格邮箱列（空 → 琥珀色"待补充"，可编辑保存）
- 「N 位用户未登记邮箱」提醒横幅
- `UserCreate` / `UserPatch` 邮箱 `pattern=EMAIL_PATTERN`
- Excel 批量导入**要求邮箱列**（缺列 400；空/格式错 → 该行 failed）

### §121 用量看板 UI（admin 专属）
- 侧栏 `usage` 页签（admin 可见，`permission_matrix` admin 列表 += `usage`）
- 看板：消耗卡片 / Top 消费方 / 健康趋势 + SLA 报告卡片 + CSV/JSONL 导出
- 用裸 `fetch`（非 `api()`，避免强制注入当前 project_id）保证"全平台"视角

### §122 用量看板「按用户」筛选
- `aggregate_usage` / `sla_report` 增加 `username` 参数（过滤 `actor_user`）
- `dashboard` / `sla-report` 接受 `username`；前端 `#usageUser` 下拉（选项来自 `/api/auth/users`）
- SLA 卡片随筛选变化自动刷新，meta 展示当前 scope

### V3.0 四批 35FP（`7e4c2a6`）
- **A 批**：FP-A08 MCP 审计查询/导出（`router_audit_mcp`，`/api/audit/mcp*`）等
- **B 批**：FP-B01 站内信端点（`router_notifications`，`/api/notifications`）+ 系统邮箱 UI 配置
- **C 批**：`router_v3c` 聚合路由（D03/D04/F03，`/api/v3`）
- **D 批**：`router_v3d` 聚合路由（G01 辅助/G03/G02/X02，`/api/v3`）
- 邮件通知、LLM 用户级隔离、密码策略、MCP token 管理、限流、影响分析、变更单自审豁免等

### 资源下载中心 skill 升级（`317618a`）
- `backend/resources/manifest.json`：skill 版本 1.0.0 → **2.0.0**
- `backend/resources/ontology-platform-user.zip`：skill 包更新（17KB → 35KB，MCP 16 工具 + ETL 全流程）

### Postgres VC++ 运行库加固（EDB 0xC0000135/0xC0000142 根除）

针对现场实锤的"EDB postgres 在缺 VC++ 运行库的机器上起不来（`0xC0000135` DLL_NOT_FOUND / `0xC0000142` DLL_INIT_FAILED）"，本补丁对**已安装机器**补三层防护（`scripts\install-deps.ps1` / `scripts\start-services.ps1`）：

- **启动期自检+自愈**：每次 `start-services.ps1` 启动 postgres 前校验 `deps\pgsql\bin` 下 `vcruntime140.dll` / `vcruntime140_1.dll` / `msvcp140.dll`（存在且非 0 字节），缺失自动从捆绑 JDK bin 补齐；无补充源则**明确报错退出**（不再静默失败到晦涩的 0xC0000142）
- **探活失败专项诊断**：postgres 探活失败时自动扫错误日志，命中 0xC0000135/0xC0000142 即提示检查运行库 DLL（含"可能被杀毒软件隔离"指引）
- **重跑安装硬门禁**：`install-deps.ps1` 补齐块升级为多候选源（当前 JDK → deps\jdk-21*）+ 拷贝后 `postgres -V` 真实探活，缺失/损坏即 Fail 并指明根因

> 新安装（全新安装包）由 `installer/build.ps1` 构建期硬门禁预置这 3 个 DLL 进 payload，开箱自足；本补丁解决的是**已装旧包的机器**（payload 未预置）的存量问题。对 Postgres 目录局部修复，不动系统。

---

## 二、改动文件（37 个）

| 模块 | 文件 |
|------|------|
| **backend/api**（12） | `auth_middleware` `router_audit_mcp`(新) `router_auth` `router_changesets` `router_ingest` `router_notifications`(新) `router_ontologies` `router_projects` `router_system` `router_usage`(新) `router_v3c`(新) `router_v3d`(新) |
| **backend 顶层**（5） | `config.py` `main.py`（挂载 5 个新 router） `mcp_stdio_bridge` `mcp_user_token` |
| **backend/auth**（1） | `__init__.py` |
| **backend/core**（5） | `edit_policy`(新) `impact`(新) `ratelimit`(新) `trace` `usage`(新) |
| **backend/mcp_server**（1） | `__init__.py`（MCP 16 工具契约） |
| **backend/notification**（4，全新模块） | `__init__` `alerts` `announce` `email_sender` |
| **backend/resources**（2） | `manifest.json` `ontology-platform-user.zip`（skill 资源） |
| **backend/schemas**（4） | `auth` `changesets` `ontology` `project` |
| **frontend**（2） | `app.js` `index.html` |
| **scripts**（2） | `install-deps.ps1`（运行库补齐多源+探活硬门禁） `start-services.ps1`（启动期 DLL 自检自愈+失败诊断）——源为 `installer\scripts\*`，安装到 `<安装目录>\scripts\` |

> 已排除：`backend/tests`（14 个测试文件）、`frontend/tutorial`（教程资产）——非安装产物。

---

## 三、安装

**方式 A（推荐）**：manifest 驱动自动安装

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
# 常用参数：
#   -InstallDir "C:\path"   显式安装目录
#   -Yes                   非交互
#   -Yes -NoRestart         静默、不自动重启
```

自动流程：检测安装位置（注册表 → `%LOCALAPPDATA%\Programs\OntologyPlatform`，按 `scripts\runtime-config.json` 判定）→ 逐文件 SHA256 对比 → 原件备份 → 只更新差异/缺失文件 → 提示重启。

**方式 B（手动）**：把 `files\` 下的 35 个文件按路径覆盖到安装目录，然后 `stop-services.ps1` → `start-services.ps1` + 浏览器 Ctrl+F5。

---

## 四、依赖 / 分层

- 本补丁是**叠加式**增量补丁，基于 §101 主代码补丁（`OntologyPlatform-CodePatch-2.0.0-20261215`）+ §102 LLM 补丁 + §106 Grant 补丁之上的功能增量。
- `install.ps1` 幂等：对已装上述补丁的机器只会 update 差异文件，不会回退；对直接处于最新基线（`317618a`）的新装机器则是全部 skip。
- 不含平台运行依赖（Python/Jena/Postgres/Neo4j/JDK），无需重跑 `install-deps.ps1`。
- **不改动** `backend\data`（实例/账号/配置）；如需更新成本核算实例数据，请另用数据更新包（`OntologyPlatform-DataUpdate-*.zip`）。

## 五、验证

1. 全量回归 `python -m pytest -q`（backend）= **488 passed, 4 skipped**（§119-§122 批次，无新增失败）。
2. 包内 `install.ps1` 与共享版逐字节一致（逻辑已在 §101/§102/§106 端到端验证）。
3. 安装后：admin 登录 → 顶栏铃铛（站内信）/ 用户与授权页（邮箱列+横幅）/ 侧栏"用量"页签（admin）均可用。

## 六、文件清单

| 路径 | 用途 |
|------|------|
| `files/backend/**`（33） | 后端运行时代码（权威覆盖版） |
| `files/frontend/{app.js,index.html}` | 前端（权威覆盖版） |
| `files/scripts/{install-deps,start-services}.ps1` | 运行时服务脚本（VC++ 运行库加固） |
| `manifest.json` | 各文件 SHA256 / 大小清单 |
| `install.ps1` | manifest 驱动安装器 |
| `README-V3补丁说明.md` | 本说明 |
