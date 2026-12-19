"""V2-05 全局鉴权过滤器（M2-A）。

覆盖 /api/* 与后端页面路径；/mcp/* 沿用 mcp_server 自己的项目静态 Bearer token 体系，
/health、静态资源、登录/SSO 预留、client-logs 与 OPTIONS 预检放行。

注册为 BaseHTTPMiddleware，且不改变 main.py 的中间件层级：最外层仍是
McpStreamableMiddleware（M1-B 修复 legacy SSE 双响应的关键，勿动）。
"""
from __future__ import annotations

from fastapi import Request

import auth as auth_svc
from core.responses import ApiError, fail


def _deny(request: Request, status: int, code: str, message: str):
    resp = fail(ApiError(code, message, http_status=status))
    # 该响应未经过最内层的 CORSMiddleware，需回显 CORS 头，否则浏览器拿不到 401/403 正文
    for key, value in auth_svc.cors_headers(request.headers.get("origin")).items():
        resp.headers[key] = value
    return resp


async def auth_filter(request: Request, call_next):
    if not auth_svc.auth_enabled():
        from ai_helper.config import set_current_llm_user
        set_current_llm_user({
            "id": "dev", "username": "dev", "role": "admin",
            "grants": [], "tenant_id": "default",
        })
        return await call_next(request)

    path, method = request.url.path, request.method
    # V3.0 A 批（FP-A01）：/mcp/* 不再全局放行。主链路（POST/DELETE/GET streamable/SSE）
    # 由最外层 McpStreamableMiddleware 拦截并走用户级 token 强制认证；漏到本层的
    # /mcp/* 请求（如无 session 头的探活 GET）一律 401 UNAUTHENTICATED，不泄露业务数据。
    if path.startswith("/mcp/"):
        auth_svc.audit("auth_missing", target=path, detail={"method": method, "surface": "mcp"})
        return _deny(request, 401, "UNAUTHENTICATED",
                     "MCP 需用户级 token 认证（V3.0 强制；机器身份单独不放行）")
    if auth_svc.is_public_request(method, path):
        return await call_next(request)

    auth_svc.ensure_bootstrap()
    token = auth_svc.extract_token(
        request.cookies.get(auth_svc.COOKIE_NAME),
        request.headers.get("authorization"),
    )
    if not token:
        auth_svc.audit("auth_missing", target=path, detail={"method": method})
        return _deny(request, 401, "UNAUTHORIZED", "未登录或会话已失效")

    user = auth_svc.resolve_request_user(token)
    if user is None:
        auth_svc.audit("auth_invalid", target=path, detail={"method": method})
        return _deny(request, 401, "UNAUTHORIZED", "未登录或会话已失效")

    action = auth_svc.required_action(method, path)
    project_id, ontology_id = auth_svc.resource_keys(
        method, path, request.query_params.get("project_id")
    )
    import tenant as tenant_svc
    # 平台级操作：新建项目（POST /api/projects 集合级）本身不位于任何项目内，
    # 应按全局角色判定。前端会为每个请求附带「当前选中项目」的 project_id，
    # 若据此按该项目内的角色判定，会让在 viewer 项目（如 department 级同部门）
    # 里的 modeler 被误拒创建项目（"当前角色无权执行 write 操作"）。
    if method.upper() == "POST" and path.rstrip("/") == "/api/projects":
        project_id, ontology_id = None, None
    project = tenant_svc.get_project_record(project_id) if project_id else None
    # V2 修复 D3（2026-11-26）：新模型项目跨可见范围一律 404「项目不存在」（不泄露存在性）。
    # legacy（未确认可见性）项目维持现状：不在此拦截，404 隔离仍由各路由的
    # ensure_project_access/same_tenant 链路承担，避免存量行为突变。
    if project is not None and project.get("visibility") in tenant_svc.VISIBILITY_LEVELS:
        if not tenant_svc.can_access_project(user, project):
            auth_svc.audit(
                "permission_denied",
                actor=user.get("username", "-"),
                target=path,
                detail={"method": method, "action": action,
                        "project_id": project_id, "reason": "project_not_visible"},
            )
            return _deny(request, 404, "NOT_FOUND", "项目不存在")
    if action not in tenant_svc.effective_project_actions(user, project, project_id, ontology_id):
        auth_svc.audit(
            "permission_denied",
            actor=user.get("username", "-"),
            target=path,
            detail={
                "method": method, "action": action, "role": user.get("role"),
                "project_id": project_id, "ontology_id": ontology_id,
            },
        )
        return _deny(request, 403, "FORBIDDEN", f"当前角色无权执行 {action} 操作")

    request.state.auth_user = user
    from ai_helper.config import set_current_llm_user
    set_current_llm_user(user)
    return await call_next(request)
