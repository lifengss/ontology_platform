# 企业业务本体平台 — 接口设计文档（API-INTERFACE-DOC）

> 版本：v1.0-draft ｜ 日期：2026-10-19 ｜ 状态：设计基线（单一数据源）
> 配套：《技术实现方案》《开发进度规划》。本文件是**后端 REST API 与对外 MCP 工具的单一权威来源**；任何代码侧的路径/参数/响应字段变更，必须同步本文档（遵循 script-check-skill 规则 6/7）。
> 形态基线：本地网页服务 + Docker Compose（FastAPI + Jena/Fuseki + Neo4j + Postgres/pgvector + 浏览器前端）。

---

## 1. 通用约定（强制，所有端点适用）

### 1.1 基础路径
- REST 前缀：`/api`（健康检查 `/health` 在根路径，无前缀）。
- MCP 工具端点：随 FastAPI 挂载于 `/mcp`（streamable_http），不在此 REST 列表内（见 §9）。

### 1.2 统一响应信封
所有接口返回同一信封结构，**禁止**裸数据/裸数组直接返回：

```json
{
  "success": true,
  "data": { },
  "error": null
}
```

失败（含 4xx/5xx）返回：

```json
{
  "success": false,
  "data": null,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "字段 field_map 不能为空",
    "details": { "field": "field_map" }
  }
}
```

- `success`：`boolean`，必填。
- `data`：成功时承载业务数据；列表/分页时见 §1.4；失败时为 `null`。
- `error`：失败时承载 `{ code, message, details }`；成功时为 `null`。`details` 可空。

### 1.3 错误码（error.code）
| code | HTTP 状态 | 含义 |
|---|---|---|
| `BAD_REQUEST` | 400 | 参数缺失/格式错误（非校验类） |
| `VALIDATION_ERROR` | 422 | 请求体/参数校验失败 |
| `NOT_FOUND` | 404 | 资源不存在 |
| `CONFLICT` | 409 | 冲突（如重复创建、幂等键已存在） |
| `UPSTREAM_UNAVAILABLE` | 502 | 外部依赖（Jena/Neo4j/外部 MCP）不可达 |
| `FORBIDDEN_WRITE` | 403 | 受控写操作被护栏拦截（如 LLM 直落库、未确认回写） |
| `UNAUTHORIZED` | 401 | 未登录 / 会话失效（V2-05 全局过滤器；MCP 段同名码见 §11.1） |
| `INVALID_CREDENTIALS` | 401 | 登录失败统一文案（防账号枚举） |
| `FORBIDDEN` | 403 | 角色或资源级授权不足 |
| `SSO_NOT_ENABLED` | 403 | SSO 预留接口未启用 |
| `SCHEMA_DRIFT_STOPPED` | 409 | 连接存在键属性 schema 漂移（快照自动更新已停止），读取→候选被拒（§25） |
| `ALREADY_RESOLVED` | 409 | 漂移记录已人工确认，重复 resolve 拒绝（§25） |
| `INTERNAL_ERROR` | 500 | 未预期内部错误 |

> 注意：`FORBIDDEN_WRITE`(403) 用于**语义护栏**（如归化候选未审核不得落库、Action 未确认不得回写），与鉴权无关；鉴权类 403 使用 `FORBIDDEN`。平台自 M2-A（V2-05，2026-11-11）起**已启用自身登录鉴权与 RBAC**，见 §21；此前"平台自身不鉴权"的注记已废止。`/mcp/*` 仍沿用项目静态 Bearer token 独立体系（§11.1）。

### 1.4 列表 / 分页信封（强制）
凡"列表/分页"类接口，`data` **必须**为对象：

```json
{
  "success": true,
  "data": {
    "items": [ { }, { } ],
    "total": 42,
    "page": 1,
    "pageSize": 20
  }
}
```

- **禁止裸数组**：`data` 不得直接是 `[...]`。
- 分页查询参数（**以本表为准，禁止跨接口套用**）：
  - `page`：页码，1 基，默认 `1`，整数 ≥ 1。
  - `pageSize`：每页条数，默认 `20`，最大 `100`。**禁止使用 `limit`**。
- 前端读取：`res.data.items` / `res.data.total`；后端返回裸数组或用 `limit` 参数 → 标记为 `RESPONSE_SHAPE_MISMATCH` / `PARAM_NAME_MISMATCH`（error）。

### 1.5 字段命名
- 统一 `snake_case`；时间戳统一 `created_at` / `updated_at`（ISO-8601 带时区），**不得**用 `createdAt`。
- 响应字段名须与本文档各端点的 `responseExample` **逐字段一致**（含大小写/下划线）。
- 列表记录与详情记录用同一组字段名，避免同一概念两套命名。

### 1.6 其它
- 所有写接口接受 `application/json`；时间字段服务端生成，客户端不传。
- 资源 ID 一律用字符串（UUID v4）。
- **`project_id` 可省略（GAP-07，2026-11-19）**：接受 `?project_id=` 的项目级接口统一支持省略——省略时回退**当前身份最近使用的项目**（服务端默认项目），无记录、或该项目已删除/跨租户不可读 → `default`。显式传 `project_id` 的请求会把该身份最近使用记录刷新为所传值（仅值变化时写盘，每请求零额外 IO）。`GET /api/projects` 响应携带 `data.default_project`（当前身份默认项目，无则 `null`，见 §16）。

---

## 2. 本体建模（ontologies，对应 UC1 / VS1）

### 2.1 业务层模型数据结构（请求与响应共用）
```json
{
  "id": "uuid",
  "name": "客户本体",
  "description": "部门客户域模型",
  "modeling_type": "manual",
  "version": "1",
  "objects": [
    {
      "id": "obj_customer",
      "name": "客户",
      "description": "签约客户",
      "business_definition": "已达成交易或潜在交易意向的企业或个人主体（一句话业务边界）",
      "stable_key": "attr_name",
      "stable_key_explicit": false,
      "namespace": null,
      "parent": null,
      "attributes": [
        {
          "id": "attr_name",
          "name": "名称",
          "data_type": "string",
          "required": true,
          "constraints": { "min_length": 1, "max_length": 128, "pattern": null }
        }
      ],
      "relations": [
        {
          "id": "rel_belongs",
          "name": "归属部门",
          "target_object": "obj_dept",
          "cardinality": "many_to_one",
          "inverse_name": "拥有客户"
        }
      ]
    }
  ],
  "constraints": [
    { "id": "cst_unique_name", "name": "客户名称唯一", "scope": "obj_customer", "rule": "unique", "params": { "attribute": "attr_name" } }
  ],
  "created_at": "2026-10-19T10:00:00+08:00",
  "updated_at": "2026-10-19T10:00:00+08:00"
}
```
- `modeling_type` 取值：`manual`(手工) / `reverse`(逆向) / `schema`(Schema 约束) / `hybrid`(混合)。
- `business_definition`：必填，一句话说明该对象在业务中代表什么、边界在哪（≥5 字符）。
- `stable_key`：必填，指向本对象的一个属性 id，作为业务主键；**禁止**使用数据库自增 id。`stable_key_explicit=false`（默认）表示按自动规则推断，`true` 表示用户在对象卡片下拉显式指定（V2-03，见 §19），显式值必须是本对象存在的 **string** 属性，否则 422。
- `namespace`：可选，部门/域命名空间；MVP 默认继承 project。创建/列表接口支持通过 `?namespace=` 参数切换，本体对象在创建时会默认继承本体的 namespace。
- `data_type` 取值：`string` / `integer` / `float` / `boolean` / `date` / `datetime`。
- 属性 `constraints` 约束键（均可选，缺省=无该约束）：
  - `min_length` / `max_length`（int）：长度上下界，编译为 `sh:minLength` / `sh:maxLength`；
  - `pattern`（string）：正则表达式，编译为 `sh:pattern`；
  - `minimum` / `maximum`（number）：数值闭区间，编译为 `sh:minInclusive` / `sh:maxInclusive`；
  - `enum`（数组）：枚举白名单（值约束），编译为 `sh:in`；**元素类型跟随 data_type**——string 属性传字符串，integer/float 属性可传数值（各项按其字面类型带 xsd:integer / xsd:double 编译）。
- 对象 `parent`（可选）：父类对象 id，编译为 `RDFS.subClassOf`，多个对象按 parent 组成类树（图谱页"类树"视图即按此折叠）；可经对象 PATCH 就地修改（§2.2），业务门校验"父存在/无继承环"。
- 本体级 `constraints[]`：`rule=unique`（`params.attribute` 指定唯一属性）编译为标准 `sh:uniqueKey`；`scope` 指定作用对象（缺省作用于全本体）。
- `cardinality` 取值：`one_to_one` / `one_to_many` / `many_to_one` / `many_to_many`。
- `functions`（本体级）：元模型预留，用于声明无副作用计算逻辑（与 Action 的 `side_effect=true` 相对）。MVP 仅存储，V2 接入 function_engine 执行。

### 2.2 端点
| 方法 | 路径 | 说明 | 关键参数 / 请求体 |
|---|---|---|---|
| POST | `/api/ontologies` | 创建/保存业务本体（翻译落 Jena，本地回退文件持久化） | body=§2.1 模型（不含 id/时间戳） |
| GET | `/api/ontologies` | 本体列表（分页） | query=`page`,`pageSize`,`keyword`(可选),`namespace`(可选，默认继承 project_id) |
| GET | `/api/ontologies/{id}` | 读取业务层模型 | path=`id` |
| PUT | `/api/ontologies/{id}` | 更新模型 | body=§2.1（可部分字段） |
| PATCH | `/api/ontologies/{id}/objects/{object_id}` | 就地更新单个对象（元数据/约束/父类/**显式业务主键**编辑） | body=§2.3 对象补丁（字段全可选，局部更新语义）；可选 header `If-Match: {updated_at}` 做乐观并发控制 |
| GET | `/api/ontologies/{id}/objects/{object_id}/primary-key/impact` | 主键变更影响提示（V2-03，§19） | query=`stable_key`(可选，拟设置的新主键) |
| POST | `/api/ontologies/{id}/objects/{object_id}/primary-key/migrate` | 存量实例主键元数据迁移（须显式确认，§19） | body=`{ "confirm": true }` |
| DELETE | `/api/ontologies/{id}` | 删除本体 | path=`id` |
| POST | `/api/ontologies/{id}/validate` | SHACL 一致性校验（VS2 真实校验） | path=`id`；body=`{ "level": "full", "sample_instances": [ { "object_type": "obj_customer", "attr_name": "张三" } ] }`（两者皆可选，不传 sample_instances 则对模型自身做结构+空数据 SHACL） |
| POST | `/api/ontologies/{id}/export` | 导出 OWL/TTL（标准层） | path=`id`；body=`{ "format": "turtle" }`（默认 turtle） |
| POST | `/api/ontologies/{id}/snapshot` | 版本快照 | path=`id`；body=`{ "note": "..." }`（可选） |
| GET | `/api/ontologies/{id}/snapshots` | 历史快照列表（分页） | path=`id`；query=`page`,`pageSize` |

- `POST /api/ontologies` 响应：`data` = 完整模型（带回填 `id`/`created_at`/`updated_at`），HTTP 201。
- **对象就地更新 `PATCH /api/ontologies/{id}/objects/{object_id}`（§2.3，局部更新语义）**：
  - 请求体字段全可选：`name` / `description` / `parent` / `stable_key` / `stable_key_explicit` / `attributes` / `relations`；**未传字段保持旧值**（端点回填原值），`parent` **显式传 null** 表示清除父级（变回根对象）。
  - `stable_key` 三态（V2-03）：传字符串=显式指定（自动置 `stable_key_explicit=true`）；显式传 null=回退自动规则；不传=保持旧值。显式值必须是本对象存在的 string 属性，否则 422 `VALIDATION_ERROR` + `details.violations`。
  - 更新后整体跑业务层门（父存在/无继承环/stable_key 属本对象属性且显式值为 string，与 PUT 同口径），失败返回 422 且**不落库**；通过则重翻译 TTL 落盘。
  - 对象无 `stable_key` 且改出 required string 属性时，自动取第一个此类属性为 stable_key。
  - 并发：`If-Match` 不等于当前 `updated_at` 或提交时检测到状态已被其它请求更新 → 409 `STALE_ONTOLOGY`，后到者不覆盖最新状态。
  - 响应 `data` = 更新后的完整本体模型；主键变更时额外含 `data.primary_key_change`（存量实例数/迁移要求/提示，见 §19）。

### 2.3 对象补丁（PATCH 请求体，字段全可选）
```json
{
  "name": "车辆",
  "description": "可选",
  "parent": "obj_vehicle",
  "stable_key": "attr_vin",
  "stable_key_explicit": true,
  "attributes": [ { "id": "attr_vin", "name": "VIN码", "data_type": "string", "required": true, "constraints": { "min_length": 17, "max_length": 17, "pattern": "^[A-HJ-NPR-Z0-9]{17}$" } } ],
  "relations": []
}
```
- `parent` 三态：不传=保持旧父级；`null`=清除父级；对象 id=改挂新父级（随后整体业务门校验）。
- `stable_key` 三态见上文；`stable_key_explicit` 通常由端点按是否传入 `stable_key` 自动判定，可省略。
- `attributes` / `relations` 一旦传入即为**整体替换**（非按 id 合并），约束键见 §2.1。
- **创建前轻量校验门（P-01/P-03）**：`POST /api/ontologies` 在翻译为 OWL **之前**先跑业务层门（id 唯一、父级无环、data_type/基数合法、枚举定义合法、属性/关系名禁用敏感词如 `password/secret/token`），不通过返回 `VALIDATION_ERROR`（HTTP 422，`error.details.violations` 同结构）；通过才进入翻译 + Jena + SHACL，省一次推理调用。
- `POST /api/ontologies/{id}/validate` 响应（VS2：业务层门 + pyshacl 真实 SHACL 校验；violations 含 `focus_node` 指向违规实例节点）：
```json
{ "success": true, "data": { "valid": false, "violations": [ { "severity": "violation", "path": "attr_name", "focus_node": "inst_0", "message": "Less than 1 values on attr_name" } ] }, "error": null }
```
- `POST /api/ontologies/{id}/export` 响应：`data = { "format": "turtle", "content": "@prefix ...", "filename": "customer.ttl" }`。

---

## 3. 实例归化流水线（ingest，对应 UC2 / VS3）

> 铁律：LLM 输出**禁止直落库**。候选经人工审核卡点 + SHACL 校验后方可落 Neo4j。

### 3.1 候选实例数据结构
```json
{
  "id": "uuid",
  "ontology_id": "uuid",
  "source_type": "llm|field_map|external_mcp",
  "source_ref": "connection_id 或 文档名",
  "object_type": "obj_customer",
  "instances": [
    {
      "name": "示例客户",
      "industry": "制造",
      "_source": {
        "kind": "field_map",
        "connection_id": "crm-sf-mcp",
        "fetched_at": "2026-10-19T10:00:00+08:00",
        "raw_ref": "crm_record_001"
      }
    }
  ],
  "status": "pending",
  "created_at": "2026-10-19T10:00:00+08:00"
}
```
- `status`：`pending`(待审核) / `approved`(已通过) / `rejected`(已拒绝) / `imported`(已落库)。
- 实例 `_source` 为结构化 `instance_source`：`{ kind, connection_id, fetched_at, raw_ref }`。`kind` 取值 `internal|doc|external_mcp|field_map|llm`。
- 实例**本地入库**（`InstanceStore`，V2-03 §19）按 `(ontology_id, object_type, stable_key, stable_key_value)` 匹配去重：同主键命中即更新既有实例并保留原 `id`，批次内重复同样收敛；命中信息写入实例记录元数据 `stable_key` / `stable_key_value`。Neo4j 同步节点仍以 `node_id`（实例 id）为 `MERGE` 键（历史文案 `stable_uri = urn:...` 为设计稿口径，当前实现未采用）；关系字段按 `relation.id` 作为属性键、目标业务主键值作为属性值，物化为 Neo4j 边。

### 3.2 端点
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/ingest/preview` | 生成候选（LLM/字段映射/外部读取），**不入库** |
| GET | `/api/ingest/candidates` | 候选列表（分页，query=`namespace`,`ontology_id`,`status`,`page`,`pageSize`） |
| GET | `/api/ingest/candidates/{id}` | 候选详情 |
| POST | `/api/ingest/candidates/{id}/approve` | 人工审核通过 → SHACL → 落 Neo4j（返回落库结果；SHACL 拦截时 `data.model_gaps` 附结构化模型缺口，GAP-05） |
| POST | `/api/ingest/candidates/{id}/reject` | 人工拒绝 |
| POST | `/api/ingest/model-gaps/fix` | GAP-05：一键修复模型缺口并重发布——body `{ontology_id, object_type, gaps[], note?}`；只执行兼容修复（新增可选属性/补枚举值/放宽约束），内部复用 changesets 兼容变更管线（自动升小版本＋直接发布）；不兼容项在 `data.skipped` 返回；非 active 本体 422 `MODEL_GAP_MANUAL`；无可执行项 422 `MODEL_GAP_NOOP` |
| GET | `/api/ingest/instances` | 已入库实例列表（分页，query=`namespace`,`ontology_id`,`object_type`,`page`,`pageSize`，别名 `page_size`/`offset` 亦接受（GAP-06），默认 pageSize=50 上限 200） |
| PUT | `/api/ingest/instances/batch` | 批量更新：统一校验/变更日志；query=`project_id`,`reason`,`strict_fields`,`defer_rdf_sync`；默认按 touched ontology 末尾只同步一次 |
| PUT | `/api/ingest/instances/{instance_id}` | 整体替换：SHACL＋字段白名单＋复合唯一校验，写变更日志，默认单实例增量 RDF 同步 |
| PATCH | `/api/ingest/instances/{instance_id}` | 字段级局部更新，保留 `_source` / `__capability__` 血缘；走同一校验链路 |
| GET | `/api/ingest/instances/{instance_id}/change-logs` | 变更日志（页面参数 `page/pageSize`，响应字段 `page_size`；含 before/after/diff/operator/reason/operation/warnings） |
| DELETE | `/api/ingest/instances/{instance_id}` | 删除实例并按 subject 增量同步 RDF；返回 `stale_marked` 等失效通知统计 |

- `namespace` 过滤（candidates/instances 通用）：只返回**指定部门空间内本体**的候选/实例（按本体的 `namespace` 归属判定，无 `namespace` 字段的本体归属默认空间=项目 id）；不传则返回整个项目的数据（向后兼容）。前端顶栏作用域为「部门 → 项目」，默认**不注入**该参数（项目级全量）；该参数保留供程序化调用 / 进阶过滤。

- `POST /api/ingest/preview` 请求体（三选一来源）：
```json
{
  "ontology_id": "uuid",
  "object_type": "obj_customer",
  "source": { "kind": "llm", "text": "文档内容…", "llm_endpoint": "http://localhost:11434/v1", "model": "qwen" },
  "mapping": null
}
```
或字段映射（纯本地，离线可用）：
```json
{
  "ontology_id": "uuid",
  "object_type": "obj_customer",
  "source": { "kind": "field_map", "records": [{"account_name":"腾讯", "industry":"互联网"}] },
  "mapping": { "field_map": { "account_name": "name", "industry": "industry" }, "source_ref": "crm-sf-mcp" }
}
```
或外部 MCP（VS7 实现）：`{ "ontology_id":"uuid", "source": { "kind":"external_mcp", "connection_id":"crm-sf-mcp", "tool":"query_account" }, "mapping": { "field_map": { "account_name":"name" } } }`
- `mapping.field_map` 方向：**源字段名 → 本体属性 id**（如 `"account_name": "name"`）。
- 响应：`data` = 候选实例对象（§3.1，`status=pending`）。
- `preview` 会先校验本体业务层门；不通过返回 422。
- `POST .../approve` 响应：`data = { "imported": 5, "rejected": 0, "violations": [], "model_gaps": [], "neoTxId": "..." }`；若 SHACL 校验失败返回 `data={ "imported":0, "violations":[...], "model_gaps":[...] }` 且 HTTP 200（业务级失败，非 5xx）。
- **模型缺口（GAP-05）**：`model_gaps` 每项为 `{kind, attribute_id?, attribute_name, detail, auto_fixable, fix?: {action, params}, values?}`，`kind` ∈ `missing_attribute`（缺字段）/`enum_value_missing`（枚举缺值）/`constraint_too_strict`（约束过紧）/`type_mismatch`（类型不符，需人工）/`unknown`（其他，需人工）；`fix.action` ∈ `add_attribute` / `add_enum_values` / `remove_pattern` / `relax_max_length` / `relax_min_length` / `relax_maximum` / `relax_minimum` / `unset_required`。产生位置：① approve SHACL 拦截（按违规＋候选实例样本归纳）；② 上传 `POST /api/ingest/upload` 表头**全部**未匹配时 422，`error.details = {object_type, model_gaps}`（missing_attribute 缺口，含样本推断 `data_type`）；③ 表头**部分**匹配时候选成功创建，候选对象携带 `model_gaps`（未匹配列数据不落入候选实例）。前端导入页据此弹「模型缺口」层，一键修复（`/model-gaps/fix`）后自动重新上传/重新审批继续导入。
- approve 流程：先跑业务层门 → 再跑 SHACL（pyshacl）→ 通过则写 Neo4j；Neo4j 不可用时降级为本地 `data/instances.jsonl`，仍可被后续 VS4 图谱读取。
- **护栏**：任何试图绕过审核直接落库的入口返回 `FORBIDDEN_WRITE`；已落库候选不可拒绝。
- **接口约定与别名（GAP-06，面向集成方/脚本开发者）**：
  - **object_type 双通道**：`POST /api/ingest/upload`、`/upload-smart` 的 `object_type` 可用查询参数（`?object_type=<对象id>`）或 multipart 表单字段（`-F 'object_type=<对象id>'`），二者等价、同时给出时查询参数优先；`POST /api/ingest/preview` 的 `object_type` 可用 body 字段或查询参数 `?object_type=`，body 优先（body 与 query 均未给时回退本体首个对象，可能并非目标对象）。
  - **分页别名**：列表端点正式参数为 `page`/`pageSize`；同时接受常见误用的 `page_size`（pageSize 别名）与 `offset`（page 别名，`page = offset // pageSize + 1`）。正式名与别名同时给出时以正式名为准；非法值忽略。适用端点：`GET /api/ingest/candidates`、`/api/ingest/instances`、`/api/ingest/instances/{id}/change-logs`、`GET /api/instances`（通用 REST 查询）。
  - **CSV/Excel 空单元格视为缺失**：空串/纯空白单元格不再以 `""` 落入实例——可选属性直接缺键、必填属性得到清晰的「必填缺失」违规（并附 `unset_required` 模型缺口可一键放宽），避免 `Literal("")` 与枚举/类型约束误报。
  - **field_map 空值明确报错**：`POST /api/ingest/preview` 的 `mapping.field_map` 为空或缺失 → 422，消息说明可传 identity map（源表头与属性 id 相同即可，如 `{"orderCode":"orderCode"}`）并附 curl 示例；`upload` 端点可不传 `field_map`（按表头自动匹配）。
  - curl 示例：
  ```bash
  # CSV 上传（object_type 走表单字段，等价于 ?object_type=Order）
  curl -F 'file=@orders.csv' -F 'object_type=Order' \
       'http://<host>/api/ingest/upload?project_id=<项目>&ontology_id=<本体id>'
  # 分页别名（等价于 page=3&pageSize=20）
  curl 'http://<host>/api/ingest/instances?project_id=<项目>&page_size=20&offset=40'
  ```

---

## 4. 可视化（graph / inference，对应 UC6 / VS2,VS4）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/graph/{id}` | 图谱数据（含 `source` 溯源着色字段） |
| GET | `/api/graph/{id}/neighbors` | 按需邻居查询（GAP-12，大图不全量拉取） |
| GET | `/api/graph/{id}/consistency` | 本地 TTL 与模型/实例数据一致性对账（GAP-15，轻量 mtime 对比） |
| POST | `/api/projects/{id}/seed-example` | 空项目一键预置示例本体＋示例实例（GAP-13，非空项目 409） |
| GET | `/api/inference/trace/{id}` | 推理链路 steps |
| POST | `/api/graph/{id}/nl-query` | 自然语言 → SPARQL → 图谱查询（O-05） |

- **`GET /api/graph/{id}/neighbors`（GAP-12 按需邻居，2026-11-19）**：Query 参数 `node_id`（必填，对象 id 或实例 id）、`mode=schema|knowledge`（缺省 schema）、`depth`（对象关系 BFS 层级 1~2，缺省 1）、`limit`（实例邻居抽样上限 0~200，缺省 50，0=不截断）。响应 `{node, nodes, edges, truncated, total}`——对象节点返回关系边无向 BFS 邻居（knowledge 模式附焦点对象实例抽样）；实例节点返回所属对象＋同对象其他实例抽样。节点不存在 404；`depth>2`/`limit>200` 422。前端双击节点增量展开邻居（`mergeGraphNeighbors` 去重并入当前图，不全量重拉）。配套前端大图优化：视口虚拟化渲染（>150 节点只显示视口内节点与两端可见的边，zoom/tick 双触发）、类型（对象/实例）与来源（内部建模/外部归化）筛选 chips＋知识视图按对象类型下拉筛选。

- `POST /api/graph/{id}/nl-query` 请求体：`{ "question": "查询所有客户及其订单" }`；响应：`{ "question": "...", "sparql": "SELECT ...", "source": "llm|fallback", "rows": [{...}], "count": N }`。`source` 为 SPARQL 生成来源：`llm`（LLM 生成并通过语法校验）/ `fallback`（LLM 不可达、超时或返回非法时的确定性模板查询，仅能近似列出对象实例，不含条件过滤），前端应据此向用户提示兜底。
- `GET /api/graph/{id}` 响应：
```json
{ "success": true, "data": {
    "nodes": [
      { "id":"obj_customer", "label":"客户", "kind":"object", "source":"internal" },
      { "id":"inst_xxx", "label":"腾讯", "kind":"instance", "object_type":"obj_customer", "source":"external_mcp" }
    ],
    "edges": [
      { "id":"e1", "source":"obj_customer", "target":"obj_dept", "label":"归属部门", "kind":"relation", "origin":"internal" },
      { "id":"instance_of_xxx", "source":"inst_xxx", "target":"obj_customer", "label":"instance_of", "kind":"instance_of", "origin":"external_mcp" }
    ],
    "tabs": {
      "schema": { "nodes": [...], "edges": [...] },
      "knowledge": { "nodes": [...], "edges": [...] }
    },
    "source_legend": [ { "source":"internal", "label":"内部建模", "color":"#4f8cff" }, { "source":"external_mcp", "label":"外部归化", "color":"#ff8a4f" } ]
}, "error": null }
```
  - 字段约定：**节点**的 `source` = 数据来源（着色）；**边**的 `source`/`target` = 图方向，`origin` = 数据来源。
  - `tabs.schema` 仅含本体 TBox；`tabs.knowledge` 合并 TBox + ABox（VS3 落库实例，来自 `instances.jsonl` 或 Neo4j）。
- `GET /api/inference/trace/{id}` 响应（VS2：基于生成的 OWL 图应用 OWL2-RL 风格规则推导隐含公理，返回可解释步骤）。每个步骤含两组文案：`rule/premises/conclusion` 为 OWL2-RL 原始形式（技术排查用），`rule_zh/premises_zh/conclusion_zh` 为面向业务人员的中文推断描述（对象/属性名取 TTL 中的 `RDFS.label` 中文名）；前端以 `*_zh` 为主展示，原始形式折叠展示：
```json
{ "success": true, "data": {
    "ontology_id": "uuid",
    "focus": null,
    "steps": [
      { "order":1, "rule":"owl:inverseOf 对称性", "rule_zh":"逆向关系补全",
        "premises":["rel_belongs inverseOf rel_belongsInv"],
        "premises_zh":["属性“归属部门”与属性“拥有客户”互为逆向（业务侧已声明）"],
        "conclusion":"rel_belongsInv inverseOf rel_belongs",
        "conclusion_zh":"推断：若某对象的“归属部门”指向另一对象，则对方的“拥有客户”会反向指回该对象" }
    ]
}, "error": null }
```

---

## 5. MCP 接入（mcp，对应 UC3/UC4 / VS6,VS7,VS9）

### 5.1 连接配置数据结构（请求/响应共用，与《技术实现方案》§3 对齐）
```json
{
  "connection_id": "crm-sf-mcp",
  "display_name": "销售易 CRM（MCP）",
  "transport": "streamable_http",
  "endpoint": "https://mcp.crm-vendor.com/mcp",
  "auth": { "type": "oauth2_client_credentials", "token_url": "https://.../token",
            "client_id_ref": "${CRM_CLIENT_ID}", "client_secret_ref": "${CRM_CLIENT_SECRET}", "scopes": ["mcp.read","mcp.write"] },
  "tool_allowlist": ["query_account","upsert_contact"],
  "maps_to_ontology": { "ontology_id": "onto_001", "read_tool": "query_account",
                        "object_type": "Customer", "field_map": { "account_name": "name", "industry": "industry" } },
  "read_schedule": "manual",
  "created_at": "2026-10-19T10:00:00+08:00",
  "updated_at": "2026-10-19T10:00:00+08:00"
}
```
> 凭据仅存引用（如 `${CRM_CLIENT_ID}`），**明文不落库、不打印**（见 §8 / VS9）。
> `connection_id` 可选：缺省自动生成；自定义 ID 一经创建不可更改（PUT 忽略 `connection_id`）。
> `maps_to_ontology.ontology_id` 为目标本体 ID，`read` 端点必填；`read_tool` 为缺省读取工具名（`read` 未显式传 `tool` 时使用）。
> 前端入口：MCP 页「外部 MCP 数据源连接（入）」卡片，可完成新建/编辑/测试/读取→候选/删除全流程。

### 5.2 端点
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/mcp/connections` | 新建外部连接配置（HTTP 201） |
| GET | `/api/mcp/connections` | 连接列表（分页） |
| GET | `/api/mcp/connections/{id}` | 读取连接（**不含**凭据明文） |
| PUT | `/api/mcp/connections/{id}` | 更新连接 |
| DELETE | `/api/mcp/connections/{id}` | 删除连接 |
| POST | `/api/mcp/connections/{id}/test` | 连通性测试（含鉴权握手） |
| POST | `/api/mcp/connections/{id}/read` | 触发读取 → 生成候选实例（转 §3 候选，status=pending）；**键漂移停更期间 409 `SCHEMA_DRIFT_STOPPED`（§25）** |
| POST | `/api/mcp/connections/{id}/schema-check` | 手动触发一次 schema 探测与比对（与周期/入库/联邦通道同一管道，source=manual）（§25） |
| GET | `/api/mcp/connections/{id}/drifts` | 漂移记录列表，`?status=open|resolved|all`（默认 all）（§25） |
| POST | `/api/mcp/connections/{id}/drifts/{drift_id}/resolve` | 人工确认恢复（**唯一恢复路径**，不允许自动恢复）（§25） |
| GET | `/api/mcp/connections/{id}/health` | 连接健康摘要（schema 检查时效/停更态/待处理漂移数）（§25） |
| POST | `/api/mcp/server/publish` | 由本体一键发布 MCP Server（发布态落盘 `data/projects/{pid}/mcp_published.json`，重启不丢） |
| POST | `/api/mcp/server/unpublish` | 取消发布（不带 `ontology_id`=项目整体下线；带=仅下线该本体，清单空则整体下线） |
| GET | `/api/mcp/server/status` | MCP Server 运行状态（含 `transports`/`protocol_versions`/token 状态；`?project_id=` 查单项目） |
| GET | `/api/mcp/server/tools` | 对外工具清单（含读写/副作用契约与调用示例） |
| GET | `/api/mcp/ontologies` | MCP 发布清单（全部本体 + 实体数/实例数/发布状态，分页） |
| POST | `/api/mcp/server/token` | 生成/轮换项目 MCP 接入 token（HTTP 201，**旧 token 立即失效**，需重新分发） |
| POST | `/api/mcp/server/token/revoke` | 吊销项目 MCP 接入 token（吊销后 `/mcp/{pid}` 所有连接 401） |
| GET | `/api/mcp/server/token` | 查询 token 状态：`{ "configured": bool, "token": 当前值或 null, "created_at": "..." }` |

- `POST /api/mcp/server/token` 响应：`data = { "token": "urlsafe-43chars", "created_at": "2026-10-28T08:00:00Z", "usage": "Authorization: Bearer <token>（推荐）或 URL ?token=<token>" }`。
- **接入层鉴权（P0-2，2026-10-28 修复）**：`/mcp/{project_id}` 系列（含 SSE 兼容路径）**必须**携带 token（`Authorization: Bearer <token>` 或 `?token=`），缺失/无效 → HTTP 401 `{ "error": "UNAUTHORIZED" }`；未发布项目 → HTTP 404 `{ "error": "NOT_PUBLISHED" }`（不再"连接即注册"）。
- **发布态持久化（P0-3）**：`publish/unpublish` 同步写盘，`McpServer` 启动时自动恢复；`status().published_ontologies` 即工具可访问全集。
- **双形态传参（方案 C 兼容，2026-10-28）**：`publish/unpublish/token/token-revoke` 四端点的 `project_id`/`ontology_id` 支持 **query 参数或 JSON body** 二选一（query 优先），如 `curl -X POST .../api/mcp/server/publish -H "Content-Type: application/json" -d '{"project_id":"...","ontology_id":"..."}'`；`publish` 缺 `ontology_id` 时 422。

- `POST .../test` 响应：`data = { "reachable": true, "auth_ok": true, "latency_ms": 120, "error": null }`（不可达时 `reachable=false` + `error` 说明，HTTP 200 业务级）。
- `POST .../read` 响应：`data = { "candidate_id": "uuid", "record_count": 12 }`。
- 健壮性要求（P1）：超时 10s、指数退避重试 ≤3、401/403 阻断告警不降级、schema 漂移停自动入库转人工。

---

## 6. Action 受控回写（actions，对应 UC5 / VS8）

### 6.1 Action 定义数据结构
```json
{
  "action_id": "sync_customer_to_crm",
  "name": "同步客户到 CRM",
  "description": "把主数据客户档案 upsert 到目标 CRM",
  "target_connection": "crm-sf-mcp",
  "invoke": { "kind": "mcp_tool", "tool": "upsert_contact" },
  "input_map": { "name": "$.Customer.name", "email": "$.Customer.email" },
  "idempotency_key": "customer::{Customer.id}",
  "risk_level": "medium",
  "risk_level_history": [
    { "ts": "2026-11-12T10:00:00+08:00", "from": null, "to": "medium", "by": "admin", "reason": "初始分级" }
  ],
  "created_at": "2026-10-19T10:00:00+08:00",
  "updated_at": "2026-10-19T10:00:00+08:00"
}
```
- `invoke.kind`：`mcp_tool` / `webhook` / `rest`。`side_effect`：Action 恒为 `true`（外部写操作）；与 Function（元模型，无副作用）相对。
- `risk_level`（V2-13，M3-E）：`low` / `medium`（默认）/ `high`，回写风险分级，见 §6.2 与 §29；**仅管理员可调整**（专用端点 `PUT .../risk-level`，常规 `PUT` 端点带 `risk_level` 变更一律 403 `RISK_LEVEL_LOCKED`，含管理员——防降级绕过）；每次调整追加 `risk_level_history`（含 `downgrade` 标记与操作人）。

### 6.2 端点
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/actions` | 定义 Action（HTTP 201） |
| GET | `/api/actions` | Action 列表（分页） |
| GET | `/api/actions/{id}` | 读取 Action |
| PUT | `/api/actions/{id}` | 更新（**禁止携带 `risk_level` 变更** → 403 `RISK_LEVEL_LOCKED`） |
| DELETE | `/api/actions/{id}` | 删除 |
| PUT | `/api/actions/{id}/risk-level` | **（V2-13）风险等级调整，仅管理员**；body `{ "risk_level": "low\|medium\|high", "reason" }`；返回完整 Action（含 `risk_level_history`）；非管理员 403 `FORBIDDEN`（审计 `action_risk_level_denied`），无变化 400 `NO_CHANGE` |
| POST | `/api/actions/{id}/execute` | 触发执行。low 风险门通过后**直接自动回写**（`auto_executed=true`）；medium 风险 AI 三条件评估，通过自动、未通过升级人工（返回 `confirmation_token`）；high 风险仅生成 `confirmation_token`（未确认不回写） |
| POST | `/api/actions/{id}/confirm` | 人工确认后真正回写（签核标识=身份+时间戳，随日志与审计留痕） |
| POST | `/api/actions/{id}/reject` | **（V2-13）拒绝待确认回写**；body `{ "confirmation_token", "reason" }`；取消并记录原因与操作人（审计 `action_writeback`，`trigger_source=reject`）；token 已消费/不存在 → 409 `TOKEN_INVALID` |
| POST | `/api/actions/{id}/logs/{log_id}/replay` | **（V2-13）失败场景重放**：以原 `planned_payload`＋幂等键重新执行；仅 `failed/cancelled/gate_failed` 日志可重放，已生效（success/simulated）→ 409 `REPLAY_NOT_ALLOWED`；重放同样过熔断与退避 |
| GET | `/api/actions/{id}/logs` | 读取 Action 执行日志（分页） |

- `POST .../execute` 请求体：`{ "input": { "Customer": { "id":"c1","name":"张三" } }, "dry_run": false }`。
- `POST .../execute` 响应（high 路径，此时未回写）：`data = { "confirmation_token": "uuid", "dry_run": false, "planned_payload": { "tool":"upsert_contact", "args": { "name":"张三" } }, "idempotency_key": "customer::c1", "risk_level": "high", "outcome": "awaiting_confirmation" }`。
- `POST .../execute` 响应（low/medium 自动路径）：`data = { "executed": true, "auto": true, "auto_executed": true, "outcome": "success\|simulated\|idempotency_hit", "log_id": "uuid", "risk_level": "low", "identity": "mapped\|none", "external_response": { ... }, "evaluation": { ... }（仅 medium） }`；low 门失败：`{ "gate_failed": true, "gate_failures": [...], "executed": false, "outcome": "gate_failed" }`（不回写、不落外部调用）；medium 升级人工：`{ "confirmation_token": "uuid", "escalated": true, "evaluation": { "verdict": "fail\|undecidable", "conditions": { "no_unexpected_external_impact": bool\|null, "atomicity": bool\|null, "completeness": bool\|null }, "source": "llm\|unavailable", "error"?: "..." }, "outcome": "escalated_to_human" }`（**失败/超时/无法判断均升级人工，失败≠通过**）。
- `POST .../confirm` 请求体：`{ "confirmation_token": "uuid" }`；响应：`data = { "executed": true, "idempotency_hit": false, "external_response": { ... }, "log_id": "uuid", "outcome": "success\|simulated\|failed", "risk_level": "high", "identity": "mapped\|none", "signer": { "user_id", "username", "role", "signed_at" } }`；确认超时（`WRITEBACK_CONFIRM_TTL_SECONDS`，默认 3600s）：`{ "executed": false, "cancelled": true, "cancel_reason": "confirmation_timeout", "signer": { ... } }`（不落日志、审计留痕）。
- 回写健壮性（PRD §6.6 护栏 4）：webhook/rest 回写对可重试失败（网络/超时/5xx）做**指数退避重试**（`ACTION_MAX_RETRIES`，默认 2；4xx 含 401/403 不重试），重试携带 `Idempotency-Key` 防重复写；**按外部端点**连续失败达 `ACTION_BREAKER_FAILURE_THRESHOLD`（默认 3）触发**熔断**（OPEN，冷却 `ACTION_BREAKER_COOLDOWN_SECONDS` 默认 30s），OPEN 期间 confirm 立即快速失败、不外呼、不落日志：响应 `data = { "executed": false, "circuit_open": true, "retry_after": <秒> }`（不计入幂等，重试不会被误判「已执行」）。冷却期后 HALF_OPEN 试探，成功恢复 CLOSED、失败重新 OPEN。
- `GET .../logs` 响应：分页列表，每条日志含 `log_id/action_id/confirmation_token/idempotency_key/planned_payload/external_response/executed_at`，V2-13 追加 `risk_level/trigger_source（api\|mcp\|reject\|replay）/actor/signer（身份+时间戳）/evaluation（medium 评估报告）/auto/auto_reason/identity/replay_of/outcome（success\|simulated\|failed\|cancelled\|gate_failed\|escalated_to_human）/gate_failures/cancel_reason/reject_reason`。
- 护栏：相同 `idempotency_key` 且已生效（success/simulated）的回写，重复触发/确认/重放不产生新外部调用（`idempotency_hit=true`）；**失败不阻塞重放**；`dry_run=true` 时 `execute` 直接返回 `planned_payload`＋`gate`（`passed`/`failures` 映射门校验结果）且不回写；`WRITEBACK_ENABLED=false`（默认）时全部回写走展示模式（`outcome=simulated`、不外呼）。

---

## 7. 系统 / 健康检查

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查（后端 + 依赖服务可达性） |
| GET | `/api/system/info` | 平台元信息（版本、模块就绪状态） |

## 7.1 LLM 设置（`llm`，用户级双层：我的 LLM / 平台默认，2026-12-16）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/llm/settings` | 本人**有效配置**（我的层覆盖平台层，不含 key 明文）；admin 额外返回 `platform` 段 |
| PUT | `/api/llm/settings` | 保存 LLM 配置；`scope=user`（缺省）任何登录用户改本人层，`scope=platform` 仅 admin；`api_key` 单独落到后端 secrets |
| GET | `/api/llm/settings/reveal?scope=user\|platform` | 返回 key 明文（供设置页回显）。`scope=user`（缺省）**仅本人** key（未配本人 key 返回空串 + `using_platform_default=true`）；`scope=platform` 仅 admin，返回平台默认 key |
| GET | `/api/llm/env-hints` | 返回 `.env` 中的 base_url/model/key 配置状态（key 仅布尔） |
| POST | `/api/llm/test` | 测试 LLM 连通性；请求体参数优先，缺省按 `scope` 作用域生效配置（`scope=platform` 仅 admin 走平台层） |

- 双层模型（V2 多用户隔离修复）：
  - **平台层**（admin 维护，全体用户回退）：`data/llm_config.json` + `secrets/LLM_API_KEY.json`（env `LLM_API_KEY`/`OPENAI_API_KEY` 优先于文件）。
  - **用户层**（个人独立配置，优先于平台层）：`data/shared/llm_user_configs.json`（非敏感覆盖：provider/model/base_url/temperature/timeout/max_tokens/prompts）+ `secrets/LLM_API_KEY_<username>.json`（个人 key，chmod 600，可选 Fernet 加密）。
  - 字段级回退：用户层存在的字段覆盖平台层；未填字段自动回退平台层；base_url 优先级 用户层 > 平台层 > env > 默认。
- `GET /api/llm/settings` 响应：`data.effective`（本人生效：provider/model/base_url/temperature/timeout/max_tokens/`api_key_source`∈`user|env|file|openai_env|openai_file|none`/`api_key_configured`）、`data.mine`（仅用户层原始覆盖，可为 null）、`data.prompts`、`data.is_admin`、`data.platform`（仅 admin：`{view, api_key_configured, prompts}`）。
- `PUT /api/llm/settings` 请求体：`{ "scope": "user"|"platform", "provider": "...", "model": "...", "base_url": "http://.../v1", "temperature": 0.2, "timeout": 120, "max_tokens": 4096, "api_key": "sk-...", "clear_api_key": false, "prompts": { ... } }`。
  - `api_key` 非空=更新该作用域的 key；null/空串=不修改；`clear_api_key=true`=清除该作用域 key（user → `LLM_API_KEY_<username>`，platform → `LLM_API_KEY`）。
  - 安全边界：非 admin 的 `scope=platform` PUT/reveal 一律 403；`reveal` 永不返回他人或平台 key（非 admin 视角）。
- `POST /api/llm/test` 请求体：`{ "scope": "user"|"platform", "base_url": "http://.../v1", "model": "...", "api_key": "sk-...", "timeout": 30 }`；响应：`data = { "ok": true, "latency_ms": 123, "model": "...", "url": "...", "content_preview": "Hi" }`。

- `GET /health` 响应（HTTP 200 表示服务存活；依赖不可达时仍 200 但 `dependencies` 标 unhealthy，便于告警）：
```json
{ "success": true, "data": {
    "status": "ok",
    "version": "1.0.2",
    "dependencies": { "jena": "healthy", "neo4j": "healthy", "postgres": "healthy" }
}, "error": null }
```

---

## 8. 凭据管理（VS9，约定性，无写密接口）

- 外部凭据**不落库**：以本地配置文件（`./secrets/*.json`，`chmod 600`）或环境变量管理；引用以 `${ENV_NAME}` 形式出现在连接配置中。凭据实体**只存 `secret_ref` 间接引用**（指向 env 变量名或本地加密文件路径），**绝不在本体/配置里出现明文值**（P-03 借鉴补丁：把"口头约定"落成结构化约束）。
- **不提供**任何返回凭据明文的接口。仅提供：
  - `GET /api/credentials/status` → `data = { "configured": ["CRM_CLIENT_ID","CRM_CLIENT_SECRET"], "missing": [] }`（仅列引用名，不列值）。

---

## 9. 日志（新增）

| 方法 | 路径 | 说明 | 关键参数 / 请求体 |
|---|---|---|---|
| GET | `/api/logs` | 后端结构化日志（JSON 行），默认返回最近 2 天，按时间从新到旧排列 | query=`days`(1-7, 默认 2), `limit`(1-10000, 默认 2000) |
| POST | `/api/client-logs` | 前端错误/操作日志上报，统一落入后端日志文件 | body=`{ "level": "error", "message": "...", "stack?": "...", "url?": "...", "user_agent?": "..." }` |

- 日志文件位于 `backend/logs/app-YYYY-MM-DD.log`，保留策略：仅保留最近 2 天，进程启动时自动清理过期文件。
- 前端同时维护本地操作日志（`localStorage`），保留 2 天；错误级别日志会自动上报到 `/api/client-logs`。

---

## 11. 对外 MCP 工具（挂载 `/mcp`，非 REST）

由本体 Schema **自动生成**，供外部智能体平台注册调用。

### 11.1 端点与传输（双传输并存，2026-10-28 修复）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/mcp/{project_id}` | **Streamable HTTP（推荐）**：单端点 JSON-RPC；`initialize` 响应头带 `Mcp-Session-Id`，协议版本按客户端声明协商（`2025-06-18` → 回 `2025-06-18`）；普通请求可直回 `application/json`，流式时回 `text/event-stream` |
| GET | `/mcp/{project_id}` | 带 `Mcp-Session-Id` 头 → 打开会话 SSE 流（服务端→客户端事件）；**无 session 头**且 `Accept` 不含 `text/event-stream` → **405** `{ "error": "METHOD_NOT_ALLOWED" }` |
| DELETE | `/mcp/{project_id}` | 显式终止会话 |
| GET | `/mcp/{project_id}` | **SSE 兼容路径（2024-11-05，旧客户端）**：`Accept: text/event-stream` 且无 session 头，返回 `event: endpoint` + `data: /mcp/{pid}/messages/?session_id=…` |
| POST | `/mcp/{project_id}/messages/` | SSE 兼容路径消息端点（JSON-RPC 客户端→服务端；**响应在 SSE 流上返回**，本端点仅 202） |
| GET | `/mcp/status` | 全局/单项目状态：`transports: ["streamable-http","sse"]`、`protocol_versions: ["2025-06-18","2025-03-26","2024-11-05"]`、`published_ontologies`、token 状态（`?project_id=` 查单项目） |

- **接入鉴权（P0-2）**：`/mcp/{project_id}` 所有请求须带 `Authorization: Bearer <token>`（或 `?token=`）；缺失/无效 → HTTP 401 `{ "error": "UNAUTHORIZED" }`；未发布项目 → HTTP 404 `{ "error": "NOT_PUBLISHED" }`，且不出现在 `/mcp/status`（不再"连接即注册"）。token 经 §5.2 `POST /api/mcp/server/token` 生成。
- **会话治理（P0-2）**：Streamable 会话空闲超时 30 分钟（过期后旧 `Mcp-Session-Id` 得 404，客户端重走 `initialize`）；内存驻留项目端点上限 100、空闲 30 分钟回收——**发布态以磁盘为准**（`mcp_published.json`，重启自动恢复），回收无副作用。

### 11.2 工具（随切片递增，当前 14 个，完整契约见 §11.4 与 `mcp_server.TOOLS_CONTRACT`）

| 工具名 | 输入 | 输出语义 |
|---|---|---|
| `ontology_query` | `{ "ontology_id": "本体名称或 uuid（可选）", "query": "对象 id/名称子串（可选）" }` | **`ontology_id` 留空 → 返回已发布本体清单** `{ published, count, ontologies: [{ontology_id, name, object_count}], hint }`（P2-①）；否则按名称/ID 解析后返回本体结构摘要（对象列表 + 属性/关系计数） |
| `inference_trace` | `{ "ontology_id": "本体名称或 uuid" }` | OWL2-RL 风格推理链路 steps（同 §4 inference） |
| `instance_get` | `{ "ontology_id": "本体名称或 uuid", "object_type": "obj_x（可选）", "instance_id": "（可选）", "key_value": "业务主键值（可选）", "limit": 50, "offset": 0, "fields": "attr1,attr2"（可选，逗号分隔字符串或数组） }` | 实例读取（P1-4）：**limit 默认 50/上限 200**、offset 翻页、fields 属性白名单投影（**字符串优先**，与 stdio bridge 一致；数组仍兼容）；**`key_value` 按对象业务主键（stable_key）值精确定位**（2026-12-14 §94：替代为找单条而全量翻页）；返回 `{ ontology_id, total, offset, limit, has_more, count, instances }`，截断且未过滤时附 `hint`（提示可用 `key_value` 定位） |
| `instance_upsert`(2026-12-14, §94) | `{ "ontology_id": "本体名称或 uuid", "object_type": "对象 id 或名称（必填）", "items": [ {属性 id: 值, ...}, ... ]（≤500 条）, "replace": false, "dry_run": false, "reason": "（可选）" }` | **按业务主键（stable_key）批量新增/更新实例（side_effect=true）**，`trigger_source=mcp`：命中 stable_key→合并更新（保留未携带字段+原 record id；`replace=true` 整体替换）、未命中→新增、缺主键值→skipped；**返回逐行 `op=update/create/skipped` 摘要＋变更字段，不返回全量实例**（防上下文溢出，根治"刷新基线须全量拉取"）；`dry_run=true` 仅试算不落库；写入后命中的能力结果标记 stale（可经 `capability_call` 重算）；仅上传型实例可写（源连接型被跳过）；对象未定义 stable_key → `NO_STABLE_KEY` |
| `action_invoke`(VS8, V2-13) | `{ "action_id": "uuid", "confirmation_token": "uuid"?, "input": "JSON 对象字符串（触发执行时）", "dry_run": false }` | **触发/确认执行 Action（side_effect=true）**，`trigger_source=mcp`：传 `input` 按 risk_level 分流（low 门通过自动回写；medium AI 三条件评估通过自动、否则返回 `confirmation_token` 升级人工；high 返回 `confirmation_token` 待确认）；传 `confirmation_token` 确认回写（签核标识=`mcp`+时间戳）；`dry_run=true` 仅预览；失败场景可经 REST `.../logs/{log_id}/replay` 重放 |
| `term_lookup`(M1-A) | `{ "term": "词条/同义词", "value": "键值（可选）", "dry_run": false, "confirm_cost": false }` | 数据字典解析＋多系统联邦并行查询（来源标记/未覆盖显式/冲突并存）；`dry_run=true` 仅返回成本预估、确认前零外呼 |
| `capability_call`(M1-B) | `{ "capability": "能力 name 或 id", "instance_id": "record_id", "dry_run": false, "inputs": {...} }` | 执行**已发布(active)**能力并返回四要素溯源（能力版本＋输入实例＋输入属性原值＋lookup 命中 record_id/编码/原始值）；`inputs`（M1-E）接收联邦读结果为临时输入覆盖，**不落库**，返回 `input_overrides/data_gaps/inputs_persisted=false`；`capability` 留空返回已发布能力清单；`dry_run=true` 不写回；draft 调用 `FORBIDDEN_DRAFT`(403) |

> MCP 工具的输入/输出 schema 由本体自动生成，不在此 REST 文档约束范围内，但须与 `mcp_server` 模块实现一致。

### 11.3 错误语义（P1-5）

业务错误一律走 MCP `isError=true`（JSON-RPC 层面调用仍为 200，但结果标记失败），文本格式 `"CODE: message"`：

```json
{ "jsonrpc": "2.0", "id": 3, "result": { "isError": true,
    "content": [ { "type": "text", "text": "NOT_PUBLISHED: 本体 1f2e...（维保服务产品成本模型B）未发布。本项目已发布本体：1f2e...（维保服务产品成本模型）。请先在 MCP 接入页发布，或改用上述已发布本体。" } ] } }
```

**ontology_id 名称解析（P0-1，2026-10-28）**：三个本体工具（`ontology_query`/`inference_trace`/`instance_get`）的 `ontology_id` 同时接受**本体名称**与**32 位 ID**（名称做去首尾空格+小写归一匹配）；解析顺序=先 ID 精确、再名称，都失败 → `NOT_FOUND`（附本项目本体清单），解析成功但未发布 → `NOT_PUBLISHED`（附已发布本体清单）。两码语义严格区分：**NOT_FOUND=没有这个本体/名称，NOT_PUBLISHED=本体存在但未发布**。

错误码表（HTTP 层的 401/404 见 §11.1；工具层错误码如下）：

| 码 | 含义 |
|---|---|
| `NOT_FOUND` | 本体 / Action 不存在（名称与 ID 均解析失败；文案附本项目本体清单，P0-1） |
| `NOT_PUBLISHED` | 本体存在但未发布（工具层统一拒绝，P0-3；文案附已发布本体清单，P0-2） |
| `AMBIGUOUS` | 歧义输入（预留） |
| `UNAUTHORIZED` | 无 token 或无效（HTTP 层 401） |
| `INVALID_ARGUMENT` | 参数非法（预留） |
| `TOO_LARGE` | 响应过大（预留） |
| `TERM_NOT_FOUND` | 数据字典无匹配词条（不猜测，M1-A） |
| `FEDERATED_QUERY_FAILED` | 词条覆盖的全部外部系统查询失败（M1-A） |
| `CAPABILITY_FAILED` | 能力不存在/未发布/实例不匹配等执行失败，文本附 `http_status`（M1-B） |
| `NO_STABLE_KEY` | 对象未定义业务主键（stable_key），无法按键 upsert（instance_upsert，§94） |

### 11.4 工具契约（P-02 借鉴补丁）
每个自动生成工具附带读写/前置后置/副作用契约，供外部 Agent 静态判断是否会改动数据，降低误调风险（完整版见 `docs/mcp_tools_contract.yaml` 与 `mcp_server.TOOLS_CONTRACT`）：

| 工具名 | reads | writes | side_effect | 关键 precondition |
|---|---|---|---|---|
| `ontology_query` | 本体TBox, 实例ABox | — | false | 本体已加载且非空 |
| `inference_trace` | 推理结论, 推导路径 | — | false | 已执行过推理快照 |
| `instance_get` | 实例ABox | — | false | 实例存在 |
| `instance_upsert`(§94) | 实例ABox, 本体TBox（stable_key/属性/校验） | 实例ABox（按 stable_key 合并更新/新增）, 实例变更审计, 能力结果 stale 标记 | **true** | 本体已发布 + 对象已定义 stable_key + items 非空≤500 + 仅上传型实例 |
| `action_invoke`(VS8) | Action定义, 目标外部系统 | 外部系统, 本地执行日志 | **true** | Action 已定义 + 已人工确认 |
| `term_lookup`(M1-A) | 数据字典, 外部系统（并行只读） | — | false | 字典存在可用词条 |
| `capability_call`(M1-B) | 能力注册表, 实例ABox, 联邦读临时输入 inputs（不落库） | 实例ABox（output_attribute + `__capability__` 元数据，dry_run 不写；inputs 不写入） | **true** | 能力 active + 实例存在且对象类型一致 |

---

## 12. 与垂直切片（VS0–VS10）映射
| 切片 | 涉及端点 |
|---|---|
| VS0 运行基座 | `/health`、系统模块、compose |
| VS1 建模闭环 | §2 全部 |
| VS2 推理校验 | `/api/ontologies/{id}/validate`、§4 inference |
| VS3 归化 | §3 全部 |
| VS4 可视化 | §4 graph/inference |
| VS5 模板 | §11 /api/templates |
| VS6 MCP Server | §11 + `/api/mcp/server/*` |
| VS7 外部接入 | §5 连接配置 + `/read` |
| VS8 Action | §6 全部 |
| VS9 凭据 | §8 |
| VS10 集成 | 全量串联 |

---

## 13. 模板管理（VS5）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/templates` | 模板列表（支持 `industry`、`tag` 过滤，分页） |
| GET | `/api/templates/{id}` | 读取模板 |
| POST | `/api/templates` | 创建模板 |
| PUT | `/api/templates/{id}` | 更新模板 |
| DELETE | `/api/templates/{id}` | 删除模板 |
| POST | `/api/templates/{id}/instantiate` | 基于模板创建本体（复用 §2 create 校验） |
| POST | `/api/templates/preview-external` | 加载外部 LinkML 模板并返回结构预览（V2-19） |
| POST | `/api/templates/instantiate-external` | 外部 LinkML 模板一键实例化为本地可编辑本体（V2-19） |

- 请求体/响应体与 §2 本体结构一致，模板字段：`name`、`description`、`industry`、`tags`、`model`（即 `OntologyCreate`）。
- 内置模板（可覆盖更新）：`tpl_customer_basic`（基础客户-联系人-订单）、`tpl_product_catalog`（品类-SPU）、`tpl_order_sample`（订单履约示例（约束示范）：订单+客户两对象，覆盖 pattern/enum/min/max/长度区间全部约束类型，供新手一键复用后修改，GAP-04 2026-11-18）。
- **V2-19 外部 LinkML 模板网络加载**：
  - `POST /api/templates/preview-external` 请求体：`{ "url": "https://example.com/supply-chain.yaml" }`（仅 http/https，禁止 file:// 等本地协议）。响应：`{ name, description, object_count, objects:[{ id, name, business_definition, stable_key, attributes:[{ id, name, data_type, required, constraints }], relations:[{ id, name, target_object, cardinality }] }], license }`；`license` 为模板中的许可声明（`license`/`license_text`/`license_url`）并入描述。
  - `POST /api/templates/instantiate-external` 请求体：`{ "url": "...", "name": "可选覆盖本体名" }`。复用 §2 create 校验在平台 `draft` 态创建本地可编辑本体，返回 201 与本体信封（同 §2）。
  - 错误映射（HTTP 状态）：恶意协议 `file://`→**400** `UNSAFE_SCHEME`；内容超过 5MiB→**413** `TOO_LARGE`；请求超时（10s）→**408** `TIMEOUT`；网络不可达→**502** `NETWORK`（前端提示「网络不可达」，本地模板库与表单建模仍可用）；LinkML YAML 非法/结构非法（缺 `classes`、翻译后结构校验不通过）→**422** `MALFORMED`（指出结构问题，不生成半成品本体）。
  - 模板采用 LinkML 子集：顶层 `classes`（类→对象）、类内 `slots`/`attributes`（属性，`range` 映射平台 `data_type`，`required`/`identifier`、`pattern`/`min_length`/`max_length`/`minimum`/`maximum`/`enum` 即约束）、`license` 等许可声明；attr `range` 指向其他类 → 平台 `many_to_one` 关系。
  - registry 挂载点（`registry_key`）为预留扩展，当前仅支持 `url`。

---

## 14. 用户友好建模/逆向生成
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/ontologies/from-text` | 自然语言描述 → 生成本体草稿（201） |
| POST | `/api/ontologies/from-excel` | 上传 CSV/Excel 数据表（宽数据表/长表属性清单/B0 三 sheet 自动识别）→ 生成本体草稿（201）；可选 form 参数 `name` 覆盖本体名（缺省：宽表取文件名主干） |
| POST | `/api/ontologies/from-doc` | 上传 PRD/Word/Excel/PDF/文本 → 异步解析抽取本体（202 返回 job_id）；多文档增量建模（2026-11-19）：支持 `files` 多文件，可选 form 字段 `ontology_id` 指定**合并目标草稿**（未指定=新建独立草稿；指定→202 附 `merge_target_id`，job 记录带 `merge_target_id/merge_target_name`，retry 沿用目标、目标已删则退化普通解析） |
| GET | `/api/ontologies/jobs/{job_id}` | 查询异步解析任务状态（GAP-11：含 status/stage/progress/kind/file_names/draft_id/error） |
| GET | `/api/ontologies/jobs` | GAP-11：当前项目任务列表（created_at 倒序，信封 `{items,total,page,page_size}`；须先于 `GET /{ontology_id}` 通配注册防吞路由） |
| POST | `/api/ontologies/jobs/{job_id}/cancel` | GAP-11：取消任务（仅 `pending/running`，协作式置事件，worker 下一检查点退出；终态→409） |
| POST | `/api/ontologies/jobs/{job_id}/retry` | GAP-11：重试任务（仅 `error/cancelled`，复用原上传参数**新建 job**，202 返回 `{job_id,status,retried_from}`；原参数缺失→409） |
| POST | `/api/ontologies/{id}/publish` | 将 `draft` 状态本体发布为 `active` |
| POST | `/api/ontologies/{id}/draft-diff` | GAP-09：生成结果（来源草稿）vs 当前模型（本本体）结构化差异，只读（见下「差异审核」） |
| POST | `/api/ontologies/{id}/adopt-changes` | GAP-09：把差异审核中勾选的变更合并进本本体（仅 `draft` 可直编；`active`→409 走变更提案） |

- 所有逆向生成结果默认先为 `status=draft`，可编辑后发布；发布时调用翻译器写入 Jena。
- **差异审核（GAP-09，2026-11-19）**：
  - `POST /api/ontologies/{id}/draft-diff` 请求体 `{source_draft_id}`：来源必须是**草稿**（AI/文档/表格生成未发布），目标（`{id}`）任意状态（只读对比）。响应 `data = {target:{id,name,status,version,object_count}, source:{id,name,status,draft_source,generation_mode,object_count}, diff:{compatible, version_bump, changes[]}, change_count}`；`changes[]` 为 `schemadiff.diff_ontology` 输出（18 类 kind：对象增删/主键与父级变更/属性增删/类型与必填/约束 enum/pattern/minimum/maximum/关系增删改/本体级约束与函数增删改），每项含 `compatible` 与 `index`（供逐项采纳）。错误：目标/来源不存在 404 `NOT_FOUND`；来源非草稿 422 `VALIDATION_ERROR`。
  - **多文档增量建模对齐（2026-11-19）**：`DraftDiffRequest`/`AdoptChangesRequest` 均带 `align: bool = True`——采纳前先做**确定性对齐**（新模块 `backend/draft_align.py`，复用 GAP-09 同一 `_diff_models()` 口径，保证 diff 与 adopt 变更序号一致）。三通道：① 名称归一化（NFKC/去空白/casefold）精确匹配；② 数据字典同义词（词条 `object_type` 绑定目标对象且导入名命中 `synonyms`；字典未维护自动落到 ①+③）；③ 相似度（复用 `dictionary._similarity`：包含度 0.75+0.25×len 比 / `SequenceMatcher.ratio()`，阈值 0.85；top1−top2<0.1 判**歧义不对齐不猜测**）。属性 ID 映射后同步重映射对象 `stable_key`（避免假 `stable_key_changed`）；关系按（名称, 目标对象）对齐并改写端点 `target_object`。diff 响应附 `alignment` 明细与 `aligned_count`；采纳后 method=semantic 且名称不同的对象对自动**沉淀数据字典同义词**（`promote_synonym`/`create_term`，失败不阻断；采纳审计/响应带 `aligned_count`/`synonyms_recorded`）。对齐主语是目标本体自身，数据字典是建模过程的沉淀物而非前置条件（互哺闭环）。
  - `POST /api/ontologies/{id}/adopt-changes` 请求体 `{source_draft_id, adopt, note?}`：`adopt` 为 `changes[].index` 整数数组或 `"all"`（一键采纳全部）。端点先对当前目标/源**重新 diff** 再按 index 逐项应用（**index 只对应当前目标状态**——分批采纳须先重新 `draft-diff` 取新 index；越界 index 422 并附 `details.count`）；应用幂等（已生效项计入 `data.skipped`）；约束级变更按 `constraint_key` 字段精确同步（枚举增补不动 minimum）。合并结果与 PUT 编辑同一门：`blocking_violations` 不过→422 `VALIDATION_ERROR` 不写入。响应 `data = {…更新后本体, adopted, skipped, source_id, note}`。错误：目标非草稿 409 `PUBLISHED_IMMUTABLE`（已发布本体须走 changesets 变更提案）；来源非草稿/来源=目标/无效 index 422 `VALIDATION_ERROR`。
  - 审计动作 `ontology_adopt_changes`（before/after 模型视图＋`source_id/adopted/skipped/note`）；前端：生成成功后自动弹「草稿差异审核」层（兼容项默认勾选、不兼容项需显式勾选）＋详情面板「差异审核」按钮，可勾选「采纳后删除生成草稿」。
- `POST /api/ontologies/from-text` 请求体可选 `max_tokens`（整数 ≥1）：LLM 生成最大 token 数，缺省用 LLM 设置中的 `max_tokens`。**不要传小值**：思考型模型（如 qwen3.8-27b）的 reasoning tokens 计入 completion_tokens，小值会被推理过程吃光导致正文为空。
- LLM 生成失败（不可达/正文为空/JSON 非法）时自动回退确定性模板，草稿仍正常返回，但记录带 `generation_mode` 字段：`"llm"`=模型真实产出，`"fallback"`=确定性兜底（`from-text` 与 `from-doc` 均适用）；前端对 `fallback` 结果有显式「模板兜底」标识，勿将兜底结果当 AI 产出。
- `POST /api/ontologies/from-excel` 三种格式自动识别（GAP-04，2026-11-18）：**① 宽数据表（最常用）**——首行为列名（列=属性）、其余为数据行，生成**单对象**草稿；`data_type`（string/integer/float/boolean/date）、`required`（样本全填充）、稳定主键（列名含 id/编号/编码/code/identifier/单号 关键词 → 首个 string 列 → 首列）、约束（数值 min/max、字符串长度区间、低基数≤8 且重复 → enum，主键列不推断枚举）全部由样本自动推断（最多取前 500 行样本），仅表头无数据行时退化为骨架草稿（各列 string/非必填/无约束）；重复列名属性 id 自动加 `_1` 后缀。**② 长表（属性清单）**——表头显式含 对象/对象名/object 列，一行一属性、可多对象；**③ B0 三 sheet 模板**。
- 长表约束列（**均可选**，缺列=无约束）：属性表支持 `min_length` / `max_length` / `pattern` / `minimum` / `maximum` / `enum` 六个约束列（中文列名"最小长度/最大长度/正则/最小值/最大值/枚举"亦可）；`enum` 逗号分隔，数值属性的枚举项可为数字（类型跟随 data_type，同 §2.1）；数字列解析失败时**忽略该列**而非报错（宽容导入）。
- `from-doc` 解析异常时返回 `error` 状态；LLM 不可达时启用确定性 fallback 生成最小可用本体。
- **GAP-11 任务生命周期（2026-11-19）**：job 记录字段 `status`（`pending→running→done/error/cancelled`）、`stage`（人话阶段：排队中/解析文档/LLM 抽取/业务校验/保存草稿/完成/执行失败/已取消）、`progress`（0-100 整数）、`kind`（`from-doc`）、`file_names`、`draft_id`（完成后可据此查草稿本体）、`error`、`created_at/updated_at`、`retried_from`（重试来源 job）。取消为**协作式**：cancel 仅置事件＋置状态，进行中的 LLM 调用无法被杀，worker 在下一检查点（阶段切换/分段循环）自行退出并落 `cancelled`；任务状态存于**进程内存**（重启即失，前端对后端已不存在的任务标记「记录已丢失」并恢复操作）。前端左下任务面板 2s 轮询 `GET /jobs` 整表刷新；`?api=` URL 参数可显式指定后端基址（开发/冒烟沙箱）。

---

## 15. 状态与待补
- **VS0–VS10 端点已全部实现**。VS10 为 P0 集成验收切片（建模→SHACL→发布 MCP→外部 Agent SSE 查询→外部 MCP 读取归化→人工审核入库→Action dry-run/确认回写/幂等防重），**已验收通过**：e2e `backend/tests/test_vs10_e2e.py` 5/5 + 全量 72/72 全绿，报告见 `docs/VS10-集成验收报告.md`。
- 用户友好建模/逆向生成见 §14。
- 待增强：Fuseki 远程推理开关、SHACL 在 Jena 侧执行、MCP stdio transport 完整 JSON-RPC。
- Action 回写健壮性（指数退避重试 + 按端点熔断）已完成（2026-10-23，见 §6.2 与 TASK_CHECKPOINT §19；`test_action_resilience.py` 7/7）。
- V2 切片进展：**VS2-00 ✅**、**M1-A（§17 字典/联邦查询）✅**、**M1-B（§18 能力层/公式引擎）✅**、**M1-C（§19 显式业务主键）✅**、**M1-E（§20 里程碑退出 / TCE2E-01 全链）✅**（均为 2026-11-09~10 交付，验收脚本见各章节）、**M2-A（§21 登录鉴权与 RBAC）✅**（2026-11-11，验收 67/67）。
- 2026-11-11 hotfix：按 `hotfix/hotfix.md` 完成 HF-01~HF-07（实例更新校验/审计、RDF 增量同步、复合唯一与 lookup 回退、失效通知、`ontology_id` 过滤、字符串/日期内置、声明式聚合分组），详见 §22；`scripts/verify_hotfix_hf01_hf07.py` PASS=47/FAIL=0，L5/M1/M2-A 回归全绿。该修复**不是 V2 里程碑切片**，M2 未退出。
- 待补（M2-A 登记）：§3 responseExample 中曾把响应分页字段写作 `pageSize`，与全平台 `list_payload` 的 snake_case `page_size` 不一致，后续统一修正文档（代码不改名）；跨进程直连 REST 的回归脚本在启用鉴权的部署上需携带 Bearer token。

## 16. 项目管理（projects）

### 16.1 项目记录数据结构
```json
{
  "id": "e9a3067a…767f",
  "name": "L6采购计划",
  "description": "可选",
  "status": "active",            // active | archived（历史数据无该字段时按 active 处理）
  "archive_info": null,          // 归档后为归档元信息，active 时为 null
  "created_at": "2026-10-01T00:00:00+00:00",
  "updated_at": "2026-10-01T00:00:00+00:00"
}
```
`archive_info`（仅 status=archived 时有值）：
```json
{
  "path": "…/data/archives/<project_id>.zip",
  "archived_at": "…",
  "original_size": 238070,
  "archive_size": 96213,
  "ontology_count": 1,
  "instance_count": 42,
  "ontology_index": [ { "id": "…", "name": "客户本体", "status": "active", "version": "1", "created_at": "…", "updated_at": "…" } ]
}
```

### 16.2 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/projects` | 新建项目，201；body `{name, description?, department?}` |
| GET | `/api/projects` | 项目列表（分页）；`?with_stats=true` 见下；`?department=` 按所属部门精确过滤；`data.default_project` 见下（GAP-07） |
| GET | `/api/projects/{project_id}` | 项目详情 |
| PUT | `/api/projects/{project_id}` | 更新 `name`/`description`/`department`（**status 只允许经 archive/restore 变更**）；`department` 传空串视为 `默认部门` |
| DELETE | `/api/projects/{project_id}` | 删除项目；级联：MCP 发布态下线（尽力而为）+ 数据目录 + 归档包；`default`/`_shared` 返回 403 |
| POST | `/api/projects/{project_id}/archive` | **归档**：重数据（本体/实例/候选/动作/TTL 快照）整目录压缩到 `data/archives/<id>.zip`（先写包并校验完整性，再删原目录），meta 仅保留 `status=archived` + `archive_info`（本体索引/计数/大小）；归档前自动下线 MCP；已归档再归档返回 400 |
| POST | `/api/projects/{project_id}/restore` | **恢复**：解压归档包回 `projects/<id>/`（防 zip-slip 路径校验），删除归档包，`status` 置回 `active`；非归档状态返回 400，归档包缺失返回 404 |
| POST | `/api/projects/{project_id}/promote-to-shared?ontology_id=` | MVP noop 提示（共享库下版本开放） |

`GET /api/projects?with_stats=true`（首页总览用）：每个 item 额外附带
```json
{
  "stats": { "ontology_count": 1, "instance_count": 42, "data_size": 238070, "size_kind": "dir|archive" },
  "mcp_published": true
}
```
归档项目的 `stats` 直接读 `archive_info`（`size_kind=archive`，`data_size` 为压缩包大小），不解压。

`data.default_project`（GAP-07）：当前身份默认项目 = 最近使用且仍可读的项目 ID，无则 `null`。「可读」= 通过 V2-06 租户判定且项目真实存在（已删除的最近项目自动失效）。最近使用记录由任意显式传 `project_id` 的请求刷新（仅值变化时写盘）。前端用途：本地无 `op_currentProject` 记录时（新设备/清缓存）优先选中 `default_project` 实现上下文续接，其次退回列表第一项。

> 归档语义（用户定义）：只保留索引——项目仍出现在项目列表/首页（名称、ID、本体清单与计数），但本体定义、实例等重数据以压缩方式存放；Jena/Neo4j 远端数据**不在**本次归档范围（避免恢复失败造成不可逆丢失，列入待增强）。

**所属部门（department）**：项目的顶层业务隔离维度（部门 ⊃ 项目 ⊃ 本体）。`department` 缺省为 `默认部门`；历史数据无该字段时读取/过滤一律按 `默认部门` 处理（无需迁移）。前端顶栏「所属部门」选择器选中某部门后，项目下拉、首页项目管理表与统计卡片均只显示该部门的项目；项目列表接口可用 `?department=<部门名>` 精确过滤。

> 与第 17 节**部门空间（namespace）**的关系：namespace 是项目内的可选本体分组（进阶能力），department 是项目归属的部门。前端 UI 作用域自 2026-10-27 起统一为「部门 → 项目」两级（顶栏不再提供空间选择器，避免与部门维度混淆）；namespace 数据与 API 保留，供程序化调用或将来产品重新启用项目内多分组。

## 17. 部门空间（namespaces）

空间是**项目内**的本体分组：本体按 `namespace` 字段归属空间（缺省继承 `project_id` 即默认空间）。存储为 `data/projects/<project_id>/namespaces.json`，随项目归档/删除级联处理。

约定：
- 默认空间 `id == project_id`，不可删除、不可重命名；
- 空间 ID 创建后**不可变**（PUT 仅更新显示名/描述）；ID 格式 `^[A-Za-z][A-Za-z0-9_-]{0,63}$`，缺省自动生成 `ns_xxxxxxxx`；
- 非空空间（仍含本体）删除返回 409 `NAMESPACE_NOT_EMPTY`；
- 列表自动回填"有本体但注册表缺失"的空间（兼容旧数据，`derived=true`）。

### 17.1 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/namespaces` | 空间列表（分页，默认 pageSize=100）；item 见下 |
| POST | `/api/namespaces` | 新建空间，201；body `{id?, name, description?}`；冲突 409 `NAMESPACE_CONFLICT`，非法 ID 400 `NAMESPACE_INVALID_ID` |
| PUT | `/api/namespaces/{ns_id}` | 更新 `name`/`description`；默认空间 409 `NAMESPACE_DEFAULT_PROTECTED`，不存在 404 |
| DELETE | `/api/namespaces/{ns_id}` | 删除空间；默认空间 409，非空 409（`details.ontology_count`），不存在 404 |

列表 item 结构：
```json
{
  "id": "sales",
  "name": "销售部",
  "description": "CRM 域",
  "ontology_count": 3,
  "is_default": false,
  "derived": false,
  "created_at": "2026-10-22T08:50:00+00:00"
}
```

前端入口：已移除（2026-10-27 起前端不再提供空间选择器/管理卡片，UI 作用域统一为「部门 → 项目」，避免与部门维度混淆）。本节 API 完整保留，供程序化调用；若产品后续重新启用项目内多分组，可基于这些端点恢复 UI。

---

## 18. 能力层（capabilities，V2 / M1-B）

能力 = 绑定某 `object_type` 的**派生公式**（`kind=derive` × `implementation=expression`，本切片仅实现该单元格）。注册表按项目存 `data/projects/<project_id>/capabilities.json`；前端入口为左侧「能力」页；MCP 侧工具见 §11.2 `capability_call`。

### 18.1 端点（统一信封；`project_id` 走公共参数）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/capabilities` | 列表；过滤 `status`(draft/active/deprecated)、`object_type`、`q`；`data={items,total,page,page_size}` |
| POST | `/api/capabilities` | 新建（201），状态 `draft`、版本 `1.0.0`；`name` 项目内唯一且须匹配 `^[a-z][a-z0-9_]*$` |
| GET/PUT/DELETE | `/api/capabilities/{cap_id}` | 详情 / 局部更新 / 删除（**200 信封** `{deleted: cap_id}`；有依赖方 422） |
| POST/GET | `/api/capabilities/{cap_id}/validate` | 定义期校验（不落库）；可传 `?draft_expression=`，返回 `{valid, issues, refs, attr_refs}` |
| POST | `/api/capabilities/{cap_id}/publish` | 发布为 `active`，解析并锁定引用版本 |
| GET | `/api/capabilities/{cap_id}/versions` | 版本历史（新版在前，含表达式快照与发布时间） |
| GET | `/api/capabilities/{cap_id}/dependents` | 引用该能力的其他能力（含锁定版本） |
| POST | `/api/capabilities/{cap_id}/execute` | 单实例执行；body `{instance_id, channel?, trigger_source?, dry_run?, inputs?}` |
| POST | `/api/capabilities/{cap_id}/execute-batch` | 批量执行；body `{instance_ids?|limit/offset, channel?, trigger_source?, dry_run?, federated?, cost_confirmed?, idempotency_key?}` |

`dry_run=true` 只返回计算值，**不写回实例**；非 dry_run 写回 `output_attribute` 与 `__capability__` 元数据（`capability_id/name/version`、`executed_at`、`execution_channel`、`trigger_source`、`source_instance_id`、`execution_status`、`value`、`error_*`、`trace`、`input_overrides`、`data_gaps`、`inputs_persisted`），**源字段不覆盖**。

`execute-batch`（HF-11，2026-11-16 大批量加固）：
- **分块调度**：未传 `instance_ids` 时按 `filters`（项目 + 本体）取**全部**匹配实例（不再受 `limit=1000` 截断，避免大批量只跑前 1000 行永远执行不全）；服务端按 250 行/块内部调度，逐块执行并批量写回。`limit`/`offset` 仍用于显式分页（`offset` 为起点；`limit` 为期望返回上限）。
- **批量写回**：非 dry_run 时写回聚合为「一次读 + 一次写」（`InstanceStore.update_many`），消除逐实例全量重写的 O(n²) IO；写回内容同单实例（`output_attribute` + `__capability__` 元数据，源字段不覆盖）。
- **幂等键**：可选 `idempotency_key`（≤128 字符）。同一 `project_id:cap_id:key` 在 3600s 窗口内重复请求视为客户端超时重发，直接返回 `{ "idempotent": true, "idempotency_key": "...", "message": "..." }` 且**不重复调度**（防并发互锁写回）。窗口过期后自动清理，键可复用。
- **写回重试**：底层 jsonl 写回用临时文件 + `os.replace`，Windows 瞬时文件锁（WinError 5）自动退避重试（3 次）后成功；末次仍失败才上抛。

**`inputs`（M1-E / TCE2E-01，联邦读临时输入）**：外部 Agent 把 `term_lookup` 合并结果（如 PN/库存量/需求量）作为 `inputs` 传入，与本地实例字段合并后仅参与本次计算；**不落地为实例内容**（写回基于原始实例，只写结果属性与元数据）。响应附带：
- `input_overrides`：本次覆盖的属性名与原值（溯源用）；
- `data_gaps`：值为 `null` 的覆盖键（数据缺口显式标注，供降级回答）；
- `input_source = "federated_read_override"`、`inputs_persisted = false`。

公式可用 `if(this.stock_qty == null, null, ...)` 显式守卫，在外部系统缺失时返回 `null` 而非错误提前期。REST 与 MCP `capability_call` 同口径。

### 18.2 表达式（opl-expr/v1）

多行顺序绑定 `name = expr`，最后一行为返回值；支持数字/字符串/布尔/`null`/字典字面量、`this.<attr>`（实例属性）、`+ - * / %`、比较、`and/or/not`/三元。白名单函数 = 原有 `if / if_null / coalesce / lookup / ref / abs / round / min / max / str / contains / starts_with` ＋ hotfix 新增 `len / split / regex_match / upper / lower / date_add / date_diff / sum / map / filter / group_by / lookup_first / coalesce_lookup / lookup_all`。**不引入 lambda、数组字面量或任意表达式语法**。

- `lookup(object_type, {attr: value}, attr)`：按维度精确查基线实例；0 命中 `LOOKUP_NOT_FOUND`、多命中 `LOOKUP_AMBIGUOUS`、维度含 null 拒绝（须 `if_null()` 显式守卫）。默认严格模式不变；命中信息写入 `trace.lookups`（既有 6 字段 ＋ `matched_count` / `selection_rule`）。
- **HF-03 显式回退**：`lookup_first(object_type, dims, attr, order_by?, descending?)` 多命中时按优先级取第一条（数值/数字字符串按数值排序，排序前命中数保留在 `matched_count`）；`coalesce_lookup(object_type, attr, dims1, dims2, ...)` 按维度组首个命中即返回，某组多命中仍 `LOOKUP_AMBIGUOUS`，全未命中 `LOOKUP_NOT_FOUND`；`lookup_all(object_type, dims, attr?)` 返回全部命中值，**0 命中返回 `[]` 而非错误**。三者都必须写明调用意图，避免静默取错值。
- **HF-06 字符串/日期**：`len/split/regex_match/upper/lower/date_add/date_diff`；`split()` 分隔符不能为空，字符串函数对非字符串显式 `TYPE_ERROR`。
- **HF-07 声明式聚合**：`sum(list)`、`map(list, field)`、`filter(list, field, value)`、`group_by(list, key_attr, value_attr, 'sum'|'count')`；字段名/聚合名必须是字符串字面量，`group_by` 跳过 `key_attr is None` 的合法空分组。未装配分组由 `lookup_all()` 返回 `[]`，`sum([])=0`。
- `ref('cap_name'[, 'x.y.z'])`：引用其他能力；仅可引用 active 或明确存在的历史版本；发布时锁定被引用方版本（快照，不自动跟随），多级引用按同一锁定链求值。
- **null 传播**：算术遇 null 得 null + 显式计数（`null ≠ 0`），禁止当 0；需当 0 参与合计时用 `if_null(x, 0)` 显式守卫。
- 定义期静态校验：语法/白名单/参数个数/未知标识符/`ref()` 字面量实参/常量除零/自引用；新增内置还校验字段名、排序字段、descending 布尔值、维度组字典字面量与聚合名。失败 422 `VALIDATION_ERROR`（或 `SYNTAX_ERROR`/`CYCLE`）。运行期 `DIV_ZERO`、`MISSING_INPUT_ATTR`、`TYPE_ERROR`、`REF_NOT_RESOLVED` 等只标记**单实例错误**，不中断批次。

### 18.3 版本与引用治理

| 规则 | 行为 |
|---|---|
| 创建 | `draft` v1.0.0，history 留快照 |
| 发布 | `active`，`ref_locks` 锁存被引用方 `cap_id + version + 表达式快照 + hash` |
| active 内容变更 | 自动 `minor+1` 发新版并重新锁引用；history 保留旧版可追溯 |
| 引用目标异常 | `REF_NOT_FOUND` / `REF_NOT_ACTIVE`(draft 422) / `REF_VERSION_NOT_FOUND`(拒绝静默指向最新) / `CYCLE` |
| 删除保护 | 有依赖方 → 422 `HAS_DEPENDENTS` + `details.dependents` 清单 |
| MCP 通道 | 仅 active 可执行；draft → `FORBIDDEN_DRAFT`(403) |

### 18.4 执行响应（四要素溯源）

```json
{ "capability_version": "1.0.0", "instance_id": "obj_x-5", "status": "success", "value": 304.46,
  "trace": { "inputs": [{"attr":"attr_term_factor","value":1.4}],
             "null_inputs": [], "lookups": [{"matched_record_id":"...","matched_code":"SA-001","value":88.74}], "refs": [] } }
```

批量响应另含 `total/success/error/null/duration_ms/items`（`items[].error_code|error_message|trace`）。

### 18.5 验收

`scripts/verify_m1b_capabilities.py`（`--no-mcp` 跳过 SSE 段）：2297 实例 + 33 行 golden，L1 87 项容差 1e-9 零差异；REST/MCP 同口径；PASS=50/FAIL=0/SKIP=1（TP-04-06 源连接型渠道按偏差决策 D2 挂 M4-A）。

---

## 19. 显式业务主键（V2-03 / M1-C）

对象卡片的「业务主键」下拉（选项 = 本对象 string 属性）可覆盖自动推断规则；后端持久化、校验、入库去重与变更影响治理形成闭环。前端建模页入口 `data-tab="modeling"` → `#objectForms` → `.pk-select`，自动规则说明 `.pk-rule` 保留。

### 19.1 模型与校验

| 项 | 语义 |
|---|---|
| `stable_key` | 业务主键属性 id；禁止内部自增 id |
| `stable_key_explicit` | `false`（默认）= 自动推断（第一个 required string → 第一个 string → 第一个属性）；`true` = 用户显式指定 |
| PATCH 传字符串 | 置 `stable_key_explicit=true`；必须是本对象**存在且 data_type=string** 的属性 |
| PATCH 传 null | 清除显式指定，回退自动推断 |
| PATCH 不传 | 保持旧值与旧标记（局部更新语义，兼容既有 PATCH 调用） |
| 非法值 | 422 `VALIDATION_ERROR` + `error.details.violations[]`（悬空属性 / 非 string 属性分别提示原因），**不落库** |

自动推断的历史模板（非 string 主键）仍按原口径可用；加严只作用于 `stable_key_explicit=true` 的对象，避免存量模型被误伤。

### 19.2 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| PATCH | `/api/ontologies/{id}/objects/{object_id}` | 显式指定/清除主键；主键变更时 `data.primary_key_change` 附影响提示 |
| GET | `/api/ontologies/{id}/objects/{object_id}/primary-key/impact` | 影响提示；`?stable_key=` 可预览拟设置值 |
| POST | `/api/ontologies/{id}/objects/{object_id}/primary-key/migrate` | 存量实例主键元数据迁移，body 必须 `{ "confirm": true }` |

`primary_key_change` / impact 响应结构：
`{ object_id, previous_stable_key, current_stable_key, existing_instances, legacy_instances, migration_required, hint }`。

### 19.3 入库匹配 / 去重（TP-03-04）

候选批准落库时，按对象**当前**主键取 `key_value = instance[stable_key]`，写入实例记录元数据 `stable_key` / `stable_key_value`；命中条件 = `(ontology_id, object_type, stable_key, stable_key_value)` 全等（主键值按字符串归一化）。

- 命中 → `update` 既有实例：**保留原 id**、合并 `instance` 字段、刷新 `candidate_id/imported_at/tx_id`，不追加记录。
- 未命中 → `insert` 新记录；同批次内重复主键同样收敛（顺序写入时第二条命中第一条）。
- 主键值为空或对象无主键 → 正常插入，不产生键断裂。
- 无该元数据的历史存量实例**不参与匹配、不被静默改写**。
- 批准响应 `data` 额外含 `inserted` / `dedup_updated` / `stable_key`，便于核对去重效果。

### 19.4 变更影响与显式迁移（EP-03-01）

主键变更时返回影响提示：已有实例数、需迁移的存量数、`migration_required` 与文案；**存量实例 stable_key 不随变更自动改写**（不产生键断裂），新入库实例按新键生效。迁移默认一律 422 `MIGRATION_NOT_CONFIRMED`；`confirm=true` 后只补写实例记录的 `stable_key` / `stable_key_value` / `key_migrated_at` 元数据，不改 `instance` 内容，且缺失新主键值的实例跳过（返回 `updated` / `skipped`）。

### 19.5 并发（EP-03-02）

`JsonStore` 按文件路径共享锁（跨实例），`update_if_unchanged` 在锁内完成 read+compare+write；PATCH 支持 `If-Match: {updated_at}` 乐观头。两个并发请求基于同一旧状态时，先到者 200、后到者 409 `STALE_ONTOLOGY`，最终状态等于成功请求的值，无脏写。临时写文件使用唯一后缀，避免 Windows 同名 `.tmp` 的 `WinError 32`。

### 19.6 验收

`scripts/verify_m1c_primary_key.py`（`--no-ui` 跳过真实 Chromium DOM 段）：真实浏览器校验下拉选项/显式标记/徽标/保存载荷 + REST 全链路（422、PUT/PATCH/null 回退、去重、影响提示、迁移确认、并发 409）；**PASS=33/FAIL=0**。L5 回归 93/93，M1-A 75/75、M1-B 50/50 回归全绿。

---

## 20. M1-E / TCE2E-01 全链（PN 码更换备件，组合 V2-01＋V2-04＋V2-15）

### 20.1 分工边界（INV-3）

需求《V2-功能需求描述》附录 E2E 流规定：**外部 AI 平台（Agent）**负责解析自然语言问题、依次调用平台工具、组装带溯源回答；平台**只做工具提供方**，运行时不参与工具选择/分支决策/参数填充。因此：

| 角色 | 职责 |
|---|---|
| 平台 | `term_lookup`（V2-01 字典＋三系统联邦读）、`capability_call`（V2-04 公式求值）、REST/MCP 开放接口（V2-15）、审计与版本历史 |
| 外部 Agent | 提问解析、把联邦读合并结果组装为 `inputs`、生成自然语言回答与 citations |

平台**不提供** `/api/ask`、`/api/qa`、`/api/chat`、`/api/answer` 编排端点；MCP 工具清单保持 6 个，无回答类工具。验收脚本 `scripts/verify_m1e_e2e.py` 本身扮演外部 Agent 客户端。

### 20.2 全链步骤

1. 用户提问："给 xxx 客户更换一个 PN 码为 xxxxx 的备件，需要多久？"
2. Agent 经 MCP SSE 调 `term_lookup(term="PN码", value="PN-…")` → `status=ok`，返回 `resolution`（输入词→规范术语、匹配方式、置信度）、`systems`（三系统各自字段名覆盖）、`merged[].fields`（每字段 `sources` 来源标记、`present_in`）、`uncovered`、`per_system`。
3. Agent 从合并结果取 `stock_qty` / `pn` / `stock_level`，连同问题中的需求量组装 `inputs`，经 MCP 调 `capability_call(capability="cap_spare_lead_time", instance_id=..., inputs=..., dry_run=true)`。
4. 计算工具返回天数＋四要素溯源（`capability_version`、`instance_id`、`trace.inputs`、`trace.lookups` 的 `matched_record_id`/`matched_code`/`value`）＋ `input_overrides`/`data_gaps`/`inputs_persisted=false`。
5. Agent 组装回答：每个数字附溯源说明（术语解析路径、来源系统、能力版本、基线记录原值），`citations[]` 覆盖 V2-01 / V2-04 / V2-15。
6. 事后经字典审计 `GET /api/dictionary/term-lookup-audit` 与能力版本历史 `GET /api/capabilities/{id}/versions` 核查引用口径。

### 20.3 提前期能力与数据

- 能力 `cap_spare_lead_time`（`kind=derive` / `expression`，active v1.0.0），表达式为**库存判断＋采购提前期公式**：有库存取现货出库天数；现货＋在途不足则取采购天数＋运输天数；`stock_qty` 为 null 时经 `if(..., null, ...)` 显式守卫返回 `null`。
- 本地上传型基线 `obj_spare_lead_time_baseline` 经 `lookup(..., {'attr_pn': this.pn}, attr_*)` 取值（维度/数值列/命中编码写入 trace）。
- 三系统 mock 的异构字段（`PN` / `PN码` / `PN_Num`、`capacity_mw` 等）由 V2-01 字典 field_map 映射为统一属性（`pn`、`stock_qty`、`stock_level`）；`stock_qty` 来源标记指向「水库系统」。
- 联邦读结果只经 `inputs` 参与本次计算，**不落地为实例内容**（V2-08 口径：联邦读内容不持久化为实例血缘）；写回仅写 `output_attribute` 与 `__capability__` 元数据。

### 20.4 降级（EP-E2E-01 / TCEE-01）

水库系统不可用（注入 503）时，`term_lookup` 仍返回 `ok` 并在 `per_system["conn-rsr"]` 显式标 `error`、其余两系统结果保留；Agent 传入 `stock_qty=null` → 计算返回 `value=null` + `data_gaps=["stock_qty"]`。回答必须显式说明缺失系统与数据缺口，**不给出错误提前期**、不用其它数值替代。

### 20.5 验收

`scripts/verify_m1e_e2e.py`：3 mock + 临时 DATA_DIR + 真实 MCP SSE 客户端 + REST 同口径 + 事后审计/版本核查 + INV-3 负向；**PASS=26/FAIL=0**。M1 退出回归：L5 `backend/tests` **93/93**（含 MVP 34 项基线），M1-A **75/75**、M1-B **50/50**（SKIP=1 按 D2 挂 M4-A）、M1-C **33/33** 全绿。

---

## 21. 登录鉴权与 RBAC（V2-05 / M2-A，2026-11-11）

> 平台自本切片起**自身启用鉴权**（§1.3 原先"平台自身不鉴权"的注记已废止）。
> 关键约束：JWT 只携带身份与过期，**权限每次请求实时查库**；`/mcp/*` 沿用项目静态 Bearer token 独立体系（§11.1），不受本过滤器管辖。

### 21.1 会话与凭据

| 项 | 口径 |
|---|---|
| 登录 | `POST /api/auth/login`，body `{username,password}` |
| 主凭据 | `Set-Cookie: op_session=<JWT>; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800`（JS 不接触 token） |
| API 客户端 | `POST /api/auth/login?mode=bearer` 额外返回 `data.token`；请求带 `Authorization: Bearer <token>` |
| HTTPS 部署 | 设 `ONTOLOGY_COOKIE_SECURE=true` 使 Cookie 带 `Secure` |
| 初始管理员 | 首次启动自动创建 `admin`；密码取 `ONTOLOGY_BOOTSTRAP_ADMIN_PASSWORD`，未设置则用系统默认初始密码并置 `must_change_password=true`（2026-11-18 起**不再落盘任何明文密码文件**，旧 `secrets/bootstrap_admin.txt` 方案废弃） |
| 过期/篡改/登出 | 固定 HS256（拒绝 `alg=none`）+ 恒定时间签名比较 + exp/iat/jti 校验；登出把 jti 写入撤销名单 → 401 |
| 改密失效 | JWT claim 带 `pwd_epoch`（密码版本号）；改密/重置成功 `pwd_epoch+1`，此后旧 token 一律 401（不依赖时钟精度；历史无此字段的 token 放行，升级兼容） |

密码 PBKDF2-HMAC-SHA256（`ONTOLOGY_PBKDF2_ITERATIONS` 默认 600000，可用 env 调整）；JWT HS256 仅用标准库实现，无新增第三方依赖（离线安装包友好）。

**默认初始密码与强制改密（2026-11-18）**：新建用户（API 创建 / Excel 导入 / bootstrap admin）未显式指定密码时，统一使用系统默认初始密码（平台级约定口令），并置 `must_change_password=true`；前端 `loadSession()` 硬控——该标记为 true 的会话只显示强制改密面板，不允许进入主应用。改密成功后端**立即重签新会话**（cookie 覆写 / `?mode=bearer` 返回 token），当前操作不被弹回登录页。

### 21.2 全局过滤器与放行清单

`backend/api/auth_middleware.py` 覆盖所有 `/api/*` 与后端页面路径：

- 未登录/会话失效 → `401 UNAUTHORIZED`；权限不足 → `403 FORBIDDEN`（统一信封）；并写 `auth_audit`（`auth_missing`/`auth_invalid`/`permission_denied`）。
- 放行：`OPTIONS` 预检、`/health`、`/api/client-logs`、静态资源（`/`、`/index.html`、`/app.js`、`/styles.css`、`/tutorial/*`、`/assets/*`、`/favicon.ico`）、`/docs`、`/openapi.json`、`/redoc`、`/mcp/*`、`/api/auth/login|logout|sso/config|sso/start`。
- CORS 改为 `allow_credentials=True` + 本机任意端口正则（离线安装器动态端口），外部来源经 `ONTOLOGY_CORS_ORIGINS` 追加；401/403 由过滤器直接回显 CORS 头，避免浏览器读不到正文。
- **测试态豁免**：`ONTOLOGY_AUTH_ENABLED=false` 时过滤器跳过，仅供 L5 基线（`backend/conftest.py`）与 M1 切片回归脚本使用。**默认启用；生产严禁设置该变量**——这是自动化测试开关，不是安全特性。M2-A 验收脚本在启用态用真实 JWT 验证全部测试点。
- **未登录访问页面** → 前端 `/api/auth/me` 返回 401 时只呈现登录页（`#loginOverlay`），主界面 `#appShell`/`#appHeader` 隐藏（自定义 `.op-hidden`，不依赖 Tailwind CDN）。

### 21.3 角色与资源级授权

| 角色 | 默认动作 |
|---|---|
| `admin` | read / write / review / admin |
| `modeler` | read / write |
| `reviewer` | read / review |
| `viewer` | read |

- 动作映射：GET/HEAD → `read`；写方法 → `write`；`/api/ingest/.../approve|reject|revert|batch-*` → `review`；`/api/auth/users|roles|audit` → `admin`。只读/计算型 POST（validate / export / term-lookup / nl-query / preview / connections test|read / actions execute / llm test）白名单归 `read`，避免误伤只读与审核角色。
- 资源键从 query `project_id` 与路径 `/api/projects/{pid}`、`/api/ontologies/{oid}`、`/api/graph/{oid}` 提取（中间件不读 body，避免消费请求流）。
- 授权优先级：**本体级 grant > 项目级 grant > 角色默认**；`level ∈ read|write|review|none`（`none` 为显式拒绝）。未显式授权的资源沿用角色默认，管理员创建用户时应按项目显式收敛。
- 权限矩阵由 `GET /api/auth/me` 返回 `data.permissions.{role,actions,tabs,grants}`，前端据此**显示无权限菜单但禁用＋工具提示所需权限**（GAP-10，2026-11-19：原为直接隐藏；`tabs` 白名单分档=只读 11 项 home/graph/query/inference/logs/settings/credentials/tutorial/quality/alignment/resources、写 6 项＋审核（ingest/approvals 需 write 或 review）、管理 2 项 users/audit）＋禁用操作按钮；点击被禁用菜单弹原因提示。**服务端每次请求重新判定**，不信任前端矩阵。

### 21.4 端点清单

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| POST | `/api/auth/login` | 放行 | 账号密码登录（Cookie 或 `?mode=bearer`） |
| POST | `/api/auth/logout` | 放行 | 撤销 jti + 清 Cookie |
| POST | `/api/auth/change-password` | 登录 | 修改**本人**密码，body `{old_password,new_password}`（新密码 ≥8 位且不得与当前相同）；Cookie 或 `?mode=bearer`（2026-11-18）。成功：清 `must_change_password`、`pwd_epoch+1`（旧会话立即 401），并**直接签发新会话**（cookie 覆写 / bearer 额外返回 `token`），响应 `{changed,expires_at,user}`。失败（旧密码错/新密码同当前/过短/账号禁用）→ `400 INVALID_CREDENTIALS` |
| GET | `/api/auth/me` | 登录 | 实时身份/权限矩阵（角色调整免重登即时生效） |
| GET | `/api/auth/roles` | admin | 角色定义 |
| GET | `/api/auth/users` | admin | 用户列表，`{items,total,page,page_size}`（含 `department`） |
| POST | `/api/auth/users` | admin | 创建用户 `{username,password?,role,grants,tenant_id,department}`（201）；**`password` 可选**：省略时用系统默认初始密码并置 `must_change_password=true`，显式传则须 ≥8 位 |
| PUT | `/api/auth/users/{id}` | admin | 改 role/grants/disabled/password/tenant_id/department，写 `permission_change` 审计（含 before/after） |
| DELETE | `/api/auth/users/{id}` | admin | 物理删除用户（2026-11-17），写 `user_deleted` 审计；不存在 404 |
| POST | `/api/auth/users/import` | admin | Excel(.xlsx) 批量导入用户（2026-11-17）：逐行 `{账号,密码,角色,部门,租户}`，**密码列可空**（空 = 系统默认初始密码 + 强制改密；非空 <8 位该行进 failed）；响应 `{created,failed:[{row,reason}],total}`；失败行不阻断成功行 |
| GET | `/api/auth/audit` | admin | 审计列表，支持 `event`/`actor`/`page`/`pageSize` |
| GET | `/api/auth/sso/config` | 放行 | SSO 预留：`{enabled:false,providers:[],reserved:true}` |
| POST | `/api/auth/sso/start` | 放行 | 未启用显式 `403 SSO_NOT_ENABLED`（不回落匿名） |

> 字段命名口径：查询参数按平台约定用 `pageSize`，响应信封沿用 `core.responses.list_payload` 的 **snake_case `page_size`**（§1.4/§18/§19 同口径）。文档 §3 responseExample 中曾出现响应字段 `pageSize` 的写法，属历史笔误，后续统一修正文档；代码不因文档笔误改名。

### 21.5 安全口径与已知边界

- 防枚举：密码错误 / 账号不存在 / 账号锁定 / disabled 一律 `401 INVALID_CREDENTIALS`，文案统一「账号或密码错误」；连续 5 次失败锁定 300 秒（服务端审计可查，不向客户端暴露账号状态）。
- 会话不残留权限：JWT 不含角色/权限，登出撤销，用户禁用/锁定即时拒绝。
- 审计事件：`login_success`、`login_failed`、`logout`、`user_created`、`user_deleted`、`users_import`、`permission_change`、`permission_denied`、`auth_missing`、`auth_invalid`、`password_changed`、`password_change_failed`（2026-11-17/18 用户管理与密码策略新增）；含 `ts/actor/target/detail`。
- 改密语义（2026-11-18）：`POST /api/auth/change-password` 属**个人会话操作**——需有效会话但不要求 `write` 权限（viewer 亦可改本人密码）；管理员经 `PUT /api/auth/users/{id}` 重置他人密码同样触发 `must_change_password=true` + `pwd_epoch+1`。
- **已知边界（如实标注）**：① httpOnly Cookie 降低 XSS 窃取 token 风险，但 `mode=bearer` 返回的 token 由调用方自行保管，浏览器端不应持久化；生产建议配合 CSP 与 HTTPS。② 审计/撤销名单当前用 `JsonStore` 全量读写，适合单部门规模，多部门高并发前需换存储。③ 资源级授权按 `project_id` 判定，M2-C 多租户隔离（V2-06）与 M2-B 身份联邦（V2-14i）尚未实现。④ 直连 REST 的既有回归脚本在启用鉴权的部署上需携带 `Authorization: Bearer <token>`（由 `?mode=bearer` 登录获取）；测试态豁免不适用于跨进程服务。
- 验收：`scripts/verify_m2a_auth_rbac.py` **PASS=67/FAIL=0/SKIP=0**（TP-05-01~05、EP-05-01~03、TC/TCE-05、真实 Chromium DOM、MCP 体系不受影响、默认启用断言）；回归 L5 **93/93**、M1-A **75/75**、M1-B **50/50（SKIP=1）**、M1-C **33/33**、M1-E **26/26**。

## 22. Hotfix HF-01~HF-07（2026-11-11）

> 本节来自 `hotfix/hotfix.md` 的实际源码修复；**不是 V2 里程碑切片**，M2-A ✅ 但 M2 未退出。鉴权仍按 §21：除放行端点外，REST 调用需携带 §21 会话/Bearer 凭据；MCP 工具仍为 6 个，未新增回答编排端点。

### 22.1 实例更新、校验与审计

| 方法 / 路径 | body / query | 行为 |
|---|---|---|
| `PUT /api/ingest/instances/{instance_id}` | body `{ "instance": {...}, "reason"?: "..." }`；query `project_id`,`reason`,`strict_fields`,`defer_rdf_sync` | 整体替换；SHACL＋字段白名单＋复合唯一校验；写变更日志；默认单实例增量 RDF 同步 |
| `PATCH /api/ingest/instances/{instance_id}` | body `{ "patch": {...}, "reason"?: "..." }`；同上 query | 字段级局部更新，保留 `_source` / `__capability__`；走同一校验链路；前端实例详情编辑保存使用此端点 |
| `PUT /api/ingest/instances/batch` | body `{ "items": [{"id":"...","instance":{...},"reason"?: "..."}] }`；同上 query | 逐条校验并写日志；末尾按 touched ontology 只做一次 RDF 同步；`defer_rdf_sync=true` 时不自动同步 |
| `GET /api/ingest/instances/{instance_id}/change-logs` | query `project_id`,`page`,`pageSize` | `list_payload` 信封，响应字段为 `page_size`；每条含 `before/after/diff/operator/reason/operation/warnings` |
| `DELETE /api/ingest/instances/{instance_id}` | query `project_id` | 删除实例，按 subject 增量同步 RDF；返回 `stale_marked` / `affected_capabilities` |

- `strict_fields=false`（默认）：未知字段保留并写入 `warnings`，不直接 422；`strict_fields=true`：未知字段与 SHACL/复合唯一违规均 `422 VALIDATION_ERROR`。
- 更新响应新增 `warnings`、`rdf_sync_deferred`、`stale_marked`、`affected_capabilities`；批量响应另含 `updated/ids/errors/ontologies_synced/stale_by_instance`。
- `defer_rdf_sync=true` 时，调用方可显式触发既有 `POST /api/graph/{ontology_id}/rdf-sync?project_id=...`。文件模式无法可靠单实例 patch，`sync_instance()` 会回退 `sync_ontology()` 全量重写并在结果中标注 `incremental=false` / `fallback="file_mode_full_rewrite"`。

### 22.2 复合唯一、lookup 与 ontology_id 范围

- `modeling_translator` 生成 `sh:uniqueKey` RDF list 用于模型导出/兼容；该属性不是标准 SHACL 约束组件，pyshacl 不执行。实例级复合唯一由 `ingestion.composite_unique_violations()` / `validate_instance()` 按 `constraint.scope == object_type` 业务层兜底：候选审批、已入库实例、REST 更新同源。
- 能力记录可选 `ontology_id`；`do_lookup()` 与 `execute_batch()` 按该字段过滤实例池/记录，缓存键为 `(object_type, ontology_id)`。能力未指定 `ontology_id` 时保持历史兼容不过滤；历史实例缺 `ontology_id` 视为当前本体。
- `trace.lookups` 保持既有 6 字段兼容，追加 `matched_count` / `selection_rule`；`lookup_first` 的 `matched_count` 是排序前全部命中数，不是选中后的 1。

### 22.3 基线改动失效通知

| 方法 / 路径 | query | 返回要点 |
|---|---|---|
| `GET /api/capabilities/{cap_id}/affected-instances` | `project_id`, `instance_id`（基线实例 id） | `capability_id`, `baseline_instance_id`, `total`, `stale`, `items[]`；每项含 `instance_id/object_type/value/source_fingerprint/current_fingerprint/stale/matched_lookups` |

- 能力写回实例时记录 `source_fingerprint`、`stale=false`、`result_freshness="fresh"`；PUT/PATCH/批量更新/DELETE 基线实例后，平台对命中结果执行 `invalidate_for_baseline()` 并物理写入 `stale=true`、`result_freshness="stale"`、`stale_detected_at`，响应带 `stale_marked` 统计。
- 失效通知不等于自动重算：平台不编造新值，也不自动替换结果；重新计算需显式调用既有能力执行端点。

### 22.4 验收与边界

- `scripts/verify_hotfix_hf01_hf07.py` **PASS=47/FAIL=0**：临时 DATA_DIR＋合成实例，覆盖定义期静态校验、REST/服务层、表达式、lookup 回退、`ontology_id` 过滤、复合唯一、变更日志、stale、RDF 文件降级、前端 PATCH 静态检查。
- 回归：L5 `backend/tests` **93/93**；M1-A **75/75**、M1-B **50/50（SKIP=1）**、M1-C **33/33**、M1-E **26/26**、M2-A **67/67** 全绿。
- **如实标注**：HF-07 的 Excel/业务对象/业务数值（如 `209.83`）属于外部数据资产，不在本接口验收范围；本轮只证明平台具备受限声明式 `sum/map/filter/group_by` 能力。远程 Fuseki 增量 SPARQL update **已完成真实 remote 往返**（Fuseki 5.1.0 本地：单实例新增→更新→删除，命名图内三元组随增量更新正确变化，`scripts/_smoke_fuseki_remote.py` 全绿）；文件模式降级分支仍按 §22.1 回退全量重写。

## 23. 身份联邦（V2-14i / M2-B，2026-11-11）

平台用户 → 各外部系统（MCP 连接）凭据映射。凭据明文仅一次性经请求传入，落 `credential_store`（本地加密存储：`CREDENTIAL_ENCRYPTION_ENABLED=1` + `CREDENTIAL_MASTER_KEY` 时 Fernet 加密、chmod 600）；平台存储与审计只存 `secret_ref` 引用名与非敏感 `principal`。**所有响应不回显 secret_ref / secret；日志与审计无凭据明文（TC-14-11）**。用途：编排回写与实例内容联邦读（平台以访问者身份代查源系统，V2-02）；缺失映射显式拒绝，不回落匿名/默认账号（TCE-14-04）。

### 23.1 端点

| 方法 / 路径 | 说明 | 关键字段 |
|---|---|---|
| `POST /api/identity/mappings` | 创建凭据映射（201） | body: `user_id` / `connection_id` / `auth_type`（bearer_token \| api_key \| oauth2_client_credentials \| basic）/ `principal`（client_id 或用户名，非敏感）/ `secret`（一次性明文，不回显） |
| `GET /api/identity/mappings` | 列表 | query: `user_id`（默认当前用户）/ `connection_id`；非管理员仅可查本人 |
| `GET /api/identity/mappings/{id}` | 详情 | 不含 secret_ref |
| `GET /api/identity/mappings/{id}/resolve-status` | 完整性查询 | 返回 `auth_type` / `principal` / `has_secret`，不返回任何凭据值 |
| `DELETE /api/identity/mappings/{id}` | 删除映射并吊销 secret | 同步删除 credential_store 内 secret 文件 |
| `GET /api/identity/auth-types` | 支持的凭据类型清单 | — |

- 鉴权：本人可管理自己的映射；`role=admin` 可管理任意用户（越权 403 `FORBIDDEN`）。
- 同一 `(project_id, user_id, connection_id)` 重建映射为覆盖写（secret_ref 幂等：`IDFED_<project>_<conn>_<user>`）。
- 响应记录字段：`id/project_id/user_id/connection_id/auth_type/principal/created_by/created_at/updated_at`（**无 secret_ref**）。

### 23.2 内部解析契约（供联邦读 / 编排回写调用）

`identity_federation.resolve_credential(project_id, user_id, connection_id)` 返回**引用式** auth override（明文由 `mcp_client` 就地解析，平台内部不持有明文）：

| auth_type | override |
|---|---|
| `bearer_token` | `{"type":"bearer_token","bearer_token_ref":<ref>}` |
| `api_key` | `{"type":"api_key","api_key_ref":<ref>}` |
| `oauth2_client_credentials` | `{"type":...,"client_id":<principal>,"client_secret_ref":<ref>}` |
| `basic` | `{"type":"basic","username":<principal>,"password_ref":<ref>}` |

- `McpClient.invoke_tool(config, tool, params, auth_override=...)`：传入 override 时以映射身份调用（覆盖连接自带 auth）；`mcp_client` 凭据引用解析统一走 `credential_store.resolve_ref`（本地加密存储优先、环境变量兜底）。
- **`identity_federation.federated_read(project_id, *, user_id, connection, tool, params)`**：源连接型内容联邦读的统一调用点（TP-06-06 / M4 V2-02 / M2-C 内容共享复用）——以访问者身份代查（缺失映射即 403），返回 `{"source_connection", "resolved_as": {user_id, auth_type}, "tool", "result"}`；审计 `identity_delegated_read`（不含结果数据与凭据明文）。
- 缺失映射：抛 `IDENTITY_MAPPING_MISSING`（403），错误信息指明缺失的外部系统，**不回落匿名/默认账号**。
- 审计事件：`identity_mapping_create` / `identity_mapping_delete` / `identity_resolve` / `identity_delegated_read`（detail 中 principal 已脱敏，无凭据明文）。

### 23.3 验收

- `scripts/verify_m2b_identity_federation.py` **PASS=19/FAIL=0**：映射 CRUD（服务层＋API）、加密落盘（明文不落盘＋load_secret 还原）、resolve→mcp_client 委托代查（本地 mock HTTP 校验 Bearer，正确凭据 200 / 错误凭据 401）、缺失映射显式拒绝、数据目录与 secrets 目录 grep 无凭据明文、API 响应不回显 secret_ref。对应 **TC-14-11 / TCE-14-04**。
- **TP-06-06 联合验收**（V2-06 × M2-B，2026-11-11）：`scripts/verify_tp0606_delegated_read.py` **PASS=13/FAIL=0**——同一源连接、访问者 A/B 各持独立映射，`federated_read()` 以访问者身份代查（mock 源系统按 Bearer 身份返回宽 8 行 / 窄 3 行且敏感字段掩码）；断言委托身份真实传递到源系统（alice→tok_alice、bob→tok_bob，连接自带 auth 被覆盖）、同一连接 A/B 返回范围不同、缺失映射用户拒绝且不产生源系统调用、审计 `identity_delegated_read` 无明文。
- 回归：L5 `backend/tests` **93/93** 全绿。
- 边界：范围"由业务端按访问者权限决定"中的平台侧租户/schema 过滤随 M2-C（V2-06）与 M4（V2-02）在 `federated_read()` 之上叠加；编排回写调用点（M3-F）后续接入 `delegated_auth_header()`。

## 24. 多租户、部门隔离与本体共享（V2-06 / M2-C，2026-11-11）

**项目（project）即租户边界**：项目归属租户（`tenant_id`，缺省 `default`），用户绑定租户（`/api/auth/users` 创建/更新支持 `tenant_id`）。跨租户访问项目级资源（连接/字典/候选审批等）一律 404，不泄露存在性。**本体共享等级只作用于 schema（对象/属性/关系/定义），只读**；**实例永不共享（INV-2）**；上传型实例内容默认仅上传者可读，可显式开放；共享变更即时生效并留审计。

### 24.1 数据模型变更

| 对象 | 新字段 | 说明 |
|---|---|---|
| project | `tenant_id` | 租户归属；创建时取创建人租户；存量项目视为 `default` |
| user | `tenant_id` | 租户绑定；admin（平台治理）可跨租户 |
| user | `department` | 部门（2026-11-17，**独立于租户**，仅展示/归属标签，缺省空串）；一个租户可有多个部门，二者不互相派生 |
| user | `must_change_password` / `pwd_epoch` | 首次登录强制改密标记 / 密码版本号（2026-11-18）；改密或管理员重置后 `pwd_epoch+1`，JWT claim 版本不匹配的旧会话立即 401（机制详见 §21.1/§21.4/§21.5） |
| user | `DELETE /api/auth/users/{id}` | 物理删除用户（仅 admin，2026-11-17），写 `user_deleted` 审计；`POST /api/auth/users/import` 支持 .xlsx 批量导入，失败行返回明细 |
| ontology | `owner` / `sharing` / `shared_with` | 建模人 / 共享等级（private \| project \| department \| public）/ 项目组共享成员（可跨租户）；**新建默认 private**，存量无 `sharing` 字段视为 department（不收紧既有同租户协作） |
| ingest_candidate | `created_by` | 上传者归属（上传/预览落库） |
| instance | `uploaded_by` / `content_open` | 上传者 / 内容开放范围 `{users:[], departments:[]}`（departments=租户 id） |

### 24.2 端点

| 方法 / 路径 | 说明 | 关键行为 |
|---|---|---|
| `PATCH /api/ontologies/{id}/sharing` | 调整共享等级（仅 owner/admin） | body `{"sharing": "...", "shared_with": [...]}`；project 级必须给 shared_with，**无效账号 422 指出无效项（TCE-06-01）**；审计 `sharing_change`（from/to，TC-06-04）；即时生效（TCE-06-03） |
| `POST /api/ingest/instances/{id}/content-open` | 开放上传型实例内容到人/部门（仅上传者/admin） | body `{"users": [...], "departments": [租户id...]}`；无效账号/部门 422（TCE-06-01）；**超出共享等级可见范围 422（TCE-06-02，上限=schema 可见范围）**；审计 `content_open_grant` |
| `POST /api/ingest/instances/{id}/content-revoke` | 收回开放 | 审计 `content_open_revoke` |

### 24.3 可见性规则（服务端统一判定，404 不泄露存在性）

- **schema**（`GET/PUT/PATCH/DELETE /api/ontologies/*`、`/api/graph/{id}`、`/api/ontologies/{id}/inference`）：owner / admin / 按等级——private=owner；project=shared_with（可跨租户）；department=本租户全员；public=全部用户。不可见＝不存在（404，与真实不存在同文案）。
- **实例**（`/api/ingest/instances*`）：仅同租户且 schema 可见（跨共享范围仅可见 schema，实例列表空 / 详情 404，INV-2 / TC-06-05）。
- **上传型内容**：上传者 / admin / `content_open` 范围内可读；否则字段值置空并显式标记 `content_restricted: true`（保留键/类型/关系元数据，TC-06-07）。
- **写权限**（共享只授读，TC-06-08）：admin / owner / 同租户且 M2-A RBAC 允许 write；跨租户一律 403。
- **源连接型实例内容**：以访问者身份联邦代查（§23 `federated_read()`，TC-06-06 联验通过）；平台侧存量读取同租户口径不变，V2-02 实例数据模型随 M4/D3 落地。

### 24.4 验收

- `scripts/verify_m2c_multitenant.py` **PASS=37/FAIL=0**（真实 JWT，鉴权启用态）：TC-06-01（项目/实例/连接/字典租户隔离）、TC-06-02（猜测 ID 同文案 404）、TC-06-03（四级共享可见矩阵）、TC-06-04（sharing_change 审计）、TC-06-05（实例永不共享）、TC-06-07（内容受限标记→开放→可读→收回，开放/收回审计）、TC-06-08（共享不授写）、TCE-06-01/02/03；**TC-06-06** 由 `scripts/verify_tp0606_delegated_read.py`（13/13）联验。
- 前端：建模页本体详情共享等级控制（owner/admin 可调，project 级成员输入）；实例详情弹层内容受限提示＋内容开放管理（开放/收回）。
- 边界（如实标注）：MCP 工具（/mcp/{project}）沿用项目静态 token（token 即租户边界），不携带访问者身份——访问者级代查走 §23 `federated_read()`（M4/V2-02 调用点）；跨租户上传内容经开放的读取随 V2-15 开放接口落地；legacy 无 owner/sharing 的存量本体按 department 级处理。

## 25. Schema 漂移检测与停快照自动更新（V2-11 / M3-A，2026-11-12）

**同一管道、四个触发通道**：periodic（后台周期探测，默认 300s，可配 `ONTOLOGY_SCHEMA_DRIFT_PROBE_*` 环境变量）/ ingest（读取→候选时入库结构比对，缺映射字段即反馈）/ federation（联邦读缺失反馈，**不阻断联邦读**）/ manual（`schema-check` 端点）。四通道仅 `source` 不同，共用 `schema_drift.check_connection()`：探测源端字段结构 → 与连接 `field_map`＋对象 `stable_key` 比对 → 落漂移记录 → 键属性漂移时置连接 `snapshot_auto_update=stopped`。

### 25.1 探测与比对

- 探测协议两级回退：`GET {origin}/schema`（期望 `{"fields":[{"name","type"}], "key_field","schema_version"}`）→ 404 回退 `POST {endpoint} {"tool":"schema"}`。
- 探测失败 **≠ 漂移**（EP-11-01）：只更新 `last_schema_check_at/ok/error` 健康位，不产生漂移记录、不停更。
- 类型按 family 归一比对（number 族含 int/float/number；boolean 族；string 族；date 族）。
- 漂移分级（`kind` → `severity`）：

| kind | severity | 含义 | 平台动作 |
|---|---|---|---|
| `key_missing` / `key_type_changed` | `key` | stable_key 源字段缺失/类型变 | **停快照自动更新**（读取→候选 409）＋审计告警；联邦读不阻断 |
| `attr_missing` / `attr_type_changed` | `attribute` | 非键映射字段缺失/类型变 | 联邦读/详情对该字段**显式标记**（EP-11-03，不当作有效旧值），快照可继续 |
| `new_unmapped` | `unmapped` | 源端新增未映射字段 | 仅提示（补映射），不阻断不停更 |

- **恢复仅人工**（`resolve` 端点），不允许自动恢复；源端未修复时再次检测会重新判定停更（EP-11-02 闭环再入），源端修复后仍需人工确认才恢复。
- 漂移记录**每连接唯一 open 记录**（新检出合并进 open 记录，`detected_at` 保留首次，`last_detected_at/source` 随通道刷新）；`resolve` 后记录转 `resolved`（留痕）。
- 比较严格按 `stable_key` 反查的源字段进行（不按名称），同源多连接/多对象互不误报（TP-11-04）。

### 25.2 端点

| 方法 / 路径 | 说明 | 响应 `data` |
|---|---|---|
| `POST /api/mcp/connections/{id}/schema-check` | 手动检查（source=manual） | 探测成功：`{"status":"ok","connection_id","severity":"key\|attribute\|unmapped\|null","items":[漂移明细],"snapshot_auto_update":"active\|stopped"}`；探测失败：`{"status":"probe_failed","connection_id","error":"...","severity":null,"items":[]}`（HTTP 200） |
| `GET /api/mcp/connections/{id}/drifts?status=all` | 漂移记录列表（`?status=open|resolved|all`，默认 all） | 列表信封 `{items, total, page, pageSize}`；记录：`{id, connection_id, detected_at, last_detected_at, source, last_detected_source, items:[{field, property, kind, severity, expected, actual}], status, resolved_at, resolved_by}` |
| `POST /api/mcp/connections/{id}/drifts/{drift_id}/resolve` | 人工确认恢复 | `{"drift_id","status":"resolved","resolved_by","resumed_snapshot_auto_update":bool,"remaining_open":int}`；重复确认 409 `ALREADY_RESOLVED` |
| `GET /api/mcp/connections/{id}/health` | 健康摘要（M3-D 后 `cdc_status` 为真实状态机值） | `{"last_schema_check_at","last_schema_check_ok","last_schema_check_ms","last_schema_check_error","schema_version","age_seconds","never_checked","probe_interval_seconds","stale_threshold_seconds","stale","schema_check_age_human","snapshot_auto_update","open_drifts","cdc_status":"running\|stopped_drift\|not_supported\|circuit_open\|disabled","cdc":{见 §28.3 summarize 字段},"stats":{read,cdc,federation 三类调用统计}}` |
| `GET /api/mcp/connections`（既有） | 列表项新增内嵌 `schema_health`（= health 响应，无检查记录时 `last_schema_check_at=null, never_checked=true`） | — |
| `POST /api/mcp/connections/{id}/read`（既有） | 门禁：存在 key 级 open 漂移 → 409 `SCHEMA_DRIFT_STOPPED` | — |

- 漂移明细字段：`field`（源字段名）、`property`（本体属性 id 或空=未映射）、`kind`、`severity`、`expected`（本地声明类型）、`actual`（源端实际类型或 `missing`）。
- **联邦读显式标记**：`/api/dictionary/term-lookup` 合并结果中，处于 open 属性漂移的字段带 `drift_marks: [{connection, field, kind, message}]`；源字段缺失时该字段显式 `value: null` ＋ `drift_marks`（不静默、不回填旧值）；连接/字段无漂移时 `drift_marks` 为空或缺省。
- 审计（统一审计日志，`GET /api/audit?action=`）：`schema_check_manual`（手动检查）/ `schema_drift_detected`（severity≠none）/ `schema_drift_resolved`（含 resumed 标记）。

### 25.3 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `ONTOLOGY_SCHEMA_DRIFT_PROBE_ENABLED` | `true` | 是否启动后台周期探测线程（进程内 daemon） |
| `ONTOLOGY_SCHEMA_DRIFT_PROBE_INTERVAL_SECONDS` | `300` | 周期探测间隔 |
| `ONTOLOGY_SCHEMA_DRIFT_STALE_MULTIPLIER` | `3.0` | 超阈值（stale）判定 = 间隔 × 乘数；`last_check` 为空 → `never_checked=true, stale=false` |

### 25.4 验收

- `scripts/verify_m3a_schema_drift.py` **PASS=47/FAIL=0**（临时 DATA_DIR＋进程内 ControllableMockSystem schema 热变＋TestClient）：TP-11-01（手动通道＋探测失败≠漂移）、TP-11-02（键重命名→停更＋409 门禁＋列表 schema_health）、TP-11-03（人工确认恢复＋重复 409＋审计）、TP-11-04（同源他连接不误报）、TP-11-05（periodic 通道 source 标记）、TP-11-06（明细字段＋状态过滤）、TP-11-07（入库结构比对不阻断）、TP-11-08/EP-11-03（联邦读显式标记/缺失显式空值）、TP-11-09（未映射仅提示）、TP-11-10（stale/never_checked）、TP-11-11（health 全字段）；EP-11-01/02 覆盖。
- L5 回归 `backend/tests` **93/93** 全绿。
- 前端（`frontend/app.js`＋`index.html`）：连接表新增「schema 健康」列（未检查/正常/探测失败/超阈值/停更/待处理数）、行内「检查schema」「漂移」按钮、键漂移顶部告警横幅、漂移面板（明细＋人工确认恢复）、联邦查询结果漂移标记渲染。
- 边界（如实标注）：探测仅比对字段名/类型 family，不含嵌套结构语义（V2 源均为平面记录）；`cdc_status` 自 M3-D（§28）起为真实状态机值（`running/stopped_drift/not_supported/circuit_open/disabled`，M3-D 前曾为占位 `planned_m3d`）；周期探测线程在 `PROBE_ENABLED=false` 时不启动（测试/单实例部署可关）。

## 26. 细粒度血缘查询（V2-08 / M3-B，2026-11-12）

**只读装配，不写任何存储**：`GET /api/lineage/instances/{instance_id}`、MCP 工具 `lineage_get`、前端实例详情面板三通道共用 `lineage.build_instance_lineage()`，返回同一结构（TP-08-05 断言逐字段相等）。联邦读（能力执行 inputs 覆盖 / 术语联邦查询）不产生新实例、不落持久化血缘——输入覆盖仅写 `__capability__` 元数据（`inputs_persisted=False`＋`input_overrides` 留痕），联邦读内容不出现在任何实例的 `_source`/`__capability__`。

### 26.1 血缘六要素（响应 `data`）

| 要素 | 数据源 | 说明 |
|---|---|---|
| `source.kind` / `source.system` 来源系统 | **候选优先**：候选 `source_type=external_mcp` → `source_ref` 查连接（`display_name/name/origin`）；`field_map/file_upload` → 文件名 | `ingestion.apply_field_map` 恒写 `_source.kind="field_map"`（上传=文件名、MCP=连接id），无法区分文件/MCP，故不可单独采信；无候选才回退 `_source`（manual 等） |
| `fields[*].source_field` 源字段 | 候选 `mapping.field_map`（{源字段: 属性id}）反查 | `mapping.field_map_source=dictionary` 时附 `fields[*].term`（词条 canonical＋`system_bindings[connection_id]` 系统字段＋bound 标记，TP-08-03） |
| `source.batch` 导入批次 | 候选记录 | `{candidate_id, source_type, source_ref, object_type, status, created_at, created_by, record_count}`；审批后 `status="imported"`（`ingestion.approve` 落值，非 "approved"） |
| `source.fetched_at` 拉取时间 | 实例 `_source.fetched_at` | MCP 读取通道有值；文件上传为上传时刻 |
| `transformation` 转换规则 | 实例 `__capability__`＋能力记录 | 能力版本＋该版本 expression＋输入原始值（`trace.inputs`）＋`input_overrides`/`inputs_persisted`＋lookup 命中明细；`fields[*].via="capability"` 标记公式字段（TP-08-02） |
| `upstream` 上游实例 | `__capability__.trace.lookups[*].matched_record_id` | 公式 lookup 命中的基线实例（instance_id/object_type/matched_code/attr/dims/value/matched_count/selection_rule/via=capability_lookup） |

`data` 顶层：`{instance_id, object_type, instance:{id, ontology_id, object_type, name, stable_key, stable_key_value, imported_at, updated_at, tx_id}, source:{kind, system, fetched_at, raw_ref, batch}, field_map_source, fields:[{attribute, name, via, source_field, term, capability}], transformation, upstream}`。

### 26.2 端点

| 方法 / 路径 | 说明 | 响应 / 错误 |
|---|---|---|
| `GET /api/lineage/instances/{instance_id}` | 实例血缘查询（`?project_id=`） | `success(data)`；实例不存在 → 404 `NOT_FOUND`（EP-08-01）；跨租户 404（§24 `project_tenant_guard`，不泄露存在性） |
| MCP 工具 `lineage_get(instance_id)` | 与 REST 同一装配 | JSON 字符串（同 `data`）；实例不存在 → `isError`＋`NOT_FOUND`；本体须已发布（MCP P0-3 `_require_published`） |

### 26.3 验收

- `scripts/verify_m3b_lineage.py` **PASS=43/FAIL=0**（临时 DATA_DIR＋双进程内 mock 源系统（显式映射/字典映射）＋TestClient＋进程内 MCPServer 直调工具）：TP-08-01（六要素，file_upload 与 external_mcp 双通道）、TP-08-02（公式字段 via=capability vs 直映 via=direct＋源字段）、TP-08-03（字典术语解析路径 canonical＋系统字段绑定）、TP-08-04（联邦读不持久化负断言：不产生实例、原属性不变、`inputs_persisted=False`＋覆盖留痕、术语联邦查询不落库）、TP-08-05（API/MCP/UI 三通道一致）、EP-08-01（REST 404 / MCP isError NOT_FOUND）。
- L5 回归 `backend/tests` **93/93** 全绿。
- 前端（`frontend/app.js`）：实例详情「血缘」面板渲染六要素表＋字段级血缘表＋转换规则块＋上游链（点击上游实例跳转追溯）；REST 失败回退仅展示 `_source` 原始信息。
- 候选 `mapping` 持久化（V2-08 配套）：`router_ingest` 全部候选创建点（xlsx/csv/智能 xlsx/智能 csv/preview）落 `mapping={"field_map": {...}, "field_map_source": "file"|"dictionary"}`，供源字段要素反查。
- 边界（如实标注）：血缘为**读时装配**（不维护独立血缘表），依赖候选/能力记录留存——候选被清理后 `batch` 与源字段要素缺失（`source` 仍由 `_source` 回退给出）；`term` 仅标注与候选映射来源一致的字典路径，不做猜测匹配。

## 27. 数据健康度与质量趋势（V2-21 / M3-C，2026-11-12）

**四维**：完整性（必填填充/键填充/关系解析）/ 唯一性（键重复/缺键）/ 合规性（枚举命中/SHACL，与门禁同引擎同形状）/ 新鲜度（按来源连接 `fetched_at` vs 阈值）。三通道（REST / MCP `quality_health` / 前端「数据健康度」tab）共用 `data_quality.evaluate_ontology()` 同一引擎同口径（TP-21-05 断言 summary 相等）。**护栏**：指标为观测性，不阻断审批（SHACL 422 门禁职责不变）；**指标恒伴随规模**（`scale`），趋势点附 `caliber_changed`/`scale_changed`/`is_baseline` 标注，防"口径变化误报为质量劣化"与"删数据假改善"。

### 27.1 执行通道（`channels` / `objects[*].value_channel`）

| 通道 | 适用 | 说明 |
|---|---|---|
| `local_snapshot` | 键/关系/新鲜度指标 | 本地关系快照执行（唯一性/关系解析率/时效性），不依赖平台侧全量内容值 |
| `local_full` | 上传型（文件）非键值指标 | 上传值本地全量执行 |
| `governance_sampled` | 源连接型非键值指标 | 按 `stable_key` 以**治理身份**（连接自带凭据）回读源端**最新值**抽样比对；`sample={sample_count, errors, basis}` |
| `source_required` | 采样关闭（`ONTOLOGY_DATA_QUALITY_SOURCE_ENABLED=false`） | 显式标记"需源端执行"，不静默、不臆测 |

来源连接型判定：`_source.connection_id` ∈ 真实 MCP 连接集合（`mcp_connections`）——`ingestion.apply_field_map` 对上传/MCP 两通道恒写 `_source.kind="field_map"`，**不可按 kind 判定**（上传实例不入陈旧口径）。

### 27.2 端点

| 方法 / 路径 | 说明 | 响应 / 错误 |
|---|---|---|
| `GET /api/quality/ontologies/{id}/health` | 当前健康度：最新快照；无快照则即时计算（**不落快照**，`is_snapshot=false`） | `success(data)`；本体不存在 → 404 `NOT_FOUND`（EP-21-05） |
| `POST /api/quality/ontologies/{id}/evaluate` | 即时评估并落快照（趋势新增一点）；审计 `quality_evaluated` | `success(snap)`；本体不存在 → 404 `NOT_FOUND` |
| `GET /api/quality/ontologies/{id}/snapshots?limit=50` | 质量趋势线（旧→新） | `success({items, total, baseline_hint?})`；`items[*]` 附 `is_baseline`/`caliber_changed`/`scale_changed`；空时带 `baseline_hint`（EP-21-02） |
| `GET /api/ingest/candidates/{id}/health` | 批次健康卡（入库时点重算） | `success(data)`；计算失败 → 200 + `data.error` 显式原因，**不 500、不阻断确认主流程**（EP-21-01） |
| MCP 工具 `quality_health(ontology_id, limit=5)` | 与 REST 同口径：`{health, trend}` | JSON 字符串；本体须已发布（`_require_published`，否则 `NOT_PUBLISHED`/`NOT_FOUND` 错误结构） |

### 27.3 快照结构（`data`）

- 顶层：`{id, computed_at, ontology_id, project_id, caliber:{constraint_hash, dictionary_hash}, scale:{instance_count, by_object}, summary:{completeness, uniqueness, conformity, timeliness}, channels, objects:{<obj_id>: {…}}}`。
- `objects[*]`：`{total, value_channel, sample, completeness:{key_fill_rate, required_fill_rate, required_detail:{attr:{total,filled,rate}}, relation_resolve_rate, relation_detail:{rel:{total,resolved,rate}}}, uniqueness:{stable_key, dup_rate, dup_key_count, missing_key_count}, conformity:{enum_hit_rate, enum_detail:{attr:{count,out_of_enum}}, shacl_violation_rate, shacl_violation_count, shacl_by_attribute:{attr:{count}}, shacl_available}}`。
- `summary.timeliness`：`{stale_ratio, stale_instance_count, stale_threshold_days, connections:[{connection_id, instance_count, stale, age_days}]}`（仅源连接型实例入陈旧口径）。
- 批次健康卡（候选 `health`，`compute_batch_health`）：`{batch_size, key_missing_count, key_dup_within_batch, key_dup_groups:{key:n}, key_dup_with_existing:[key], enum_violation_total, enum_violations:{attr:{count,values}}, required_fill_rate, required_detail, freshness:{basis:"now"|"fetched_at", age_days}}`；候选创建即附带（确认卡展示）。

### 27.4 验收

- `scripts/verify_m3c_data_health.py` **PASS=56/FAIL=0**（临时 DATA_DIR＋进程内 ControllableMockSystem 可控源（read/write 计数）＋TestClient＋进程内 MCPServer 直调工具）：TP-21-01（脏批次健康卡：缺键/批内重复/存量重复/枚举出域/必填填充率/新鲜度 basis=now＋GET 重算一致）、TP-21-02（基线 is_baseline＋趋势序列＋audit `quality_evaluated` 可归因）、TP-21-03（草稿本体加 enum 约束→constraint_hash 变＋`caliber_changed`＋违规率升不误导）、TP-21-04（规模 7→8 `scale_changed`，未改口径 `caliber_changed=false`）、TP-21-05（MCP 对象级＋属性级钻取数据与 REST summary 相等）、TP-21-06（脏批次审批仍被 SHACL 门禁拦截 imported=0，健康卡仍可读，观测不阻断）、TP-21-07（四执行通道：local_snapshot/local_full/governance_sampled（真实读源 read_calls 增长＋源端漂移 P-101→archived 反映到枚举/SHACL）/source_required（采样关闭显式标记）＋新鲜度陈旧判定 fetched_at 40 天）、EP-21-01（候选损坏→主流程 200＋健康卡 200 带 error）、EP-21-02（无快照即时计算 is_snapshot=false＋趋势空 baseline_hint＋不落快照）、EP-21-05（REST 404 NOT_FOUND / MCP 错误结构）。TP-21-08（扩展维度，P2）依赖 V2-01/02，挂 M4-A。
- L5 回归 `backend/tests` **93/93** 全绿。
- 前端（`frontend/app.js` + `index.html`）：「数据健康度」tab（四维卡片/对象表/属性级钻取/新鲜度/趋势表）＋人工确认卡批次健康卡（`renderBatchHealthCard`）。

## 28. 流式 CDC（V2-12 / M3-D，2026-11-12）

**独立数据面**（不经 MCP 工具调用）：平台按连接配置轮询源端 CDC 通道标准端点消费增量事件，幂等归一后**只写键＋关系快照**（内容值不落盘——内容仍走联邦读，TP-12-03 负向断言）。低风险事件（create／仅键与关系属性的 update）自动入库；`schema_change` 事件与高风险变更进**人工确认候选**（`source_type=cdc`，走 V2 审批链）。与 V2-11 联动：键级漂移 → `snapshot_auto_update=stopped` → poll 返回 `stopped_drift` 早退**不消费**（事件保留在源端，lsn 不前进）；人工 `resolve` 为唯一恢复路径，恢复后续消费停更期间事件。

### 28.1 通道与探测

| 通道 | 源端点 | 语义 |
|---|---|---|
| `cursor` | `POST /cdc/cursor` | 轮询：body `{since, limit}` → 200 `{events:[{lsn, op, key, after}], next_cursor}` |
| `mq` | `POST /cdc/mq` | 长轮询队列消费（`subscribe_wait_ms`） |
| `binlog` | `POST /cdc/subscribe` | 订阅式（`subscribe_wait_ms`） |
| `auto` | — | 探测顺序 **hint→binlog→mq→cursor**；命中后 `supported_channel` 落盘锁定；源端换通道后重新 `config channel=auto` 触发重探测（TP-12-05e） |

- 源端 **409** `{error: NOT_SUPPORTED, supported_channel: ...}`：连接标记 `supported=false`＋`supported_channel` 提示 → 健康视图 `cdc_status=not_supported`；**降级**＝`fallback-pull` 周期拉取（数据面补增量）＋联邦读（内容），既有数据与治理不受影响（TP-12-05）。
- **幂等**：lsn 单调，重投递 → `skipped_dup`／`skipped_stale` 零副作用（TP-12-02：源端 offset 重置后 applied=0）。

### 28.2 归一与写入

- `field_map` 归一：源字段 → 本体属性；稳定键＝映射到键属性（`stable_key`）的源字段值；实例 `_source.kind="cdc"`（＋`connection_id`）。
- 只写**键＋关系属性**快照（关系 many_to_one → 关系属性值）；内容属性值不持久化。
- 分批限流：`max_batch`（默认 100）×`max_batches_per_poll`（10）×`batch_pause_ms`；350 事件 → 4 批零丢失零重复（EP-12-03）。

### 28.3 熔断、告警与健康

- **熔断状态机**：`closed → open`（连续失败 ≥ `circuit_threshold`；poll 命中 open 早退 `circuit_open` 不再打源）`→ half_open`（`circuit_cooldown_seconds` 到期后单探测）`→ closed`（成功）。
- **告警**（连接级环形缓冲，`GET .../alerts`）：`stalled`（> `stale_seconds` 无成功）／`stalled_recovered`／`lag`（事件时间戳滞后 > `lag_alert_seconds`，**仅告警不熔断**）／`lag_recovered`。
- **`cdc_status` 状态机**（健康视图，优先级顺序）：`disabled`（连接未启用 CDC）→ `stopped_drift`（键漂移停更）→ `not_supported`（源端不支持）→ `circuit_open` → `running`。
- **CDC 块**（`summarize_cdc`，health 的 `cdc` 字段与 `/api/cdc/channels` item 同源平铺）：`enabled, channel, supported, supported_channel, status, last_lsn, last_event_at, last_event_lsn, last_success_at, last_poll_at, last_fallback_pull_at, circuit{state, fail_count}, applied_total, skipped_dup_total, skipped_stale_total, review_total, errors_total, alerts[-10:]`。
- **三类调用统计** `stats`（read/cdc/federation：`calls/window_calls/success_rate/last_ms/last_at/last_error`）；REST health 与 MCP 工具 `connection_health` 同口径（TP-12-07 逐字段相等）。

### 28.4 端点

| 方法 / 路径 | 说明 | 响应 / 错误 |
|---|---|---|
| `GET /api/cdc/channels` | 通道列表（**扁平**：`connection_id, display_name, transport, cdc_status`＋§28.3 CDC 块字段平铺顶层） | `success({items, total})` |
| `POST /api/cdc/channels/{id}/config` | 通道配置 `{channel: cursor\|mq\|binlog\|auto, enabled: bool}` | `success(cdc)`；连接不存在 → 404 `NOT_FOUND`；channel 变更复位 `supported` 触发重探测 |
| `POST /api/cdc/channels/{id}/poll` | 手动单轮拉取（验收/运维；后台循环同 `poll_connection` 管道） | 200 `data={status: ok\|stopped_drift\|not_supported\|circuit_open\|disabled\|not_found, events, applied, skipped_dup, skipped_stale, review, batches, backlog, lag_seconds, error?}`；**模块"不抛错"设计**：连接不存在 → 200 `status=not_found` |
| `POST /api/cdc/channels/{id}/fallback-pull` | 降级周期拉取（not_supported 时补增量） | 200 `data={status: ok\|not_found, pulled, applied}` |
| `GET /api/cdc/channels/{id}/alerts?limit=50` | 告警环形缓冲 | `success({items, total})`；连接不存在 → 404 `NOT_FOUND` |

### 28.5 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `ONTOLOGY_CDC_ENABLED` | `true` | 后台轮询循环总开关（false 时仅手动 poll 可用；验收 Phase A 即用 false 保证确定性） |
| `ONTOLOGY_CDC_POLL_INTERVAL_SECONDS` | `5` | 后台循环节拍 |
| `ONTOLOGY_CDC_SUBSCRIBE_WAIT_MS` | `2000`（上限 15000） | mq/binlog 订阅等待 |
| `ONTOLOGY_CDC_MAX_BATCH` | `100` | 单批事件数 |
| `ONTOLOGY_CDC_MAX_BATCHES_PER_POLL` | `10` | 单轮最大批数 |
| `ONTOLOGY_CDC_BATCH_PAUSE_MS` | `100` | 批间停顿（限流保护源端） |
| `ONTOLOGY_CDC_LAG_ALERT_SECONDS` | `60` | 滞后告警阈值（仅告警） |
| `ONTOLOGY_CDC_STALE_SECONDS` | `120` | stalled 判定阈值 |
| `ONTOLOGY_CDC_CIRCUIT_THRESHOLD` | `5` | 连续失败熔断阈值 |
| `ONTOLOGY_CDC_CIRCUIT_COOLDOWN_SECONDS` | `30` | half_open 冷却 |
| `ONTOLOGY_CDC_FALLBACK_PULL_SECONDS` | `300` | fallback-pull 周期（降级通道） |

### 28.6 验收

- `scripts/verify_m3d_streaming_cdc.py` **PASS=46/FAIL=0**（临时 DATA_DIR＋三进程内 ControllableMockSystem（cursor/mq/binlog 各一）＋TestClient；确定性设计：Phase A 全部 TP 走手动 poll（`ONTOLOGY_CDC_ENABLED=false` 不起后台循环），Phase B 起真实 `_cdc_loop` 后台线程（1s 节拍）验证自动熔断/续消费，零手动 poll）：TP-12-01（三通道增/改/删＋关系＋`_source.kind=cdc`）、TP-12-02（源端 offset 重置 → dup/stale 零副作用）、TP-12-03（内容值不落盘负向断言）、TP-12-04（stalled/lag/熔断状态机）、TP-12-05（409 not_supported 降级：read_calls 不变＋fallback pulled=3＋联邦读三系统 covered＋源端切 cursor 后 auto 重探测）、TP-12-06（三通道均实际消费）、TP-12-07（健康视图 REST/MCP 同口径＋404/not_found 契约＋disabled）、TP-12-08（键重命名 → schema_change 人工候选＋key 漂移停更＋门禁拦截＋field_map 修复（PUT 全量）＋schema-check 归零＋resolve 恢复续消费；plm 新增未映射字段仅 new_unmapped 不停更）、EP-12-01（手动断流恢复无重复＋后台自动熔断 open→half_open→closed 续消费 applied 仅 +1）、EP-12-03（350 洪峰 4 批零丢失零重复）。
- 回归：L5 `backend/tests` **93/93**；M3-A **47/47**（TP-11-11 `cdc_status` 断言由占位 `planned_m3d` 更新为状态机真实值 `disabled`——该用例连接未启用 CDC）；M3-C **56/56**；VS2-00 **50/50**。
- mock 保真注记（如实标注）：`ControllableMockSystem` 的 schema rename **不更新 `key_field`**（保持 M3-A 已验证语义：重命名后的新键名按 `new_unmapped` 提示）；因此键重命名后向该源写数据，payload 须同时携带旧键名（mock 按 `key_field` 取 key 的简化）。

## 二十九、Action 回写风险分级（V2-13，M3-E，2026-11-12）

> V2 需求「回写风险分级」＋「三类回写统一入审计」的独立落地切片。MVP 护栏（单 Action 人工确认）升级为**按风险分级的自动/人工混合策略**；端点与字段详见 §6.2 / §11.2。

### 29.1 风险分级矩阵（`risk_level`：low / medium / high，默认 medium）
| 风险级 | 触发后行为 | 人工介入 |
|---|---|---|
| `low` | 映射/幂等门禁（dry-run 可先跑）通过 → **直接自动回写**（`auto_executed=true`） | 无 |
| `medium` | **AI 三条件评估**：无误伤外部影响（`no_unexpected_external_impact`）＋可原子（`atomicity`）＋可完整（`completeness`）→ 通过自动回写、未通过升级人工 | 仅评估未通过/无法判断时 |
| `high` | 仅生成 `confirmation_token` 待确认，**未确认不回写** | 必须人工确认 |

- **AI 三条件评估**（medium）：LLM 输出结构化 JSON 三条件＋rationale；**评估报告随执行日志留痕**（`log.evaluation`：verdict/conditions/source/model/evaluated_at）并在响应返回 `evaluation`。**失败≠通过**：LLM 异常/超时（`WRITEBACK_AI_TIMEOUT_SECONDS`）→ `verdict=undecidable, source=unavailable`；条件为 null（无法判断）→ `undecidable`；任一条件 false → `fail`——三种情形一律**升级人工**（`escalated=true`＋`confirmation_token`，不落外部调用），升级后人工确认仍可通过（人工判断优先）。
- **签核标识**（high 与人工接管路径）：`signer = { user_id, username, role, signed_at }`（身份＋时间戳），随日志与审计留痕；MCP 触发时签核身份记为 `mcp`。
- **确认超时**：待确认 token 超过 `WRITEBACK_CONFIRM_TTL_SECONDS`（默认 3600s）→ confirm 返回 `cancelled=true, cancel_reason=confirmation_timeout`（记录操作人，不回写）。

### 29.2 风险等级管控（仅管理员，防降级绕过）
- 专用端点 `PUT /api/actions/{id}/risk-level`（body `{ risk_level, reason }`）：**非管理员 403 `FORBIDDEN`**（审计 `action_risk_level_denied`）；管理员成功（审计 `action_risk_level_change`，detail 含 from/to/**downgrade** 标记）；目标等级与当前相同 400 `NO_CHANGE`。
- **常规 `PUT /api/actions/{id}` 携带 `risk_level` 变更一律 403 `RISK_LEVEL_LOCKED`（含管理员）**——降级只能走专用端点留痕。
- 每次调整追加 `risk_level_history`（ts/from/to/by/reason/downgrade）。

### 29.3 横切护栏（三级同等生效）
- **幂等**：`idempotency_key` 渲染后写入外部请求头 `Idempotency-Key`＋本地日志；**已生效（success/simulated）回写**重复触发/确认/重放 → `idempotency_hit=true`、零新外部调用；**失败不阻塞重放**；low 风险要求幂等键可解析（空键/不可解析 → 门禁失败）。
- **指数退避重试**：外部 5xx/网络错误按 1s×2^n 退避重试 `ACTION_MAX_RETRIES` 次（默认 2）；重试复用同一幂等键。
- **熔断**：按目标连接（MCP 连接 ID / webhook URL）独立计数；连续 `ACTION_BREAKER_FAILURE_THRESHOLD`（默认 5）次确认级失败 → OPEN，期间触发**直接失败**（`circuit_open=true`、零外部调用）＋告警（审计 `action_circuit_open`，detail.alert）；冷却 `ACTION_BREAKER_COOLDOWN_SECONDS`（默认 120s）后 HALF_OPEN 单探测，成功→CLOSED、失败→OPEN 重置。
- **外部失败**：重试耗尽 → 日志 `outcome=failed`（含 error/attempt），可经 29.4 重放。

### 29.4 失败场景重放
`POST /api/actions/{id}/logs/{log_id}/replay`：以原 `planned_payload`＋幂等键重新执行（同样过门禁/熔断/退避）；仅 `failed/cancelled/gate_failed` 日志可重放；**已生效（success/simulated）→ 409 `REPLAY_NOT_ALLOWED`**；响应含 `replay_of`（原日志 ID）与签核标识。

### 29.5 三类回写统一审计
- 引擎对**每次真实回写尝试**（含幂等命中）记录 `action_writeback`（**API/MCP 入口一致**，路由不重复记录），`detail` 固定含：`risk_level`（low|medium|high）、`trigger_source`（api|mcp|reject|replay）、`signer`（签核人 username，自动路径为 null）、`signer_at`、`identity`（mapped|none）、`auto`/`auto_reason`、`evaluation_verdict`、`replay_of`、`idempotency_hit`、`circuit_open`、`cancel_reason`（cancelled 时）。
- 取消/拒绝同样入审计：`trigger_source=reject`（detail 含 reject_reason）/ `cancel_reason=confirmation_timeout`。
- `GET /api/audit` 新增过滤参数 `risk_level` / `trigger_source` / `signer`（可组合，与既有 action/project_id/actor 叠加）——支撑按**等级、触发来源、签核人**检索三类回写记录。
- 其它事件：`action_execute`（触发）、`action_risk_level_change` / `action_risk_level_denied`（等级管控）、`action_circuit_open`（熔断告警）。

### 29.6 配置（环境变量）
| 变量 | 默认 | 说明 |
|---|---|---|
| `ONTOLOGY_WRITEBACK_ENABLED` | `false` | 真实回写总开关（默认关：展示模式 `outcome=simulated`、零外呼） |
| `ONTOLOGY_WRITEBACK_CONFIRM_TTL_SECONDS` | `3600` | 待确认 token 有效窗口（秒） |
| `ONTOLOGY_WRITEBACK_AI_TIMEOUT_SECONDS` | `30` | 中风险三条件评估 LLM 超时（秒；超时→undecidable 升级人工） |
| `ONTOLOGY_ACTION_MAX_RETRIES` | `2` | 外部 5xx 指数退避重试次数 |
| `ONTOLOGY_ACTION_BREAKER_FAILURE_THRESHOLD` | `5` | 连续失败熔断阈值（按目标连接） |
| `ONTOLOGY_ACTION_BREAKER_COOLDOWN_SECONDS` | `120` | 熔断冷却窗口（秒，之后 HALF_OPEN 单探测） |

### 29.7 验收
- `scripts/verify_m3e_writeback_risk.py`（backend/ 下运行，临时 DATA_DIR＋4 进程内可控外部 mock＋LLM 三条件桩＋admin/modeler 双角色）**149/149 通过**：TP-13-01 低风险自动（无人工、dry-run 门预览）／TP-13-02 中风险三条件（通过自动＋报告随日志留痕、未通过升级）／TP-13-03 高风险人工确认＋签核标识（身份+时间戳）／TP-13-04 等级仅管理员（非管理员 403＋审计、管理员成功＋history 降级标记、常规端点 `RISK_LEVEL_LOCKED`）／TP-13-05 幂等·退避·熔断**三级同等**生效／TP-13-06 统一审计组合检索（risk_level×trigger_source×signer，admin-only 守卫）；TCE-13-01 门失败不回写（原因留痕）／TCE-13-02 AI 失败·无法判断升级（不自动执行，失败≠通过）／TCE-13-03 拒绝·超时取消（原因＋操作人）／TCE-13-04 失败重放（幂等键复用、已生效拒绝重放 409）。
- 回归：L5 `backend/tests` **93/93**。

## 33. 联邦读成本与派生图（V2-04 源连接型渠道 / M4-A④，2026-11-13）

> M4-A④ 联动交付 TP-04-06（批量联邦读＋成本提示＋派生图）与 EP-04-03（成本确认可取消；部分源失败不产生半口径）。§18 能力层既有端点不变，本节为**增量契约**。
> 数据边界：联邦读值仅作为本次计算的临时输入（不落库）；派生值落派生图（`derived_values`，`derived=true / authoritative=false`），**不写权威实例存储、不写回源系统**。

### 33.1 成本确认契约（409 → 重试）

| 步骤 | 行为 |
|---|---|
| 1 | `POST /api/capabilities/{cap_id}/execute`（或 `/execute/batch`）存在源连接型实例且 `cost_confirmed` 缺省（false）→ **409 `COST_CONFIRMATION_REQUIRED`**，`error.details` 内嵌完整成本预览（同 33.2 响应体） |
| 2 | 调用方展示提示（含 `cost_hint` 文案、分系统实例数、预计读取次数） |
| 3 | 确认 → 原请求体追加 `cost_confirmed: true` 重试；取消 → 不发请求（可取消、零副作用） |

- 预览端点（纯只读，可先行调用）：`POST /api/capabilities/{cap_id}/execute/preview`，body `{limit?: int=1000, offset?: int=0, instance_ids?: string[]}`。
- 严格模式：仅 `mode=federated` 视为成功；回退底（legacy_local/fallback/无键）**不**作为能力输入，失败上抛 422 `CONTENT_UNAVAILABLE`（防半口径，EP-04-03）。
- 上传型实例走本地渠道；对上传型实例显式 `federated=true` → 422 `CHANNEL_MISMATCH`。
- 审计：`capability_federated_preview`（预览）、`capability_execute` / `capability_execute_batch`（detail 含 `federated` 布尔）。

### 33.2 预览响应（`data`）

```json
{
  "capability_id": "cap_...", "capability_name": "v204_margin_fee", "capability_version": "1.0",
  "object_type": "Order",
  "total_instances": 4, "local_instances": 1, "federated_instances": 3,
  "systems": [{"connection_id": "conn_...", "name": "V204 mock ERP", "instances": 3}],
  "required_attrs": ["amount"],
  "total_federated_reads": 3, "est_scale": 3,
  "confirm_required": true, "cancelable": true,
  "cost_hint": "批量执行需 3 次联邦读（跨 1 个源连接）；读取受源端权限与限速约束，确认后方可执行（可直接取消）。"
}
```

### 33.3 执行响应增量字段

**单实例 `execute`（200 `data` 新增）**：

| 字段 | 说明 |
|---|---|
| `input_source` | `server_federated_read`（平台代读）/ 原 `local`（上传型）；M1-E 显式 `inputs` 覆盖时为 `external_override` |
| `inputs_persisted` | 联邦读恒 `false`（不落库） |
| `federated` | `{source_connection, connection_name, resolved_as, fetched_at, as_of, mode}` |
| `derived` | 非 dry_run 时 `{id, authoritative: false, note}`；dry_run 为 null |
| `trace.inputs[*]` | 联邦读输入补 `source_channel: "federated_read"` / `source_system`（连接显示名）/ `fetched_at`；`trace.federated` 汇总块 |

**批量 `execute/batch`（200 `data` 新增）**：

| 字段 | 说明 |
|---|---|
| `federated` | `{required, success, failed, systems: [{connection_id, name, ok, failed}]}` |
| `partial_failure` | `failed > 0` 时为 true（部分源失败） |
| `items[*].status` | 新增 `federated_failed`（该实例回源失败：`value=null`、**无派生值**、不写回） |
| `items[*]` | 联邦成功项补 `source_system` / `fetched_at` / `federated` / `derived`（摘要，同单实例） |

### 33.4 派生图查询

`GET /api/capabilities/{cap_id}/derived?instance_id=&object_type=&limit=100` → 列表信封 `items`（按 `executed_at` 倒序）。单条记录：

```json
{
  "id": "dv_<cap_id>_<instance_id>_<ts15>",
  "capability_id": "cap_...", "capability_version": "1.0",
  "instance_id": "rec_...", "object_type": "Order", "output_attribute": "marginFee",
  "value": 5.55, "derived": true, "authoritative": false,
  "derived_note": "派生数据，非权威（存派生图；不写权威实例存储，不写回源系统）",
  "execution_channel": "api", "trigger_source": "manual", "executed_at": "...",
  "source_connection": "conn_...", "connection_name": "V204 mock ERP",
  "resolved_as": "viewer", "fetched_at": "...", "trace": { "...": "四要素＋federated 块" }
}
```

### 33.5 TP-21-08 数据健康扩展四维（§27 `evaluate` 响应 `data.extensions`）

各维度**独立降级**（依赖缺失 → `rate=null`＋`reason`，不 500、不阻断四维主评估）：

| 维度 | 口径（`caliber` 随响应返回） |
|---|---|
| `dictionary_coverage` | 本体对象属性绑定字典词条（object_type 匹配或全局词条）占比 |
| `cross_system_key_conflict` | 同 (object_type, stable_key_value) 来自 ≥2 真实连接且本地快照值相异；源连接型无本地内容值（INV-1），仅按键/关系快照比较 |
| `instance_alignment` | schema 级：被已生效（approved）对齐声明覆盖的对象类型占比（实例级对齐见冲突率维度，不重复计算） |
| `lineage_completeness` | 来源系统＋导入批次＋取数时间＋字段映射齐全度（按 `_source`/candidate mapping 判定） |

### 33.6 验收

- `backend/tests/test_v2_04_federated.py` **9/9**（mock 源系统经真实 HTTP MCP read 回源；临时 DATA_DIR）：TP-04-06 成本预览/409 未确认/确认执行（trace 原始值含源系统＋fetched_at）/派生图落库非权威/不写权威存储与源系统/批量部分源失败（EP-04-03：`federated_failed` 无值无派生、`partial_failure=true`）/显式 inputs 覆盖（M1-E 不代读）/TP-21-08 扩展四维/TP-02-12 派生非权威标记。
- 回归：L5 `backend/tests` **127/127**（基线 118＋本片 9）。
- 前端：能力面板「成本预览」按钮＋执行 409 成本确认流（可取消）＋派生标记（单实例结果区/批量行）。

## 34. 开放查询接口（V2-15 / M4-B，2026-11-13）

三接口均受 V2-05 权限约束（read 动作：未登录 401 / 权限不足 403）；目标本体须**已发布**（`status=active`），未发布/不存在 → 同文案 404「本体不存在或未发布」（不暴露存在性，TCE-15-02）。查询统一限定目标本体**命名图** `urn:ontology:<ontology_id>`，不支持跨图/外联。

### 34.1 `POST /api/query/sparql`

请求体 `{"ontology_id": "...", "query": "SELECT ..."}`。**仅 SELECT**（只读；ASK/CONSTRUCT 不开放 → 422 `QUERY_TYPE_NOT_ALLOWED`）。护栏：

| 场景 | 响应 |
|---|---|
| SPARQL 语法错误 | 422 `QUERY_SYNTAX_ERROR`（标准语义，message 含解析器错误位置） |
| `GRAPH` / `FROM` / `USING NAMED` / `SERVICE` 子句 | 422 `CROSS_GRAPH_FORBIDDEN`（解析前拦截，fail-closed，TC-15-04） |
| 无 `LIMIT` | 自动注入默认 `LIMIT 1000` |
| `LIMIT` 超上限 | 钳制到 `LIMIT 5000` |

响应（成功信封）：

```json
{
  "graph": "urn:ontology:<ontology_id>",
  "count": 12, "limit": 1000,
  "results": [{"s": "...", "p": "...", "o": "..."}],
  "provenance": {"schema": "本体 schema 三元组", "snapshot": "键/关系快照", "upload": "上传型字段值"},
  "data_boundary": "本图仅含：schema＋关系快照＋上传型值；源连接型非键内容未入图，走 MCP 联邦读"
}
```

图内容（TC-15-01/05/06）：schema 三元组（本体翻译）＋实例键/关系快照＋**上传型字段值**；源连接型实例的非键属性不入图（INV-1/INV-5）。

### 34.2 `GET /api/query/instances`

查询参数：`ontology_id`（必填）、`object_type`、`filter`（JSON 对象字符串，实例字段精确匹配）、`page`/`pageSize`（≤200）。返回列表信封 `items/total/page/pageSize`，每行：

```json
{
  "id": "rec_...", "ontology_id": "...", "object_type": "Order",
  "object": {"id": "Order", "name": "订单", "stable_key": "orderCode", "source": "schema"},
  "channel": "upload|federated", "stable_key_value": "...", "imported_at": "...",
  "instance": {"...": "可见性过滤后的字段值"},
  "_field_sources": {"orderCode": "upload", "customer": "snapshot"},
  "_content_boundary": {"restricted_fields": ["amount", "note"], "hint": "..."},
  "_content_restricted": true
}
```

- 字段来源标记（TC-15-06）：`object.source="schema"`；`_field_sources` 值 ∈ `upload`（上传型内容可读时）/ `snapshot`（键＋关系快照）。
- 数据边界（TC-15-05）：源连接型行 `instance` 仅键/关系快照，`_content_boundary.hint` 指向 MCP 联邦读；上传型行不可读时（V2-06：非上传者/非 admin/不在显式开放范围）同样仅快照，`hint` 指向内容开放流程。
- 上传型读权限（TC-15-07，复用 V2-06）：上传者 / admin / `content-open` 开放范围可读，其余默认不可读（开放端点见 §26）。

### 34.3 `POST /api/query/graphql`

请求体 `{"ontology_id": "...", "query": "...", "variables": {...}}`。**响应为 GraphQL 原生格式** `{"data": ..., "errors": [...]}`（非平台 success 信封）。schema 由本体**动态生成**（按本体缓存）：

- `query.ontology { id name objectTypes { id name stableKey attributes { id dataType required } relations { id targetObject cardinality } } }`
- 每对象类型一个实例列表字段（字段名为对象 id 净化）：`Order(id: "...", filter: {...}, limit: Int, offset: Int) { ... }`
- 实例字段：`id` / `channel` / `stableKey`、属性字段（按属性 id 命名，类型按本体 data_type 映射）、关系字段（String，值＝目标实例 stable_key 值）、`_fieldSources { name source }`、`_contentBoundary { restrictedFields hint }`
- introspection 仅暴露**已发布**本体 schema（TCE-15-03）：查询草稿本体直接 404、类型信息不可得；行数护栏 `limit ≤ 200`

### 34.4 验收

- `backend/tests/test_v2_15_query.py` **9/9**（临时 DATA_DIR、file 模式图）：TC-15-01 命名图查询（schema＋关系快照＋上传型值同图）/ TC-15-02 REST（对象类型＋条件＋分页）＋GraphQL（动态 schema＋实例查询）/ TC-15-03 401/403（三接口一致）/ TC-15-04 跨图子句拒绝（`CROSS_GRAPH_FORBIDDEN`）＋本图仅本本体实例 / TC-15-05 源连接型非键内容不返回（SPARQL 图无值＋REST/GraphQL 边界提示）/ TC-15-06 三类来源标记 / TC-15-07 上传型默认不可读→显式开放后可读 / TCE-15-01 语法错误标准语义＋行数上限（1000/5000，GraphQL 200）/ TCE-15-02 未发布→404 不暴露存在性 / TCE-15-03 introspection 仅已发布。
- 回归：L5 `backend/tests` **138/138**。

## 35. V2-16 推理引擎接口（M4-C，2026-11-16）

推理双引擎（local rdflib / Fuseki 远程）与推理图范围检查。§4 `GET /api/ontologies/{id}/inference` 增加可选查询参数 `engine=local|fuseki`（缺省跟运行时引擎配置）；响应新增 35.4 所列 V2-16 字段。

**依赖事实（2026-11-16 实测，Jena 5.1.0）**：Fuseki 数据集无法挂载物化推理器（TDB2/TDB1/通用/内存装配器均无 reasoner 属性，OWL2-RL 模块不存在，`DatasetRDFS` 未注册——详见 `backend/fuseki-config.ttl` 头部注记），纯远程 OWL2-RL 推理不可行。故「远程管道」为**混合模式**：本地构建命名图（schema＋关系快照＋上传型值，`build_full_graph` 同口径）→ 推送远端命名图（先清空再载入，持久化）→ 闭包由平台推理核心计算（`local_materialize`，与本地引擎同一闭包集，两模式 steps 逐字段一致）→ 派生三元组写回远端物化（SPARQL 可直接查）→ COUNT 读回验证（不符 → `fuseki_verify_failed` 降级）。远程管道的价值＝推理结果在远端物化存储＋读回一致性验证，**不是**「远程推理快于本地」（远程时延含本地闭包计算＋HTTP 往返＋TDB2 写入开销，见 TC-16-05 基线）。

### 35.1 `GET /api/reasoning/engine`

当前生效引擎（read 权限）。响应（success 信封）：

```json
{
  "engine": "local", "source": "default",
  "env_engine": null,
  "fuseki": {"base_url": "http://localhost:3030", "dataset": "ontology", "reachable": true}
}
```

优先级：运行时配置 `data/reasoning_engine.json`（`source=runtime`）＞ 环境变量 `ONTOLOGY_REASONING_ENGINE`（`source=env`）＞ 缺省 `local`（`source=default`）。`fuseki.reachable` 为连通探测结果（供前端展示）。

### 35.2 `PUT /api/reasoning/engine`

运行时切换引擎（write 权限，401/403 同 V2-05）。body `{"engine": "local"|"fuseki"}`，非法值 → 422 `VALIDATION_ERROR`。响应同 35.1（`source=runtime`）。

### 35.3 `GET /api/reasoning/scope/{ontology_id}`

推理图范围检查（TC-16-04 负向断言；read＋schema 可见性）。`?project_id=`。响应（success 信封）：`ok`（无违规）/ `graph{uri,triples,schema_triples,instance_triples}` / `instances{total,upload,source_connection}` / `stats{type_label_triples,relation_edge_triples,upload_value_triples,other_triples}` / `violations[]`（源连接型实例的非键内容三元组逐条列出，`reason_zh` 说明）。

### 35.4 推理响应 V2-16 字段

`GET /api/ontologies/{id}/inference`（及别名 `GET /api/inference/trace/{id}`）响应（success 信封）新增：

| 字段 | 说明 |
|---|---|
| `engine` | 实际使用引擎（`local`/`fuseki`） |
| `requested_engine` | 请求引擎（显式 `engine` 参数＞运行时配置） |
| `degraded` | 是否自动降级本地（请求 fuseki 且失败时为 `true`） |
| `degrade_reason` | 原因码：`fuseki_unreachable` / `fuseki_update_failed` / `fuseki_query_failed` / `fuseki_query_timeout` / `fuseki_verify_failed`；未降级 `null` |
| `hint_zh` | 降级提示文案（前端展示）；未降级 `null` |
| `remote` | local 引擎为 `null`；fuseki 引擎含 `base_url/dataset/graph/pushed_triples/materialized_triples/closure_triples`（恒等 `pushed+materialized`）/`verified(true)`/`closure_computation("local")`/`extra_inferences`（当前实现恒 0，诊断性字段） |

### 35.5 验收

- `backend/tests/test_v2_16_reasoning.py` **11/11**（mock Fuseki＝纯 HTTP ThreadingHTTPServer，TDB2 同语义：DELETE 清空＋INSERT 追加＋COUNT 计存储三元组）：TC-16-01 引擎切换（runtime/env/default 三级优先）/ TC-16-02 两模式 steps 逐字段一致＋remote 契约 / TC-16-03 宕机降级（`fuseki_unreachable`＋hint_zh）/ TC-16-04 范围负向断言 / TC-16-05 混合管道契约（`closure_computation=local`、`verified`、计数恒等）/ TCE-16-01 部分失败（update/query 失败码）/ 读回验证失败降级（`fuseki_verify_failed`）。
- TC-16-05 时延基线 `data/datasets/v2/reasoning_benchmark_baseline.json`（3 次中位数，目标值不冻结；真实 Fuseki 实测 remote ≈ 62× local，主因两次 TDB2 大写入放大——基线如实记录，不断言远程优于本地）；基准脚本 `scripts/bench_v2_16_reasoning.py`。
- 回归：L5 `backend/tests` **149/149**。

## 36. V2-17 SHACL 校验引擎接口（M4-D，2026-11-16）

SHACL 校验双引擎（local pyshacl / Jena SHACL）。统一入口 `jena_adapter.client.shacl_validate(data_graph, shapes_graph)` 升级为双引擎分发层——签名不变，入库批量校验（`ingestion.approve`）、实例更新预检（`validate_instance`，422 details）、前端展示全部复用同一结果结构；成功返回 dict 时附带 36.3 所列 V2-17 字段。

**依赖事实（2026-11-16 实测，Jena 5.1.0）**：Fuseki standalone fat jar（`deps/apache-jena-fuseki-5.1.0/fuseki-server.jar`）不含 ARQ CLI 主类（`org.apache.jena.sparql.ARQ` 不存在），且 SHACL HTTP 服务端点（`SHACL_Validation` servlet）未注册进默认服务组——「Fuseki SHACL 扩展执行路径」不可行。但 jar 内置完整 Jena SHACL 引擎（`org.apache.jena.shacl`，5.1.0 新实现，183 个 SHACL 类）与 riot/IRI 基础设施。故「Jena 侧」＝**Java 单文件源启动子进程**（`java -Xmx1g -cp fuseki-server.jar backend/jena_adapter/java/ShaclEval.java shapes.nt data.nt`）执行 Jena SHACL 引擎——与推理服务（Fuseki）同一 Jena/RDF 栈、同一形状文件（形状版本一致，TP-17-02）。输出首行 `CONFORMS=true|false`＋报告图 NT，报告图经与本地路径**同一函数** `_parse_shacl_report` 解析（格式天然一致）。开销诚实口径：每次校验＝JVM 启动（约 1–3s）＋两图 NT 序列化/反序列化＋引擎执行，**不断言 Jena 快于本地**（TC-17-05 基线如实记录）。

### 36.1 `GET /api/shacl/engine`

当前生效 SHACL 校验引擎（read 权限）。响应（success 信封）：

```json
{
  "engine": "local", "source": "default",
  "env_engine": null,
  "jena": {"available": true, "detail": "ok"}
}
```

优先级：运行时配置 `data/shacl_engine.json`（`source=runtime`，tmp＋os.replace 原子写）＞ 环境变量 `ONTOLOGY_SHACL_ENGINE`（`source=env`）＞ 缺省 `local`（`source=default`）。`jena.available` 为 Jena 侧执行器可达探测（fat jar 存在＋PATH 有 JDK 11+ `java`）；`detail` 为探测说明/不可用原因（前端展示）。

### 36.2 `PUT /api/shacl/engine`

运行时切换引擎（write 权限，401/403 同 V2-05）。body `{"engine": "local"|"jena"}`，非法值 → 422 `VALIDATION_ERROR`。响应同 36.1（`source=runtime`）。

### 36.3 SHACL 校验结果 V2-17 字段

`shacl_validate` 成功返回 dict 时在既有 `{valid, violations:[{severity,path,focus_node,message}]}` 基础上追加：

| 字段 | 说明 |
|---|---|
| `engine` | 实际使用引擎（`local`/`jena`） |
| `requested_engine` | 请求引擎（运行时配置值） |
| `degraded` | 是否自动降级本地 pyshacl（请求 jena 且任一环节失败时 `true`） |
| `degrade_reason` | 原因码：Jena 侧失败原因（jar 缺失/java 缺失/进程失败/超时/输出格式异常等）；未降级 `null` |

local 为缺省路径且 pyshacl 缺失时仍返回 `None`（调用方回退结构校验——原契约不变）。违规明细 message 取自平台形状的中文 `sh:message`（属性/关系 PS 的约束摘要，pyshacl 与 Jena 同取形状值覆盖引擎默认模板）→ 两引擎违规明细（severity/path/focus_node/message）四元组可逐条一致比对（TC-17-01）；Jena 路径对完全相同的重复行（同 PS 多约束同时失败）做规范化去重。

### 36.4 验收

- `backend/tests/test_v2_17_shacl.py` **11/11**：引擎开关（GET/PUT＋非法 422＋runtime/env/default 三级优先）/ TC-17-01 双跑违规明细一致（jena 子进程路径实测，四元组逐条相同）/ TC-17-02 格式统一（422 明细 `validate_instance` 同源）/ TC-17-03 执行器不可用回退（degraded＋原因）/ 超时回退（TCE-17-02，入库门不悬空）/ jena 路径成功打标（engine=jena、degraded=false）/ TC-17-04 校验范围负向断言（非 schema 字段不入图、不产生校验）/ TC-17-05 基线 JSON 结构 / TCE-17-01 全违规批次零入库（approve → imported=0＋violations 明细完整＋实例库无记录）。
- TC-17-05 时延/吞吐基线 `data/datasets/v2/shacl_benchmark_baseline.json`（1600 实例/9590 三元组/注入 20 条违规，3 次中位数，目标值不冻结；local 中位 976.5ms、jena 子进程中位 3372.5ms——JVM 启动＋NT 序列化开销如实记录，**不断言 Jena 快于本地**；违规明细 20/20 一致 `violations_consistent=True`）；基准脚本 `scripts/bench_v2_17_shacl.py`。
- 回归：L5 `backend/tests` **160/160**（149 既有＋11 新增）。

## 37. MCP stdio 接入（V2-18 / M4-E，2026-11-16）

平台原生 MCP **stdio transport**（`backend/mcp_stdio_server.py`）：本地 AI 客户端（Cursor / Claude Desktop / WorkBuddy 等标准 stdio MCP 客户端）以**子进程**方式拉起本脚本，经 stdin/stdout 与客户端做完整 JSON-RPC 交互（`initialize` / `notifications/initialized` / `tools/list` / `tools/call`）。与 §5/§11 的 HTTP（streamable-http + sse 兼容）传输**并存**，能力集、鉴权、发布态语义完全一致。

**依赖事实（2026-11-16）**：mcp SDK 2.3.0 提供 `MCPServer.run_stdio_async()`（server 侧）与 `mcp.client.stdio.stdio_client`（客户端测试驱动），无需新增依赖；stdio 子进程独立于 FastAPI，共享同一 `DATA_DIR` 与 `McpServer` 单例（`get_mcp_server()`），故工具注册/发布态/token 语义与 HTTP 天然一致。

### 37.1 入口脚本与用法

- 入口：`backend/mcp_stdio_server.py`（`python -X utf8 backend/mcp_stdio_server.py --project <pid> --token <mcp_token>`）。
- 客户端 mcp.json 示例（`type: stdio`；**不要写 env 字段**——Node spawn env 为整体替换，写 env 会丢 SystemRoot，Windows 下 Python import asyncio 抛 WinError 10106，宿主只显示"连接失败"无日志）。
- token 经命令行 `--token` 传入（MCP stdio 下无 HTTP header；平台 token 从 `data/projects/<pid>/mcp_tokens.json` 持档，登录 MCP 接入页可查看/复制，见 §5.2）。

### 37.2 Token 鉴权（与 HTTP 401 语义一致）

启动时先从平台 `mcp_tokens.json` 读取预期 token（`McpServer._token_record`，与 HTTP 同源）。以下情况**进程拒绝启动**（`sys.stderr.write` 说明 + `return 1`）：

| 情况 | 行为 |
|---|---|
| 项目未配置 token（无文件/无 `default` 记录，`expected==''`） | 拒绝启动（等效 http 未鉴权 401） |
| `--token` 未提供 | 拒绝启动 |
| `--token` 与预期不一致 | 拒绝启动（`secrets.compare_digest` 恒定时间比较） |

客户端 `initialize` 阶段即因连接被拒而抛异常（TC-18-03）。

### 37.3 工具能力集（与 HTTP 一致）

复用 `mcp_server._register_tools(owner, project_id, m)` 注册与 HTTP 端点同一套工具——不复制、不偏斜。工具集含对外契约 `TOOLS_CONTRACT`（§11.2 所列 10 个：`ontology_query/inference_trace/instance_get/action_invoke/term_lookup/capability_call/alignment_candidates/alignment_declarations/fusion_requests/fusion_query`）＋扩展工具 `lineage_get/quality_health/connection_health`，合计 13 个。`tools/list` 的 name 集合与 HTTP 注册全集一致（TC-18-02）。未发布/不存在的本体经工具层 `_require_published` 拒为 isError（`CODE: message`），与 HTTP `_not_published` 语义一致（TC-18-03）。

### 37.4 日志与 stdio 约束

stdio 传输是「进程＝会话」：**stdout 只能承载 JSON-RPC 帧**，所有日志必须写 stderr。脚本内 `_force_logging_to_stderr()` 遍历 root＋所有命名 logger（`logging.Logger.manager.loggerDict`）＋`lastResort`，把指向 stdout 的 `StreamHandler` 一律重定向到 stderr，否则污染管道致客户端解析失败（这是 M4-E 实测发现并修复的关键坑）。

### 37.5 会话清理与容错

- 客户端异常断开（半开管道）→ `run_stdio_async()` 读到 EOF 正常返回，进程随之退出——进程生命周期即会话清理，无残留进程/句柄（TCE-18-01）。
- 非法 JSON-RPC / 异常请求走 `except Exception` 捕获，不导致进程崩溃（TCE-18-02）。
- 兼容期内与桥接脚本 `mcp_stdio_bridge_v2.py`（HTTP 透传桥，见 §5 相关）并存可用，原生入口为默认（TC-18-04）。

### 37.6 验收

- `backend/tests/test_v2_18_stdio.py` **6/6**：TC-18-01 全链路（`stdio_client` 直连 initialize/list_tools/call_tool 返回本体）/ TC-18-02 工具能力集一致（契约子集＋平台注册全集）/ TC-18-03 无效/空 token 拒绝启动（`pytest.raises`）＋未发布本体 isError / TC-18-04 桥接并存 / TCE-18-01 断开清理（再次拉起可用）/ TCE-18-02 非法请求不崩溃。
- 回归：L5 `backend/tests` **166/166**（160 既有＋6 新增）。
- 用例登记：docs/V2-测试用例.md 十九 TC-18-01~04/TCE-18-01~02（含执行结果行）；验收点 TP-18-01~04 / EP-18-01~02（docs/V2-测试大纲.md）。

## 38. JSONL 旁路操作日志（V2-10 / M4-G，2026-11-16）

> V2-10 需求：把三类「打到系统外的真实操作」统一追加到 append-only JSONL **旁路日志**（与 V2-09 审计不同：审计回答"谁在何时改了什么"，旁路日志回答"当天实际打到外部系统的所有写/读操作"，供运维按天回放对账）。**旁路非主存储**：写失败不影响主流程（主流程仍走 Jena/Neo4j/PG）；append-only + 哈希链，无修改/删除接口。

### 38.1 存储与 schema

- 文件：`data/sidecar/sidecar.jsonl`（单文件 JSON Lines，按行追加，永不修改/删除）。
- 统一 schema（每行一个 JSON，UTF-8）：

```json
{
  "id": "3f9a...",                    // 记录 id（uuid 前 12 hex）
  "time": "2026-11-16T14:03:05+08:00",// 事件时间（ISO 带时区）
  "actor": "alice",                    // 操作者（无则 "-"）
  "type": "ontology_change",           // 事件类型（见下）
  "project_id": "p1",
  "target_type": "ontology",           // 对象类型（ontology/object/action/source_connection）
  "target_id": "ont-1",
  "payload": { ... },                  // 事件体（按 type 而异）
  "result": { ... },                   // 结果体（按 type 而异）
  "prev_hash": "sha256..."             // 上一行整行哈希（首行为 "0"*64，哈希链）
}
```

- **事件类型（`type`）**：
  | type | 触发点 | payload 要点 | result 要点 |
  |---|---|---|---|
  | `ontology_change` | 本体/对象 创建·更新·删除（`router_ontologies`） | `{action: create/update/patch_object/delete, name?, ontology_id?, instances_deleted?}` | `{}` |
  | `action_execution` | Action 回写执行（`action_engine._do_writeback`） | `{action_id, kind, invoke_url, idempotency_key, risk_level, trigger_source, display_only}` | `{executed, outcome, log_id, identity, external_status}` |
  | `external_read` | 联邦读成功回源（`content_access.federate_values`） | `{instance_id, key_field, key_value, read_tool, attr_ids, viewer_mode, resolved_as}` | `{values: {...}}` |

### 38.2 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/sidecar` | 组合检索：`type`/`actor`/`project_id`/`target_type`/`target_id`/`target`（模糊）/`day`（YYYY-MM-DD）；分页 `page`/`page_size`（默认 50，≤500）。返回追加序（正序，便于按序回放）`{items, total, page, page_size}` |
| GET | `/api/sidecar/stats` | 统计：`type`/`actor`/`project_id`/`day`；返回 `{total, by_type, by_actor}` |
| GET | `/api/sidecar/replay` | 按天回放：`day` 必填，`type` 默认 `action_execution`；重建当日指定类型事件序列（追加序，供与外部系统实际状态对账）`{day, type, total, items}` |
| GET | `/api/sidecar/verify` | 哈希链完整性校验（TC-10-03）：`{ok, checked, broken_at?, message}` |
| PUT/PATCH/DELETE | `/api/sidecar/*` | **405 `SIDECAR_IMMUTABLE`**（append-only，无修改/删除接口） |

### 38.3 验收

- `backend/tests/test_v2_10_sidecar.py` **12/12**：TC-10-01 三类事件统一 append-only（schema 完整、逐行追加、哈希链起点正确）/ TC-10-01 组合检索（类型/操作者/项目/按天）/ TC-10-01 真实 API 创建本体 → 触发 `ontology_change`（接入点生效）/ TC-10-02 按天回放（当日 Action 追加序）/ TC-10-02 统计（按类型/操作者）/ TC-10-03 哈希链（未篡改 ok、篡改任一行 broken_at 定位）/ TC-10-03 无修改/删除接口 405 / TC-10-03 读取·统计·回放·校验 API / TCE-10-01 写失败不影响主流程（record 吞异常）/ TCE-10-01 Action 执行路径 sidecar 失败不崩 / TCE-10-01 本体变更路径 sidecar 写失败被吞。
- 回归：L5 `backend/tests` **188/188**（176 既有＋12 新增）。
- 用例登记：docs/V2-测试用例.md 二十 TC-10-01~03/TCE-10-01（含执行结果行）；验收点 TP-10-01~04 / EP-10-01（docs/V2-测试大纲.md）。

## 39. K8s 部署与实例存储收敛（V2-20 / M4-H，2026-11-16）

> V2-20 需求：平台整体可部署到 K8s（Helm/kustomize），后端支持多副本，本地文件型实例存储收敛进共享持久存储（Postgres），提供健康检查、扩缩容、滚动更新回滚、持久卷数据保留与故障演练。**本节点主要为部署物与少许可配置项，不新增对外 REST 端点**（除既有 `/health` 作为探针）。

### 39.1 可配置项（新增）

| 配置项 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| 实例存储后端 | `INSTANCE_STORE_BACKEND` | `jsonl` | `jsonl`（MVP 本地文件，单副本）/ `pg`（**收敛进 Postgres，多副本共享一致，TC-20-03**）。K8s 多副本部署应设为 `pg`。 |

> 其余既有配置（`JENA_BASE_URL`/`NEO4J_URI`/`POSTGRES_DSN`/`DATA_DIR`/`LOG_DIR`/`SECRETS_DIR`）在 K8s 场景由 ConfigMap/Secret 注入，见 39.3。

### 39.2 实例存储收敛（PG 后端）

- **实现**：`backend/core/pg_instance_store.py` 的 `PgInstanceStore`（实现同一 `InstanceStore` 抽象，接口语义与 `JsonlInstanceStore` 一致——`insert/get/find/update/update_many/delete/count/all`）。
- **存储**：表 `instance_records(project_id, object_type, id, rec_json JSONB, created_at, updated_at)`，主键 `(project_id, id)`，`rec_json` 存整条 record（与 jsonl 逐行 JSON 兼容）；索引 `(project_id, object_type)`。
- **多副本一致**：`update_map`/`update_many` 用 `BEGIN` → `SELECT ... FOR UPDATE` → 改 → `UPDATE` → `COMMIT`，在 PG 侧加行锁 + 事务，杜绝两个副本基于旧值互相覆盖（**无副本间文件分叉**，TC-20-03 负向断言）。
- **选择器**：`core/instance_store.py#get_instance_store(project_id, backend)`——`backend` 显式传入（`'pg'`）或环境变量 `INSTANCE_STORE_BACKEND=pg` 时返回 `PgInstanceStore`；默认 `jsonl`（向后兼容，L5 全量不改）。表由 `PgInstanceStore` 构造时幂等创建。

### 39.3 K8s 部署物（`deploy/k8s/`）

- **入口**：`deploy/k8s/kustomization.yaml`（默认/演示，backend 单副本）。**生产/多副本**：`deploy/k8s/overlays/prod`（backend 扩到 3 副本 + `INSTANCE_STORE_BACKEND=pg`）。
- **组件**：
  - `base/backend-deployment.yaml`（+`backend-service.yaml`）：后端 Deployment（rollingUpdate maxSurge=1,maxUnavailable=0）、readiness/liveness 探针 `GET /health`（8000）、`backend-data-pvc` 挂 `/app/data`、`backend-secret` 挂 `/app/secrets`。
  - `base/frontend-deployment.yaml`：前端 Deployment + Service（nginx 反代 `http://backend:8000`）。
  - `base/jena-statefulset.yaml`、`base/neo4j-statefulset.yaml`、`base/postgres-statefulset.yaml`：各自 StatefulSet + headless Service + `volumeClaimTemplates`（持久卷数据保留）。
  - `base/configmap.yaml`（依赖服务地址/应用配置/`INSTANCE_STORE_BACKEND`）、`base/secret.yaml`（`NEO4J_AUTH`/`POSTGRES_PASSWORD` 等，Opaque）。
  - `base/storage.yaml`（4 个 PVC：jena/neo4j/postgres/backend-data）。
- **健康检查**：每个工作负载都配 `readinessProbe`+`livenessProbe`；后端用 `GET /health`（检查 Jena/Neo4j/PG 下游），前端用 `/`。

### 39.4 验收

- `backend/tests/test_v2_20_k8s.py` **6/6**：TC-20-03 多副本一致（并发副本写+更新读回一致，无分叉）/ TC-20-03 `get_instance_store(backend='pg')` 与 `INSTANCE_STORE_BACKEND=pg` 返回 `PgInstanceStore` / TC-20-03 `PgInstanceStore` 与 `JsonlInstanceStore` 接口语义一致（行为兼容）/ TC-20-01 部署物结构（Deployment/StatefulSet/Service/PVC/ConfigMap/Secret/Namespace、探针齐全）/ TC-20-02/04/05 与 TCE-20-01~03 由 prod overlay 提供部署基座（扩 3 副本 + pg 收敛）。
- 回归：L5 `backend/tests` **192/192**（188 既有＋4 新增 V2-20）。
- 用例登记：docs/V2-测试用例.md 二十 TC-20-01~05/TCE-20-01~03（含执行结果行）；验收点 TP-20-01~05 / EP-20-01~03（docs/V2-测试大纲.md）。

## 40. 计算过程链 trace + NL 驱动业务动作（V2-22 / M4-J，2026-11-16）

> V2-22 需求：计算能力/动作执行随结果返回统一**过程链 trace**（回应"怎么算出来的"，证据可检索/可导出），并新增**NL 驱动业务动作**端点（业务人员用自然语言提问，既可只读查询，也可触发业务动作）。**设计关键**：`data.trace` 已被能力执行四要素溯源（inputs/null_inputs/lookups/refs）占用，故统一过程链改用独立键 **`process_trace`**，两层并存、互不覆盖；过程链**恒落库**（append-only，逐次一条，`trace_id` 唯一），落库独立于 `include_trace` 参数（服务端审计义务，参数只控制响应是否携带）。

### 40.1 统一过程链结构（`process_trace`）

- **结构**：`{ "trace_id": str, "steps": [ {seq, type, description, details, started_at, finished_at} ] }`。
- **step.type 枚举**：`data_fetch`（从哪个实例的哪个属性取了什么值）/`capability`（哪个能力、版本、输入、lookup 命中、输出值）/`action`（哪个动作、入参、外部响应摘要、结果）/`compute`（和哪个实例的哪个属性、什么操作）/`result`（最终返回）。
- **收敛来源**：`backend/core/trace.py` 的 `TraceBuilder`（白名单校验 step.type）+ `make_capability_steps`/`make_action_steps`/`make_instance_get_steps`/`make_nl_steps` 由各执行结果（四要素溯源 `res["trace"]`/action 结果/instance_get 结果/NL 计划）装配统一 steps。
- **体积与敏感**：`record_trace` 落库时对 steps[].details 做**集合类限量**（前 20 条 + `total`）与**大值截断**（字符串 >2000、detail 体积 >20000 字节）；`Response` 端仍返回全量。
- **证据链关联**：`trace_id` ↔ `run_id` ↔ 动作 `log_id` ↔ `audit_event_id`（互查）。

### 40.2 恒落库（append-only）

- `record_trace(project_id, trace, run_id, log_id, audit_event_id, source)` → `JsonStore("trace_logs", project_id)`，**每次执行追加一条记录，不覆盖历史**。
- **幂等**：相同 `trace_id` 已落库则不重复追加（防止并发/重试叠写）。
- **恒开**：即使响应未带 `process_trace`（`include_trace=false`），服务端仍落库（审计义务），证据不因调用方不传参数而丢失（TC-22-02 负断言）。
- 非目标：不回填历史执行 trace（本需求实施后新执行起生效）。

### 40.3 MCP 工具 `include_trace`（V2-22）

三个工具新增 `include_trace: bool = False` 参数（`mcp_server/_annotate` 更新 schema + `TOOLS_CONTRACT` 同步）：
- `instance_get` → `include_trace=true` 时响应附 `process_trace`（data_fetch + result，`make_instance_get_steps`），落库 `source="mcp:instance_get"`。
- `capability_call` → `include_trace=true` 时响应附 `process_trace`（data_fetch + capability + compute + result，`make_capability_steps`），落库 `source="mcp:capability_call"`；**以 `process_trace` 为独立键，不覆盖四要素 `res["trace"]`**。
- `action_invoke` → `include_trace=true` 时响应附 `process_trace`（action + result，`make_action_steps`），落库带 `log_id`，`source="mcp:action_invoke"`。

### 40.4 REST 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/capabilities/{id}/execute` | 能力执行，响应 `success({**res, "process_trace": trace})`（保留四要素 `res["trace"]`），落库 `source="rest:capability_execute"` |
| POST | `/api/nl/drive` | **NL 驱动**（见 40.5） |
| GET | `/api/trace` | **过程链查看**（仅管理员）：`project_id`/`trace_id`/`run_id`/`log_id` 过滤，分页 `page`/`page_size`（默认 50，≤200），按 `recorded_at` 倒序，返回 `{items:[{trace_id, steps, run_id, log_id, audit_event_id, source, recorded_at}], total, page, page_size}` |
| GET | `/api/trace/export` | 过程链 JSONL 导出（与检索同条件，仅管理员，`application/jsonl`） |
| PUT/PATCH/DELETE | `/api/trace/*` | **405 `TRACE_IMMUTABLE`**（append-only，无修改/删除接口） |

- **权限**：`_require_admin`——`auth_enabled()` 时非 `admin` 角色返回 403 `FORBIDDEN` 并记录 `audit_access_denied`；开发态未启用鉴权则放行（与平台其他端点一致）。trace 查看/导出复用审计权限分级（与 `GET /api/audit` 同源）。

### 40.5 NL 驱动业务动作（`POST /api/nl/drive`）

- **body**：`{question, intent?（'query'/'action' 覆盖意图）, ontology_id?（query 必填）, capability?（action 显式能力）, instance_id?, inputs?, dry_run?}`。
- **意图判别** `_classify_intent(question, override)`：`override` 优先（user 覆盖，确定性/测试）；否则关键词回退（`_ACTION_KEYWORDS` vs `_QUERY_KEYWORDS`，命中多者胜，默认 `query`），来源 `fallback`。`intent_source ∈ {user, fallback}`。
- **query 路径**：`nl_to_sparql`（LLM/回退）→ `sparql_query` 只读执行；返回 `{question, sparql, source, rows, count, kind:"query"}`；`ontology_id` 必填，缺省 422。
- **action 路径**：`_match_capability`（`capability` 显式优先，否则在项目 active 能力中按关键词匹配）→ `CapabilityService.execute(cap["id"], ..., channel="nl", trigger_source="nl", dry_run, inputs)`；中/高危回写走 V2-13 确认流（结果含 `confirmation_token`，人工确认后才回写）。未匹配到能力 → 404。
- **响应**：`success({kind, outcome, trace, intent_source, process_trace})`（`trace` 与 `process_trace` 同值，`intent_source` 也内嵌于 trace 首步 details）。随结果落库 `source="nl:drive"`。

### 40.6 验收

- `backend/tests/test_v2_22_trace.py` **8/8**：TC-22-01 REST execute 返回统一 `process_trace`（steps 结构齐、seq 递增、首 data_fetch 末 result、四要素 `res["trace"]` 保留）+ 恒落库 source=rest:capability_execute / TC-22-02 多次执行追加多条独立记录（不覆盖）/ TC-22-02`record_trace` 同 trace_id 幂等不重复 / TCE-22-01 run_id/log_id 关联透传 / TC-22-04 NL 驱动 action 触发能力执行（value=9.0，结果含过程链）/ TC-22-04 意图判别 fallback 关键词回退 / TC-22-05 非管理员 trace 查看 403（FORBIDDEN）与 PATCH/DELETE 405（append-only）。
- 回归：L5 `backend/tests` **202/202**（194 既有＋8 新增 V2-22）。
- 用例登记：docs/V2-测试用例.md 二十 V2-22（TC-22-01~05/TCE-22-01~02，含执行结果行）；验收点 TP-22-01~xx / EP-22-01~xx（docs/V2-测试大纲.md）。

## 41. MCP Server 工具目录展示＋按项目工具暴露开关（V2-23 / M4-K，2026-11-16）

> V2-23 需求：①（P0）对外展示 MCP 工具目录（完整契约：reads/writes/preconditions/postconditions/side_effect），有副作用工具红色警示；②（P1）按项目控制哪些 MCP 工具对外可用（工具暴露开关），停用工具在 `tools/list` 不出现、调用返回 not found，项目间隔离、变更落审计。**仅影响 HTTP 项目端点 `/mcp/{pid}`**（stdio 桥透传同受过滤；`TOOLS_CONTRACT` 静态契约不动）。

### 41.1 工具目录（`GET /api/mcp/server/tools`）元数据补全

`TOOLS_CONTRACT` 补全为 **13 个工具**（新增 `lineage_get`/`quality_health`/`connection_health` 的完整元数据）。`McpServer.tools()` 每项返回：

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string | 工具名 |
| `description` | string | 一句话描述 |
| `side_effect` | bool | 有副作用（回写/能力执行）=`true`，如 `action_invoke`/`capability_call` |
| `reads` | string[] | 读取的数据/存储边界 |
| `writes` | string[] | 写入的数据/存储边界（仅 `side_effect=true` 的工具非空） |
| `preconditions` | string[] | 前置条件 |
| `postconditions` | string[] | 后置条件 |
| `example` | string | 调用示例 |

> 契约元数据为静态（不受工具暴露开关影响；开关只影响实际 `tools/list`/`tools/call`）。

### 41.2 工具暴露开关（`GET/PUT /api/mcp/server/tool-config`）

- **存储**：`JsonStore("mcp_tool_config", project_id)`，单条 `id="default"`，字段 `{id, disabled: [tool_name...], updated_at, updated_by}`。**缺省全开**（无配置＝`disabled=[]`，向后兼容）。
- **读取**：`GET /api/mcp/server/tool-config?project_id=<pid>` → `success({project_id, enabled, disabled, all_tools, default:"all_enabled"})`。
  - `enabled`＝契约中未停用的工具；`disabled`＝被停用工具；`all_tools`＝全部 13 工具。
- **写入**：`PUT /api/mcp/server/tool-config?project_id=<pid>` body：
  ```json
  { "enabled": ["ontology_query", ...] }   // 白名单式：仅启用该集合，其余停用
  // 或
  { "disabled": ["action_invoke", ...] }   // 黑名单式：仅停用该集合，其余保持
  // 均不传：重置为全部启用
  ```
  非法工具名被过滤（只认 `TOOLS_CONTRACT` 已知名）；`enabled` 优先于 `disabled`。
- **即时生效**：`PUT` 后 `McpServer.set_tool_config` 内部 `_evict(project_id)` 销毁并懒重建端点（与 `unpublish` 同重载机制），被停用工具经 `_McpEndpoint._apply_tool_config` 调用 `mcp.remove_tool(name)` 从 `tools/list` 移除、`tools/call` 对停用工具返回 `isError`（tool not found，标准 MCP 语义）。
- **审计**：`PUT` 落审计 `auth.audit("mcp_tool_config_updated", actor, project_id, {enabled, disabled})`。
- **权限**：`project_id` 查询参数（与 MCP 其余端点同）；审计 `actor` 取 `current_user(request).username`。
- **`status(project_id)` 增强**：项目级 `status` 的 `tools` 字段反映**实际启用**工具；新增 `tool_config: {enabled, disabled}` 内嵌。

### 41.3 验收

- `backend/tests/test_v2_23_mcp_tool_config.py` **8 用例**（TC-23-01~07 / TCE-23-01）：契约完整＋有副作用识别 / 缺省全开 / 停用 list 隐藏 / PUT 白名单即时生效 / 配置落盘重启保持 / 项目隔离 / 审计留痕 / 非法工具名过滤。
- 回归：L5 `backend/tests` **215/215**（207 既有＋8 新增 V2-23）；`test_v2_18_stdio`＋`test_vs5_vs8`（11 passed）无破坏。
- 用例登记：docs/V2-测试用例.md 十一·补补 V2-23（TC-23-01~07/TCE-23-01，含执行结果行）。

## 42. 数据字典接入执行链 + field_map 映射模板（HF-14，2026-11-23）

来源：`hotfix/hotfix-数据字典映射执行链-2026-11-23.md`。职责边界（§4）：**值级别名**（查找替换，源值 → 标准值）归数据字典；**计算口径**（逻辑判断）留在能力表达式——禁止把计算口径写进字典（两层真相反模式）。

### 42.1 值级别名归一化（执行链集成，无新端点）

- 集成点：能力执行引擎 `lookup(otype, {dims}, attr)` 取维度值之后、匹配之前，维度值逐键过字典别名归一化（`backend/capabilities/__init__.py` `_build_ctx`/`do_lookup`）。
- 词条复用既有结构：`canonical`=标准值、`synonyms`=值级别名、`object_type`+`property_id` 定位维度（匹配顺序：`(object_type, property_id)` 精确 → `("", property_id)` 通用键）。
- 归一化口径：`normalize_text`（NFKC + 空白折叠 + casefold）；miss / 字典为空 → 原值透传（行为与接入前完全一致，向后兼容）。
- 字典变更**即时生效**（每次执行重建映射表，不缓存、不触发能力版本变更）。
- trace 留痕：命中时 `trace.lookups[]` 追加 `dims_normalized` 字段（`{attr: {alias, canonical}}`；既有 8 字段不变，`dims` 保持提交原值）。

### 42.2 映射模板端点（`POST /api/ingest/candidates/{id}/approve` 与 `batch-approve` 成功后自动固化）

field_map 在 approve 成功后按 `(ontology_id, object_type, source_ref)` upsert 到项目级 `mapping_templates` 资产（`use_count` 递增）；空 field_map 不落模板；固化失败不影响入库主流程。

#### `GET /api/ingest/mapping-templates`

查询参数：`project_id`。

```json
{ "success": true, "data": { "items": [ { "id": "…", "ontology_id": "…", "object_type": "Supplier",
  "source_ref": "维保报价.xlsx", "field_map": {"供应商名称": "name"}, "field_map_source": "file",
  "use_count": 2, "created_at": "…", "updated_at": "…" } ] } }
```

#### `PUT /api/ingest/mapping-templates/{template_id}`

请求体：`{"field_map": {…}, "source_ref": "可选重命名"}`；`field_map` 必须为非空 JSON 对象（422 `INVALID_TEMPLATE`）。返回更新后的模板记录。审计 action=`mapping_template_update`。

#### `DELETE /api/ingest/mapping-templates/{template_id}`

返回 `{"success": true, "data": {"deleted": "<id>"}}`；不存在 404。审计 action=`mapping_template_delete`。删除不影响已入库实例与能力。

### 42.3 验收

- `backend/tests/test_hf14_dictionary_exec.py` **10 用例**：映射表结构 / 归一化命中与 miss / 无同义词词条不进表 / 空字典 LOOKUP_NOT_FOUND 行为不变（验收 4）/ 别名命中 + trace 留痕（验收 1）/ 字典变更即时生效且能力 version 不变（验收 2）/ 未命中原值精确匹配不受干扰 / 模板 upsert + use_count / 编辑与删除校验 / 端点信封 `{success, data:{items}}`（验收 3 后端部分；UI 套用在导入页「套用映射模板」下拉与字典页「映射模板」卡）。
- 回归：L5 `backend/tests` **369/369** 全绿；`scripts/verify_m1b_capabilities.py` L1 87 项硬基准通过（TOOLS_CONTRACT 失败为既有问题：MCP 工具已扩至 13 个而脚本仍断言 6 个，与本修复无关）。

## 43. 部门即服务端隔离边界（HF-15，2026-11-26）

缺陷（用户报告）：新建建模人用户（无论部门）登录后可见全部部门项目并可编辑任意项目。根因：UI 建用户只传 `department`（tenant_id 恒落 default）、项目 tenant_id 存量恒 default，而隔离判定只看 tenant_id——过滤条件恒真；前端顶栏「部门」仅为 localStorage 本地筛选；`archive/restore/promote-to-shared` 端点无租户校验。

### 43.1 修复口径（`backend/tenant.py`）

- **显式 tenant_id（非 default 值）优先；否则 department 作为租户别名；""/"default"/"默认部门" 归一为 default**。
- 存量显式租户用法（直接配 tenant_id）不受影响；无部门的历史用户/项目仍互见（default 桶，不收紧存量协作）。
- 生效范围：项目列表过滤、`ensure_project_access`（项目级资源 404）、`schema_visible`/`can_write_schema`（跨部门拒写：共享只授读）、`instance_read_allowed`、`content_open_cap`。
- 新建项目：`department` 未指定时默认跟随创建者部门（`POST /api/projects`，tenant_id 同步）。
- 补漏端点校验：`POST /api/projects/{id}/archive`、`/restore`、`/promote-to-shared` 补 `ensure_project_access`（跨部门 404）。
- 前端：非管理员且已分配部门的用户，顶栏部门选择器不再提供「全部部门」选项（服务端列表同口径）。

### 43.2 存量数据归属说明

历史项目均无 department（归一为 default 桶）。要让部门用户看到既有项目：将项目部门改为该用户部门（`PUT /api/projects/{id}`），或把用户建到「默认部门」。admin 不受影响。

### 43.3 验收

- `backend/tests/test_hf15_tenant_department_isolation.py` **9 用例**：归一化三分支 / 回退链（显式租户优先）/ same_tenant 部门判定（含 default 桶不收紧）/ 跨部门拒写与实例拒读 / 列表按部门过滤（admin 全可见）/ 跨部门单资源 404 / archive、restore 跨部门拦截 / 显式租户向后兼容。
- 真实冒烟（本地运行实例）：B 部门建模人 → 项目列表 0 可见（admin 20）→ 跨部门 PUT 改名 404 → 同部门自建项目可编辑 → 清理。
- 回归：L5 `backend/tests` **374 passed + 4 skipped**（skip 为 V2-20 PG 不可达环境跳过，与本修复无关；V2-06 既有租户用例全绿）。

## 44. MCP 实例级写回：`instance_upsert` + `instance_get` `key_value` 过滤（§94，2026-12-14）

缺陷（用户报告，§94 诊断）：外部 AI 平台经 MCP「刷新国内差旅成本基线」时反复出现"输出过长，请输入'继续'"。根因：**MCP 无实例级写回工具**——写操作仅 `action_invoke`（回写外部系统）与 `capability_call`（执行能力写结果属性），"刷新基线"这类直接改实例内容的操作无对应工具；`instance_get` 只能按 UUID `instance_id` 或全量翻页，而 Agent 从 Excel 只知道业务键（国家/编码），只能不加 `object_type` 地**全量拉取**（本项目 515 条 ≈ 477KB ≈ 15–20 万 token）再在上下文里逐条 diff → 触发 AI 平台输出长度溢出。单条工具响应不超长，是"全量拉取 + 跨轮累积"导致。

### 44.1 新增工具 `instance_upsert`（按业务主键批量 upsert，side_effect=true）

按对象的 `stable_key`（业务主键，如 `travel_cost_baseline` 的 `code`）定位已有实例：

- **命中** → 合并更新（保留原 `record id` 与本次未携带字段；`replace=true` 则整体替换、清空未携带字段）；
- **未命中** → 新增；
- **缺主键值** → 该行 `op=skipped`（不报错、不中断整批）；
- **源连接型（联邦）实例** → 命中即跳过并提示（V2-02 INV-1：内容值不落本地）。

关键设计：**无需先 `instance_get` 全量拉取再逐条改**——直接按业务键 upsert，返回**逐行 `op=update/create/skipped` 摘要 + 变更字段 + 汇总**（`updated/created/skipped`），**不返回全量实例**，从机制上消除大响应/上下文溢出。

- 入参：`{ontology_id, object_type（对象 id 或名称，必填）, items:[{属性id:值,...}]（≤500 条，列表或 JSON 字符串）, replace=false, dry_run=false, reason=""}`。
- 校验：每行走与 REST `PUT/PATCH` **同源**的 `ingestion.validate_instance`（SHACL + 字段白名单 + 复合唯一）；`replace=true` 强制严格校验；校验未通过 → 该行 `skipped` 并附原因，不阻断其它行。
- 写入后：按受影响基线把命中的能力结果标记 stale（`_invalidate_capability_results`）；单批末尾做一次 `_sync_rdf`。
- 审计：逐行写 `instance_change_logs`（`operation` 前缀 `MCP-UPSERT`，`operator=mcp`）。
- V2-22 过程链：`make_instance_upsert_steps`（data_fetch + 逐行 compute + result），恒落库 `source="mcp:instance_upsert"`，`include_trace=true` 时响应附 `process_trace`。
- 权限：加入 `WRITE_TOOLS`（仅 `role=execute` 服务账号可调；`role=read` 不可见/拒调）＋ `ONTOLOGY_ID_TOOLS`（scope 收窄时 `ontology_id` 须落在 scope 内）。

典型用法（刷新差旅基线）：
```json
{ "ontology_id": "服务产品部-通用服务器原厂维保成本核算",
  "object_type": "travel_cost_baseline",
  "items": [
    { "code": "美国", "country": "美国", "flight": 10000, "hotel": 1890, "meal": 385, "misc": 315 },
    { "code": "德国", "country": "德国", "flight": 15000, "hotel": 1440, "meal": 304, "misc": 304 }
  ],
  "reason": "按 国内差旅成本.xlsx 刷新基线" }
```

### 44.2 `instance_get` 增 `key_value` 过滤

新增可选参数 `key_value`：按对象业务主键（`stable_key_value`，入库时已 str 化）值精确过滤，与 `object_type`/`fields` 可组合。用于"按业务键定位单条/少量实例"，替代全量翻页。截断时的 `hint` 同步提示可用 `key_value=<业务键值>` 精确定位。

### 44.3 影响面

- 工具全集 13 → **14**（`TOOLS_CONTRACT`、`WRITE_TOOLS`、`ONTOLOGY_ID_TOOLS`、`_tool_example` 同步；`mcp_tools_contract.yaml`、§11.2/§11.4 同步）。
- 前端 MCP 工具目录/开关读 `all_tools`/`side_effect` 动态生成，自动纳入新工具（`⚠ 有副作用` 红色警示），无需改前端。
- 仅 stdio 与 HTTP 端点共用 `mcp_server._register_tools`，一处新增两处生效。

### 44.4 验收

- 新增 `backend/tests/test_mcp_instance_upsert.py` **7 用例**（TC-94）：工具已注册且属写类契约 + tools/list 可见 / dry_run 逐行试算不落库 / 真实 upsert（美国合并更新+新增 misc、德国新增、日本不变、总数=3）/ replace 整体替换清空未携带字段 / 变更落实例变更审计（MCP-UPSERT，operator=mcp）/ 空 items → `INVALID_ARGUMENT`（isError）/ `instance_get` key_value 精确定位（含不存在键=0 条）。
- 既有 `test_v2_23_mcp_tool_config.py`（工具计数 13→14，改断 `len(TOOLS_CONTRACT)` 派生值）、`test_v2_18_stdio.py`（工具集 = `TOOLS_CONTRACT` ∪ 扩展，自动纳入新工具）适配。
- 回归：L5 `backend/tests` 全量（含 V2-20 PG 不可达 4 跳过）——见 TASK_CHECKPOINT §95。
- 数据侧提示（非代码）：库内 `travel_cost_baseline` 存量 6 条存在**列错位**（导入映射只选 4 列且顺序偏移：机票金额塞进 `country`、`flight` 存住宿、`meal` 存公杂、`misc` 缺失；14 国仅进 6 条）。本次修复使 Agent 可用 `instance_upsert` 按 `code` 正确重刷，但**重刷前应先修正/重建映射**，否则会把错位值再次写入。
