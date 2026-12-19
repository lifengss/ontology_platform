"""企业业务本体平台 — FastAPI 应用入口（VS0 运行基座）。

- 挂载所有 /api 路由
- 统一响应信封与 ApiError 异常处理器（强制规则 7）
- /health 健康检查（后端 + 依赖可达性）
- 结构化请求日志（JSON 行）
- /mcp（MCP Server 挂载点）在 VS6 切片由 mcp_server 模块接入
"""
from __future__ import annotations

import os
import time
import uuid

from fastapi import FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from api.auth_middleware import auth_filter
from api.router_alignment import router as alignment_router  # V2-02 跨本体对齐（M4-A②）
from api.router_fusion import router as fusion_router  # V2-02 跨本体融合与融合查询（M4-A③）
from api.router_actions import router as actions_router
from api.router_audit import router as audit_router  # V2-09 完整审计（M2-D）
from api.router_audit_mcp import router as audit_mcp_router  # V3.0 FP-A08 MCP 审计
from api.router_notifications import router as notifications_router  # V3.0 FP-B01 站内信
from api.router_usage import router as usage_router  # V3.0 FP-E01/E03 用量看板
from api.router_v3c import router as v3c_router  # V3.0 C 批聚合（D03/D04/F03）
from api.router_v3d import router as v3d_router  # V3.0 D 批聚合（G01 辅助/G03/G02/X02）
from api.router_auth import router as auth_router  # V2-05 登录鉴权与 RBAC（M2-A）
from api.router_changesets import router as changesets_router  # V2-07 变更审批流（M2-E）
from api.router_capabilities import router as capabilities_router
from api.router_dictionary import router as dictionary_router
from api.router_graph import router as graph_router
from api.router_ingest import router as ingest_router
from api.router_lineage import router as lineage_router  # V2-08 细粒度血缘（M3-B）
from api.router_cdc import router as cdc_router  # V2-12 流式 CDC（M3-D）
from api.router_quality import router as quality_router  # V2-21 数据健康度（M3-C）
from api.router_llm import router as llm_router
from api.router_mcp import router as mcp_router
from api.router_nl import router as nl_router  # V2-22 NL 驱动业务动作（M4-J）
from api.router_orchestration import router as orchestration_router  # V2-14 Action 编排（M3-F）
from api.router_namespaces import router as namespaces_router
from api.router_ontologies import router as ontologies_router
from api.router_projects import router as projects_router
from api.router_query import router as query_router  # V2-15 开放查询接口（M4-B）
from api.router_reasoning import router as reasoning_router  # V2-16 推理引擎配置（M4-C）
from api.router_shacl import router as shacl_router  # V2-17 SHACL 执行路径配置（M4-D）
from api.router_sidecar import router as sidecar_router  # V2-10 旁路操作日志（M4-G）
from api.router_system import router as system_router
from api.router_resources import router as resources_router  # 资源下载中心
from api.router_templates import router as templates_router
from api.router_trace import router as trace_router  # V2-22 过程链 trace（M4-J）
from api.router_identity import router as identity_router  # V2-14i 身份联邦（M2-B）
from config import get_settings
from core.responses import ApiError, fail, success
from jena_adapter.client import health as jena_health
from logging_setup import get_logger, log_event
from mcp_server import McpStreamableMiddleware, get_mcp_server
from neo4j_sync import Neo4jSync

settings = get_settings()
logger = get_logger("api.main")

app = FastAPI(title=settings.app_name, version=settings.version)


def _enforce_production_hardening() -> None:
    """P0-2（2026-11-26 安全修复）：生产环境启动硬校验，import 期即执行（早于任何请求）。

    安装器（installer/scripts/start-services.ps1）启动后端前会设置 ONTOLOGY_ENV=production
    作为生产标记。生产态下：
      - 显式关闭鉴权（ONTOLOGY_AUTH_ENABLED=false）→ 直接 RuntimeError 拒绝启动；
      - CORS 白名单为空 → 大声告警（仅本机正则放行，外部调用方将全部被 CORS 拦截）。
    本地开发/自动化回归不设 ONTOLOGY_ENV（或设 development），不受影响。
    """
    import auth as _auth  # 延迟 import，避免与模块初始化顺序耦合
    env = (os.getenv("ONTOLOGY_ENV") or "").strip().lower()
    if env != "production":
        return
    if not _auth.auth_enabled():
        raise RuntimeError(
            "生产环境（ONTOLOGY_ENV=production）禁止关闭鉴权（ONTOLOGY_AUTH_ENABLED=false）。"
            "已拒绝启动。如确需无鉴权运行，请移除 ONTOLOGY_ENV=production 标记（仅限本地开发）。"
        )
    _origins = [o.strip() for o in os.getenv("ONTOLOGY_CORS_ORIGINS", "").split(",") if o.strip()]
    if not _origins:
        logger.critical(
            "生产环境 ONTOLOGY_CORS_ORIGINS 为空：仅放行 localhost/127.0.0.1（任意端口），"
            "任何非本机来源的浏览器调用都会被 CORS 拦截。请在 runtime-config.json 的 "
            "backend.corsOrigins 配置外部来源后重启。"
        )


_enforce_production_hardening()

# V2-05：httpOnly Cookie 会话要求 allow_credentials=True，此时不能用 allow_origins=["*"]。
# 仅放行本机任意端口（离线安装器会动态重分配端口），外部来源需显式加入 ONTOLOGY_CORS_ORIGINS。
_extra_origins = [o.strip() for o in os.getenv("ONTOLOGY_CORS_ORIGINS", "").split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_extra_origins,
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def request_logging(request: Request, call_next):
    start = time.time()
    req_id = uuid.uuid4().hex[:8]
    log_event(logger, 20, "request_start", req_id=req_id, method=request.method, path=request.url.path)
    try:
        response = await call_next(request)
    except Exception as exc:  # noqa: BLE001
        log_event(logger, 40, "request_error", req_id=req_id, error=str(exc))
        raise
    elapsed_ms = int((time.time() - start) * 1000)
    log_event(logger, 20, "request_end", req_id=req_id, status=response.status_code, elapsed_ms=elapsed_ms)
    return response


@app.middleware("http")
async def authentication(request: Request, call_next):
    # V2-05 全局鉴权过滤器。定义在 request_logging 之后 → 位于其外层；
    # 最外层仍是 McpStreamableMiddleware（M1-B legacy SSE 单响应修复，勿调整层级）。
    return await auth_filter(request, call_next)


@app.exception_handler(ApiError)
async def api_error_handler(request: Request, exc: ApiError) -> JSONResponse:
    log_event(logger, 30, "api_error", code=exc.code, detail=exc.message, path=request.url.path)
    return fail(exc)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
    # GAP-02：FastAPI/pydantic 校验错误（原样 422 detail 裸体）统一转信封，
    # 并把技术性 msg（如 "Value Literal('') not in list"）翻译为通俗解释＋修复建议。
    errs = exc.errors() or []
    first = errs[0] if errs else {}
    loc = [str(p) for p in first.get("loc", ()) if p not in ("body", "query", "path")]
    field = ".".join(loc) or "参数"
    ftype = str(first.get("type", ""))
    msg = str(first.get("msg", "参数校验未通过"))
    ctx = first.get("ctx") or {}
    if ftype == "missing":
        zh, sug = f"缺少必填参数 {field}", "请补全该参数后重新提交"
    elif ftype == "literal_error":
        # pydantic v1: ctx.allowed_values(list)；v2: ctx.expected("'a' or 'b'")
        allowed = [str(v) for v in ctx["allowed_values"]] if isinstance(ctx.get("allowed_values"), list) else \
            [s.strip().strip("'\"") for s in str(ctx.get("expected", "")).replace(",", " or ").split(" or ") if s.strip()]
        zh = f"参数 {field} 的取值（{first.get('input')!r}）不在允许的枚举内"
        sug = f"请从以下值中选择：{' / '.join(allowed)}" if allowed else "请按接口文档的字段允许值修正"
    elif ftype in ("int_parsing", "float_parsing", "int_type", "float_type", "number_parsing"):
        zh, sug = f"参数 {field} 必须是数值", "请传合法数字（不要带单位/千分位/引号）"
    elif ftype in ("bool_parsing", "bool_type"):
        zh, sug = f"参数 {field} 必须是布尔值", "请传 true 或 false"
    elif ftype in ("string_too_short", "string_too_long"):
        zh, sug = f"参数 {field} 的长度不符合要求", f"长度约束见错误明细（{msg}）"
    elif ftype == "extra_forbidden":
        zh, sug = f"包含不允许的额外参数：{field}", "请移除该参数后重新提交"
    else:
        zh, sug = f"参数 {field} 未通过校验", f"详见错误明细：{msg}"
    more = f"（另有 {len(errs) - 1} 处类似问题）" if len(errs) > 1 else ""
    log_event(logger, 20, "validation_error", path=request.url.path, count=len(errs))
    return fail(ApiError(
        "VALIDATION_ERROR", f"{field}: {msg}{more}", http_status=422,
        message_zh=zh, suggestion=sug,
        details={"field": field, "type": ftype, "count": len(errs)},
    ))


@app.exception_handler(Exception)
async def unhandled_handler(request: Request, exc: Exception) -> JSONResponse:
    log_event(logger, 50, "unhandled_exception", error=str(exc), path=request.url.path)
    return fail(ApiError("INTERNAL_ERROR", "未预期的内部错误", http_status=500))


def _postgres_health() -> str:
    try:
        import psycopg2
        conn = psycopg2.connect(settings.postgres_dsn, connect_timeout=3)
        conn.close()
        return "healthy"
    except Exception:  # noqa: BLE001
        return "unavailable"


@app.get("/health")
def health():
    deps = jena_health()
    deps.update(Neo4jSync().health())
    deps["postgres"] = _postgres_health()
    all_ok = all(v == "healthy" for v in deps.values())
    return success({"status": "ok" if all_ok else "degraded", "version": settings.version, "dependencies": deps})


# 挂载业务路由
app.include_router(projects_router)
app.include_router(ontologies_router)
app.include_router(ingest_router)
app.include_router(graph_router)
app.include_router(mcp_router)
app.include_router(nl_router)  # V2-22 NL 驱动业务动作（M4-J）
app.include_router(dictionary_router)  # V2-01 数据字典与联邦查询（M1-A）
app.include_router(capabilities_router)  # V2-04 能力层（M1-B）
app.include_router(namespaces_router)
app.include_router(actions_router)
app.include_router(templates_router)
app.include_router(llm_router)
app.include_router(system_router)
app.include_router(trace_router)  # V2-22 过程链 trace（M4-J）
app.include_router(auth_router)  # V2-05 登录鉴权与 RBAC（M2-A）
app.include_router(identity_router)  # V2-14i 身份联邦（M2-B）
app.include_router(audit_router)  # V2-09 完整审计（M2-D）
app.include_router(audit_mcp_router)  # V3.0 FP-A08 MCP 审计查询/导出（/api/audit/mcp*）
app.include_router(notifications_router)  # V3.0 FP-B01 站内信（/api/notifications）
app.include_router(usage_router)  # V3.0 FP-E01/E03 用量看板（/api/usage，admin）
app.include_router(v3c_router)  # V3.0 C 批聚合路由（/api/v3）
app.include_router(v3d_router)  # V3.0 D 批聚合路由（/api/v3）
app.include_router(changesets_router)  # V2-07 变更审批流（M2-E）
app.include_router(lineage_router)  # V2-08 细粒度血缘（M3-B）
app.include_router(cdc_router)  # V2-12 流式 CDC（M3-D）
app.include_router(quality_router)  # V2-21 数据健康度（M3-C）
app.include_router(orchestration_router)  # V2-14 Action 编排（M3-F）
app.include_router(alignment_router)  # V2-02 跨本体对齐（M4-A②）
app.include_router(fusion_router)  # V2-02 跨本体融合与融合查询（M4-A③）
app.include_router(query_router)  # V2-15 开放查询接口（M4-B）
app.include_router(reasoning_router)  # V2-16 推理引擎配置（M4-C）
app.include_router(shacl_router)  # V2-17 SHACL 执行路径配置（M4-D）
app.include_router(sidecar_router)  # V2-10 旁路操作日志（M4-G）
app.include_router(resources_router)  # 资源下载中心


# VS6: 由 mcp_server 模块按项目挂载 /mcp/{project_id}，双传输（2026-10-28 MCP 接入层修复）：
# - Streamable HTTP（2025-03-26/2025-06-18，推荐）：POST/DELETE /mcp/{pid} 与
#   GET /mcp/{pid}（带 Mcp-Session-Id）走原始 ASGI 中间件 McpStreamableMiddleware；
# - SSE（2024-11-05 兼容）：GET /mcp/{pid}（Accept: text/event-stream 且无 session 头）
#   + POST /mcp/{pid}/messages/。
# 必须使用 get_mcp_server() 单例：发布态（内存缓存 + 磁盘 JsonStore）与端点缓存
# 都在该实例上，直接 McpServer() 会造出第二个实例，导致端点/状态端点互相不可见。
_mcp_server = get_mcp_server()
_mcp_server.mount(app)
# 最后 add_middleware → 最外层：Streamable 流量不经过 BaseHTTPMiddleware（避免响应体被管道缓冲）
app.add_middleware(McpStreamableMiddleware, mcp_server=_mcp_server)


@app.on_event("startup")
async def _start_mcp_sweeper():
    _mcp_server.start_sweeper()


@app.on_event("startup")
async def _start_schema_drift_probe():
    # V2-11（M3-A）：schema 漂移周期探测（source=periodic）。
    # 全局单循环遍历 项目×http 连接，复用 check_connection 统一管道；daemon 线程随进程退出。
    if settings.schema_drift_probe_enabled:
        import threading

        from schema_drift import _probe_loop

        threading.Thread(target=_probe_loop, name="schema-drift-probe", daemon=True).start()


@app.on_event("startup")
async def _start_orchest_services():
    # V2-14（M3-F）：启动时恢复在途运行（running/awaiting → interrupted 留痕，可 resume），
    # 并启动后台 cron 调度器（daemon 线程；ONTOLOGY_ORCH_SCHEDULER_INTERVAL_SECONDS<=0 禁用）。
    from orchestration import orchestrator, start_scheduler

    orchestrator.recover_interrupted()
    start_scheduler()


@app.on_event("startup")
async def _start_cdc_consumer():
    # V2-12（M3-D）：流式 CDC 消费循环（binlog/MQ/增量游标 三通道 + 未支持连接降级周期拉取）。
    # 全局单循环遍历 项目×http 连接；daemon 线程随进程退出。
    if settings.cdc_enabled:
        import threading

        from cdc import _cdc_loop

        threading.Thread(target=_cdc_loop, name="cdc-consumer", daemon=True).start()


@app.on_event("startup")
async def _start_rdf_consistency_loop():
    # GAP-15：后台定期对账本地 TTL 与模型/实例数据一致性，漂移即自动重建同步＋告警日志；
    # ONTOLOGY_RDF_CONSISTENCY_INTERVAL_SECONDS<=0 禁用（缺省 300s）。
    import os
    import threading

    interval = int(os.getenv("ONTOLOGY_RDF_CONSISTENCY_INTERVAL_SECONDS", "300"))
    if interval > 0:
        from jena_adapter import rdf_sync

        threading.Thread(target=rdf_sync.consistency_loop, args=(interval,),
                         name="rdf-consistency-loop", daemon=True).start()


@app.get("/mcp/status")
def mcp_status(project_id: str | None = Query(default=None)):
    return success(_mcp_server.status(project_id=project_id))


@app.get("/mcp/{project_id}")
async def mcp_sse_endpoint(request: Request):
    # 带 Mcp-Session-Id 的 GET 已被 McpStreamableMiddleware 拦截（Streamable 会话流）。
    # 此处只处理无 session 头的请求：SSE 兼容路径（Accept: text/event-stream）或 405。
    accept = request.headers.get("accept", "")
    if "text/event-stream" not in accept.lower():
        return JSONResponse(
            {"error": "METHOD_NOT_ALLOWED",
             "detail": "Streamable HTTP GET 需携带 Mcp-Session-Id；旧版 SSE 客户端请带 Accept: text/event-stream"},
            status_code=405,
        )
    return await _mcp_server.handle_sse(request)


@app.post("/mcp/{project_id}/messages/")
async def mcp_messages_endpoint(request: Request):
    return await _mcp_server.handle_messages(request)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=False)
