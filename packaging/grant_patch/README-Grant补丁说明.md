# 补丁包：用户「资源级授权（grant）」编辑——支持多条 + 项目/本体两级

- **日期**：2026-12-17
- **类型**：前端功能补齐（纯 frontend，不改后端逻辑）
- **生效方式**：**刷新浏览器页面即可**（前端静态文件改动，无需重启后端）

---

## 一、背景

「用户与角色授权」页此前每个用户只能配**一条**、且仅限**项目级**的资源级授权（表格里
一个"项目 ID"输入框 + 一个"级别"下拉）。而后端 `GrantIn` 契约其实已支持：

- **多条**授权（`grants: list[GrantIn]`）；
- **两种 scope**：`project`（项目级）与 `ontology`（本体级）；
- **四种 level**：`read` / `write` / `review` / `none`（none = 显式拒绝）。

前端没有把这套能力暴露出来，且旧的"保存"逻辑每次只发一条 project grant，
会**覆盖**掉该用户已有的其他授权（包括本体级）。本补丁把前端补齐到与后端契约对齐。

## 二、改动内容（2 个文件）

### 1. `frontend/app.js`
- 用户表格「资源级授权」列由"内联单条输入框"改为 **「N 条授权 ›」按钮**（无授权时显示"配置授权 ›"）。
- 新增 `editGrants(id)` 弹窗（复用平台既有 `showModal`）：
  - **多行**授权，每行 = 范围（项目/本体）+ 目标 ID + 级别；
  - 范围可切换 project / ontology；
  - 目标 ID 用 `<datalist>` 给出**项目 ID + 当前项目本体 ID**下拉建议，同时**允许手输**任意 ID；
  - 每行可删除（✕），底部「＋ 新增一行」追加。
- 新增 `saveGrants(id)`：收集所有非空行，以数组形式 `PUT /api/auth/users/{id}`（`{grants: [...]}`）；
  空数组 = 清空该用户全部资源级授权。
- 改造 `saveAuthUser(id)`：**只提交 role + department，不再提交 grants**
  （后端 `PUT` 用 `exclude_unset`，不传 `grants` 即不动授权），彻底消除"保存角色时误清空授权"的隐患。

### 2. `frontend/index.html`
- 用户表头由 6 列（…项目授权 / 级别…）改为 5 列（…资源级授权…），更新说明文案。

## 三、权限语义（判定链，未改动，供理解）

后端 `effective_project_actions` 自上而下取**首个命中**：
平台 admin → **本体级 grant**（ontology scope，优先级最高）→ **项目级 grant**（project scope）
→ 项目内角色 / 全局角色。`level=none` 命中即给**空动作集**（显式拒绝，覆盖更弱的角色默认）。

> 注意：这是"**首个命中**"而非"叠加"语义——同一项目/本体上若既有 grant 又有角色，以 grant 为准。
> "同项目既 write 又 review"的多角色叠加**不在本补丁范围**（需改后端 grant 语义为并集，另议）。

## 四、安装

**方式 A（推荐）**：manifest 驱动自动安装（自动检测安装位置 / SHA256 对比 / 备份后只改差异文件）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
```

**方式 B（手动）**：把 `files\frontend\app.js`、`files\frontend\index.html` 覆盖到安装目录对应位置，
然后浏览器硬刷新（Ctrl+F5）。

> 纯前端改动，**无需重启后端**。

## 五、验证

1. 前端 `node --check app.js` 通过。
2. 后端契约测试（`backend/tests/`，pytestmark=auth）验证 `saveGrants` 发送的多条格式契合后端：
   - 多条混合 scope（project+ontology）全部落库并被 API 原样读回；
   - 显式 `grants=[]` 清空全部授权；
   - 不传 `grants` 字段（对应"保存角色"）不清空既有授权（exclude_unset 语义）；
   - `level=none` 落库且判定链给出空动作集。
3. 手动：admin 登录 → 用户与授权页 → 点「N 条授权 ›」→ 加多行（一个项目级 write、一个本体级 review）→ 保存 → 刷新后摘要显示"2 条授权"。

## 六、文件清单

| 路径 | 用途 |
|------|------|
| `files/frontend/app.js` | 修复后（覆盖用，权威） |
| `files/frontend/index.html` | 修复后（覆盖用，权威） |
| `manifest.json` | 各文件 SHA256 / 大小清单 |
| `install.ps1` | manifest 驱动安装器（自动检测/对比/备份/只改差异） |
| `README-Grant补丁说明.md` | 本说明 |
