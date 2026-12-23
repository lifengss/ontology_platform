# 代码补丁包 V3.0.1：实例列表表格化 + MCP 接入 token 掩码修复

- **类型**：前端代码增量补丁（**纯 frontend**，2 个文件，不改后端）
- **基线**：commit `317618a`（V3.0 代码补丁，2026-12-21，上一次已交付代码补丁）
- **覆盖**：`16d555b`（实例列表表格化 + MCP token 掩码修复）
- **生效方式**：**浏览器硬刷新（Ctrl+F5）**（前端静态改动，无需重启后端）
- **幂等**：`install.ps1` 按 SHA256 逐文件比对，只替换有差异文件，原件备份到 `<安装目录>\..\OntologyPlatform-patch-backup-<时间戳>\`

---

## 一、本补丁覆盖的功能

### 实例列表表格化
- 实例列表（对象视图 / 全部实例 tab）由**卡片流 → 表格**：
  - 列 = 本体 schema 属性（跨对象并集截断 8 列）+ 血缘（渠道/批次/源连接）+ 开放（受限/私有/开放范围）+ 入库时间
  - 固定窗口约 10 行滚动、表头吸顶；行点击进详情、选中行高亮
  - 行数据按下标取值（不再整包 JSON 塞 HTML 属性）；新增 `_qa` 引号安全转义
  - `saveContentOpen` 后同步刷新列表开放列
- 缓存版本 bump `20261222a`（前端 `?v=` 失效缓存）

### MCP 接入 token 掩码修复
- **根因**：V3.0 P0-2——完整 token 仅在生成/轮换响应返回一次，前端丢弃 POST 明文、回读 GET（脱敏值）→ 界面/复制按钮/配置片段全嵌掩码。
- **修复**：
  - `mcpGenToken` 接住明文（仅内存，不落盘）；明文态琥珀高亮+可复制，脱敏态禁复制并警示
  - 配置片段 token 优先级：用户级 `mcp_ut_`（设置页签发暂存，V3.0 主通道）> 项目 token（legacy，标注 **2027-01-25 迁移截止**）> 占位符；**掩码绝不进配置**
  - 设置页签发明文旁补复制按钮

---

## 二、改动文件（2 个）

| 路径 | 用途 |
|------|------|
| `files/frontend/app.js` | 表格化 + token 掩码（权威覆盖版） |
| `files/frontend/index.html` | 对应调整 |

> 纯前端改动，无 backend / 测试 / 教程资产。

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

自动流程：检测安装位置（注册表 → `%LOCALAPPDATA%\Programs\OntologyPlatform`，按 `scripts\runtime-config.json` 判定）→ 逐文件 SHA256 对比 → 原件备份 → 只更新差异/缺失文件。

**方式 B（手动）**：把 `files\frontend\app.js`、`files\frontend\index.html` 覆盖到安装目录对应位置，然后浏览器硬刷新（Ctrl+F5）。

> 纯前端改动，**无需重启后端**。

---

## 四、依赖 / 分层

- 本补丁在 **V3.0 代码补丁（`OntologyPlatform-CodePatch-V3.0-*`）** 之上叠加，只多出 2 个前端文件的更版。
- `install.ps1` 幂等：对已装 V3.0 补丁的机器只 update 这 2 个差异文件、不回退；对已处于此新基线的机器则全 skip。
- 不含运行依赖，无需重跑 `install-deps.ps1`；**不改动** `backend\data`。

## 五、验证

1. `node --check frontend/app.js` 通过。
2. 包内 `install.ps1` 与共享版逐字节一致（逻辑已在 §101/§102/§106/§123 端到端验证）。
3. 安装后浏览器硬刷新：实例列表显示表格视图、MCP token 接住明文可复制（脱敏态有警示）。

## 六、文件清单

| 路径 | 用途 |
|------|------|
| `files/frontend/{app.js,index.html}` | 前端（权威覆盖版） |
| `manifest.json` | 各文件 SHA256 / 大小清单 |
| `install.ps1` | manifest 驱动安装器 |
| `README-V3.1补丁说明.md` | 本说明 |
