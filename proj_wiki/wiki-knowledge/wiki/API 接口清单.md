---
title: API 接口清单
type: synthesis
created: 2026-10-20
updated: 2026-12-19
sources: [d:/self_coding/ontology_platform/backend/api]
tags: [API, 接口, 后端]
---

# API 接口清单

> 后端统一返回信封：`{ success: bool, data: any, error: { code, message, details? } | null }`。
> 基础路径：`http://localhost:8000`。

## 健康与系统

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 依赖状态：`jena`、`neo4j`、`postgres`；`status: ok \| degraded` |
| GET | `/api/logs` | 查询后端日志 |
| POST | `/api/client-logs` | 客户端日志上报 |

## 本体 Ontology

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ontologies` | 列表 |
| POST | `/api/ontologies` | 创建 |
| GET | `/api/ontologies/{id}` | 详情 |
| PUT | `/api/ontologies/{id}` | 整体更新 |
| PATCH | `/api/ontologies/{id}/objects/{object_id}` | 轻量更新单个对象的属性/关系 |
| DELETE | `/api/ontologies/{id}` | 删除 |
| POST | `/api/ontologies/from-text` | LLM 从文本生成候选本体 |
| POST | `/api/ontologies/from-excel` | Excel 导入 |
| POST | `/api/ontologies/from-doc` | 文档异步生成 |

## 实例导入与审核 Ingest

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/ingest/preview` | 生成候选（source kind: `field_map` / `llm`） |
| POST | `/api/ingest/candidates/{id}/approve` | 审核通过：SHACL → 写实例 |
| POST | `/api/ingest/candidates/{id}/reject` | 驳回候选 |
| PUT | `/api/ingest/candidates/{id}/instances` | 修改候选内某条实例 |
| DELETE | `/api/ingest/candidates/{id}/instances/{idx}` | 删除候选内某条实例 |
| GET | `/api/ingest/candidates` | 候选列表 |
| GET | `/api/ingest/instances` | 已入库实例列表 |

## LLM 设置

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/llm/settings` | 读取当前设置（不含 key 明文） |
| GET | `/api/llm/env-hints` | 读取环境变量提示 |
| PUT | `/api/llm/settings` | 保存设置（含 base_url、model、prompts、api_key） |
| POST | `/api/llm/test` | 测试连通性 |

## 图谱/推理/Action（略）

- 图谱：`/api/graph/*`
- 推理：`/api/inference/*`
- Action：`/api/actions/*`
- MCP：`/mcp/{project_id}`（SSE）

## V3.0 全量端点（2026-12-19 补全，以 backend/api 实际路由为准）

> V3.0 四批（A/B/C/D）+ 系统邮箱 + MCP token。C/D 批共享**聚合前缀 `/api/v3`**；其余按独立前缀。
> 通用查询参数：多数列表/详情端点支持 `project_id`（缺省当前项目）。信封同上。

### 认证与用户（/api/auth）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/auth/users/import` | Excel 批量建用户（V3.0：邮箱列必填，缺列 400） |
| POST | `/api/auth/mcp-token` | 签发用户级 MCP token（V3.0 红线：MCP 调用强制用户身份） |
| GET | `/api/auth/mcp-tokens` | 本人 token 列表 |
| DELETE | `/api/auth/mcp-token/{token_id}` | 吊销 token |

### 站内信 / 通知中心（/api/notifications，FP-B01）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/notifications` | 站内信列表（`?unread=true&page=&page_size=`） |
| POST | `/api/notifications/{event_id}/read` | 标记已读 |
| GET | `/api/notifications/unread-count` | 未读计数（铃铛角标，30s 轮询） |
| GET | `/api/notifications/prefs` | 读渠道偏好 |
| POST | `/api/notifications/prefs` | 写渠道偏好（email_enabled / email_events / muted_events） |

### MCP 审计（/api/audit，FP-A08）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/audit/mcp` | MCP 专项审计查询（`?username=&tool=&from=&to=&sensitive=`，13 字段，admin） |
| GET | `/api/audit/mcp/export` | 审计导出（`?format=csv\|jsonl`，同条件行数一致，admin） |
| GET | `/api/audit/mcp/legacy-projects` | 仍有 legacy 调用的项目清单（推动迁移可见性，admin） |

### 用量看板与 SLA（/api/usage，FP-E01/E03，admin 门禁）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/usage/dashboard` | 四指标看板（`?window=24h\|7d\|30d&project_id=&username=`；活跃项目/top 消费方/健康趋势/待办积压；项目/用户均可筛选） |
| GET | `/api/usage/sla-report` | SLA 周报（`?week=&project_id=&username=&format=json\|csv\|jsonl`；可用率/P95/调用量，可复算） |

### C 批聚合（/api/v3）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v3/alignment/threshold` | 当前对齐置信阈值（FP-D03） |
| POST | `/api/v3/alignment/rename` | 改名建议确认执行（`{candidate_id, confirm:true}`，未确认零写入） |
| GET | `/api/v3/ontologies/{ontology_id}/referenced-by` | 被引用视图（项目/消费方/融合记录含 source_trace） |
| POST | `/api/v3/metric-template` | 创建口径登记模板本体（幂等） |
| POST | `/api/v3/orchestration/runs/{run_id}/confirm` | 编排运行人工确认节点回调（X01） |

### D 批聚合（/api/v3）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v3/dictionary/validate-entry` | 字典条目边界校验（拒计算逻辑型条目） |
| GET | `/api/v3/field-map-templates` | field_map 模板列表（FP-G03） |
| POST | `/api/v3/field-map-templates` | 新建模板 |
| PATCH | `/api/v3/field-map-templates/{template_id}` | 更新模板（name / field_map） |
| DELETE | `/api/v3/field-map-templates/{template_id}` | 删除模板 |
| POST | `/api/v3/expr/argmax` | 表达式算子 argmax（G02） |
| POST | `/api/v3/expr/within-tol` | 表达式算子 within_tol（G02） |
| GET | `/api/v3/derived-graph/status` | 派生图状态（X02，默认关闭） |

> D 批 G01 删键实际落在既有 `PATCH /api/ingest/instances/{id}`（body `__delete__` 哨兵 / `delete_attrs` 数组二选一），**非** `/api/v3` 前缀。

### 系统邮箱（/api/system，admin 专属）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/system/smtp` | 读 SMTP 配置（密码只回 `password_configured` 布尔，不回显明文） |
| PUT | `/api/system/smtp` | 保存 SMTP 配置（优先级：捕获桩 > 系统文件 > 进程 env） |
| POST | `/api/system/smtp/test` | 发送测试邮件（收件人=当前登录邮箱） |

### 项目待办聚合（/api/projects，FP-B04）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/projects/{project_id}/todos` | 待办聚合（待审变更单/待会签/待审候选/owner 悬空，含滞留时长；SLA 超时标红+通知） |

### 关键请求体示例

### `/api/ingest/preview`（字段映射）
```json
{
  "ontology_id": "3e1abc47f7f648969f601cffad6fb243",
  "source": {
    "kind": "field_map",
    "records": [{"name": "腾讯"}, {"name": "宝钢"}]
  },
  "mapping": {
    "object_type": "obj_customer",
    "field_map": {"name": "attr_name"}
  }
}
```

### `/api/ingest/preview`（LLM）
```json
{
  "ontology_id": "3e1abc47f7f648969f601cffad6fb243",
  "object_type": "obj_customer",
  "source": {
    "kind": "llm",
    "text": "腾讯是一家互联网公司……",
    "llm_endpoint": "http://localhost:11434/v1",
    "model": "qwen2.5"
  }
}
```

### `PATCH /api/ontologies/{id}/objects/{object_id}`
```json
{
  "name": "客户（已修改）",
  "description": "客户对象描述",
  "attributes": [
    {"id": "attr_name", "name": "客户名称", "data_type": "string", "required": true, "constraints": {}}
  ],
  "relations": [
    {"id": "rel_belong", "name": "属于", "target_object": "obj_industry", "cardinality": "N:1"}
  ]
}
```
