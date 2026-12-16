# Hotfix：Postgres 假就绪导致平台启动中断

- **日期**：2026-11-24
- **影响版本**：企业业务本体平台绿色部署版（2026-11-24 安装）
- **修改文件**：`scripts/start-services.ps1`
- **备份**：`scripts/start-services.ps1.bak-20261124-1728`
- **关联**：UAC 修复（方案 A）后首次暴露；`hotfix/fix-cors-whitelist.ps1`（HF-15）
- **状态**：**已修复（HF-16，2026-11-24）** —— 修复已落到**安装包源头**，见下方「六、修复落地」。

---

## 一、Issue（现象）

UAC 修复重启后，双击 `start-platform.bat` 启动，控制台报：

```
Postgres 就绪
首次启动，创建 ont 库...
createdb: 错误: 连接到"localhost" (::1)上的服务器，端口5432失败：FATAL:  the database system is starting up
psql.exe : psql: 错误: 连接到"localhost" (::1)上的服务器，端口5432失败：FATAL:  the database system is starting up
...
+  $chk = & psql.exe -p 5432 -U ont -tAc ...
... Probing preflight with Origin: http://10.124.69.160:8123
[!!] Preflight HTTP  (400 = Disallowed CORS origin, i.e. service not restarted yet)
```

**实测状态**：Fuseki(3030)、Neo4j(7474/7687)、Postgres(5432) 端口均在监听；后端(8000)、前端(8123) 未监听，平台无法访问。

**误导点**：最后一条 CORS preflight 报错是**连带症状**，不是 CORS 本身的问题——后端进程根本没被启动，自然返回不了正确的 CORS 响应。

---

## 二、根因

三层因果链：

1. **直接触发**：Postgres 进程被强杀后，数据目录进入 **crash recovery** 状态。此期间进程**已经监听 5432 端口，但拒绝一切查询**，报 `FATAL: the database system is starting up`。

2. **脚本缺陷**：`start-services.ps1` 用 `Wait-Port` 判断"端口通 = 就绪"。端口在 recovery 期间就是通的，于是脚本在数据库尚不可查询时判定"Postgres 就绪"，立即执行 `createdb` 和二次确认 `psql`，两者都撞上 starting up → 二次确认为空 → `exit 1` 提前退出。

3. **连锁后果**：脚本在 `[2/5]` 阶段退出，后端 `[3/5]`、前端 `[4/5]` 从未执行。因此 CORS 探测连不上后端，报出看似无关的 400/Disallowed origin。

> 这与本项目里 Fuseki（2026-10-29/30）、Neo4j（2026-10-29）的两次历史事故同源：**端口就绪 ≠ 服务可用**。前两次已把那两个服务改成真实探活，Postgres 是遗漏项。

另有一个放大因素：`psql` 不带 `-h` 时默认连 `localhost`，在 IPv6 环境下解析到 `::1`，与监听地址存在歧义。

---

## 三、修复方案

修改 `scripts/start-services.ps1`（仅部署脚本，未触碰业务代码）：

| # | 修改项 | 说明 |
|---|---|---|
| 1 | 新增 `Wait-PostgresReady` 函数（置于 `Wait-Fuseki` 之后） | 循环执行 `psql -h 127.0.0.1 -p <port> -U <user> -tAc "SELECT 1"`，**输出为 `1` 才判就绪**；每 5s 打印进度（含上次错误），超时打印最后错误 + 日志尾部并 `return $false`。内部临时置 `$ErrorActionPreference = Continue`，防止启动期 stderr 触发 NativeCommandError。 |
| 2 | 替换三处 `Wait-Port` 判定 | elevated 分支、else 分支、公共判定原各有一处 `Wait-Port $P.postgres 60`（重复且口径错误），统一替换为一次 `Wait-PostgresReady ... 90` 真实探活。 |
| 3 | ont 库检测/创建改为显式 `-h 127.0.0.1` | 规避 `localhost → ::1` 解析歧义；用户名/库名改从 `runtime-config.json` 的 `postgres.user` / `postgres.dbname` 读取（原为硬编码 `ont`）。 |
| 4 | 二次确认失败时打印日志尾部 | createdb 二次确认不通过时，`Show-LogTail $pgErrLog` 输出 Postgres 错误日志尾部，便于定位，不再只给一句 "createdb ont 失败"。 |

**修复后行为**：即使 Postgres 处于 crash recovery，脚本也会持续探活直到 `SELECT 1` 返回 1（最多 90s），期间有进度输出；就绪后才建库、再启动后端/前端。CORS 连带报错随之消失。

---

## 四、验证

1. 语法检查：PowerShell Parser 解析 `start-services.ps1` → `PARSE OK`
2. 探活口径单测：独立提取 `Wait-PostgresReady` 函数，对现存 5432 实例调用 → `RESULT=True`（输出 `1`）
3. 端到端：运行 `start-platform.bat`（非提升态双击），确认依次出现：
   - `Postgres 就绪（SELECT 1 探活通过）`
   - `[3/5] 后端就绪` → `[4/5] 前端就绪` → `[5/5] 全部服务已启动`
   - `http://localhost:8123` 可访问

---

## 五、回滚

如需回滚，用备份覆盖后重启服务：

```
copy /Y scripts\start-services.ps1.bak-20261124-1728 scripts\start-services.ps1
```

（回滚后 Postgres 假就绪问题会复现，不建议。）

---

## 六、修复落地（HF-16，2026-11-24 17:46）

第三节 4 项已**全部实现**，落在安装包源头两份脚本（内容完全一致）：

| 文件 | 变更 |
|---|---|
| `installer/scripts/start-services.ps1` | 主副本 |
| `installer/payload/scripts/start-services.ps1` | 打包载荷副本，已同步 |

具体改动：
1. 新增 `Wait-PostgresReady`（L176 起）：`psql -h 127.0.0.1 -p <port> -U <user> -tAc "SELECT 1"` 返回 `1` 才判就绪；每 5s 打印进度含上次错误；90s 超时打印最后错误 + `Show-LogTail $pgErrLog` 并 `return $false`；函数内临时 `$ErrorActionPreference = "Continue"` + `finally` 还原，避免 psql 启动期 stderr 触发 `NativeCommandError`。
2. 三处 `Wait-Port $P.postgres 60` 全部删除，改为两个启动分支只负责拉起进程、公共位置一次 `Wait-PostgresReady $pgBin $P.postgres $pgUser $pgErrLog 90`；失败时清理计划任务并 `exit 1`。
3. 新增 `$pgUser`/`$pgDb`（从 `runtime-config.json` 的 `postgres.user`/`postgres.dbname` 读，兜底 `ont`）；`psql`/`createdb` 全部显式 `-h 127.0.0.1`（规避 `localhost → ::1` 歧义）；库名/用户名不再硬编码。
4. `createdb` 二次确认失败时 `Show-LogTail $pgErrLog` 后再退出。
5. 附带补 `$createdOk = $false` 初始化（非提升态分支原未定义该变量，统一探活逻辑会引用）。

**验证结果**：
- PS 5.1 Parser 解析两份脚本：`PARSE=OK`；`Wait-PostgresReady` 函数 1 份、调用 1 处、残留 `Wait-Port $P.postgres` 0 处、无 `-p` 无 `-h` 的 psql 0 处。
- 探活函数单测（提取真实函数体注入探针）：`A_crash_recovery_not_ready=True`（返回 FATAL 时不误判）、`B_select1_ready=True`、`C_real_psql_unreachable_not_ready=True`、`C_no_exception=True`（真实 psql 连不可达端口不抛 NativeCommandError）。
- 远端补丁脚本 `apply-postgres-hotfix.ps1` 沙盒演练：替换后 `has_fix=True`、备份生成 1 份、23225 字节、`parse_ok=True`；`-CheckOnly` 不产生副作用。
- 端到端启动验证**未在本机执行**（本机无运行中的 Postgres/服务），需在远端重启时确认第四节三项。

**已部署实例需单独替换**（源码仓改动不会自动同步到装好的机器）：把 `hotfix/apply-postgres-hotfix.ps1` 与 `hotfix/start-services-fixed.ps1` 复制到远端同一目录，普通（非提升）PowerShell 执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\apply-postgres-hotfix.ps1
```

脚本自动定位安装目录 → 检测是否已修 → 备份 `start-services.ps1.bak-<时间戳>` → 替换为修复版 → 对部署文件做语法解析（失败自动回滚）。完成后重启平台（`start-platform.bat`，非提升态）。

**备份**：`hotfix/start-services.ps1.bak-20261124-174604`（改动前的源码仓版本）。
