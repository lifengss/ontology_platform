# 格物 Lattice 企业业务本体平台 — 运行时代码补丁包 (v2.0.0 → 2026-12-14)

## 这是什么
v2.0.0 发布以来的**运行时代码变更**打包（后端源码 / 前端 / 运行时服务脚本 / 运维迁移脚本），
**不含任何实例数据**（数据见「数据更新包」）。

## 包含的变更（按 SHA256 精确判定，无差异则跳过）
- **backend 源码**：鉴权中间件 / 租户隔离（HF-15 部门即隔离边界）/ 多租户权限（P1 MCP 服务账号）/
  数据字典执行链（HF-14）/ MCP `instance_upsert` 工具 / 能力执行 / 存储 / RDF 同步 /
  TTL 反向解析（`modeling_translator/turtle_parser.py`）/ 变更单审批 owner 自审豁免（TC-07-08）等
- **frontend**：`app.js`、`index.html`
- **运行时服务脚本**：`install-deps.ps1`、`start-services.ps1`（来自 installer/scripts，装到 `<安装目录>\scripts`）
- **运维迁移脚本**：`backend/scripts/migrate_jena_graphs.py`、`visibility_migration_checklist.py`

## 安装步骤
1. 解压本补丁包到任意目录。
2. 以管理员身份运行 PowerShell：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
   ```
   - 自动检测安装位置：注册表 `HKLM\...\Uninstall\Enterprise Ontology Platform` 的 `InstallLocation`，
     缺省 `%LOCALAPPDATA%\Programs\OntologyPlatform`。
   - 逐文件对比 SHA256，**仅覆盖有差异的代码**；改动前自动备份到安装目录同级
     `OntologyPlatform-patch-backup-<时间戳>\`。
3. 按提示重启后端（或稍后手动运行 `<安装目录>\scripts\start-services.ps1`）使新代码生效。

## 可选参数
- `-InstallDir "C:\path"` 显式指定安装目录
- `-Yes` 静默（不再交互确认）
- `-NoRestart` 更新代码但不自动重启

## 回滚
改动前的原文件已备份到 `OntologyPlatform-patch-backup-<时间戳>\`，
用备份文件按相同相对路径覆盖回安装目录即可。

## 注意
- 本包**不改动** `backend\data`（实例 / 账号 / 配置），端口与安装目录保持不变。
- 若目标机尚未建过 F 链对象（`bom_item`/`spare_cost_group`/`spare_cost_scenario`）或成本基线实例，
  请再装「数据更新包」补数据。
