# LLM 用户级隔离补丁包（OntologyPlatform-CodePatch-LLM-2.0.0-*.zip）

修复 LLM 配置的越权问题（checkpoint §102）：此前 LLM endpoint / API key 是**安装级单套**——
任何登录用户都能 `GET /api/llm/settings/reveal` 看到明文 key，任何有写权限的用户都能
`PUT /api/llm/settings` 改掉全安装的 endpoint/key 并立即生效。

## 修复内容（5 个文件，整文件替换）

| 文件 | 改动 |
| --- | --- |
| `backend/ai_helper/config.py` | 双层配置解析：平台默认（admin 维护）+ 我的 LLM（每人独立）；字段级回退（个人没填的字段用平台默认）；请求用户经 contextvar 传递，后台/MCP 场景回退平台层 |
| `backend/api/router_llm.py` | 权限分级：`reveal` 只回显本人 key（admin 可查平台 key）；`PUT scope=platform` 仅 admin；`/test` 按作用域取生效配置 |
| `backend/api/auth_middleware.py` | 鉴权中间件把当前登录用户写入 contextvar（供 LLM 配置解析） |
| `frontend/app.js` | 设置页 LLM 卡片「我的 LLM / 平台默认」作用域切换 |
| `frontend/index.html` | 作用域切换 UI |

## 修复后的行为

- **我的 LLM**：每个用户在「设置 → LLM → 我的 LLM」独立配置 endpoint/model/key，
  只对自己生效；个人 key 存在 `backend/secrets/LLM_API_KEY_<用户名>.json`（权限 600）。
- **平台默认**：admin 在「平台默认」维护全安装回退配置；未配个人 LLM 的用户自动使用平台默认。
- key 明文**永不跨用户泄露**：非 admin 无法查看/修改平台配置（403）。

## 安装

```bat
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Yes
```

- 自动检测安装位置（注册表 → LOCALAPPDATA\Programs\OntologyPlatform）
- 逐文件 SHA256 对比，只更新有差异的文件；原件备份到 `OntologyPlatform-patch-backup-<时间戳>\`
- 装完需**重启后端**（脚本会询问，或 `scripts\start-services.ps1` 手动重启）

## 依赖与顺序

- 建议顺序：先打主代码补丁（`OntologyPlatform-CodePatch-2.0.0-20261215.zip`），再打本补丁。
- 本补丁自包含（整文件替换），单独对 v2.0.0 基线安装也可直接应用；
  其中 `frontend/app.js` / `frontend/index.html` 为当前最新版本，若主补丁未打，
  前端会一并升级到含主补丁改动的版本（后端其余文件不受影响）。
- 不含任何实例数据；不改动端口、目录、账号。

## 回归验证

- 新增 `tests/test_llm_user_isolation.py` 4 用例全过（两用户 key 互不可见、
  platform 仅 admin、个人层部分覆盖与回退）；L5 全量 408 passed + 4 skipped（既有 PG），0 失败。
- 打包机 :8000 重启后真实登录实测新端点通过。
