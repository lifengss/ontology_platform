"""V3.0 FP-B01/B02 站内信 API（impl-B §3.1 HTTP 契约）。

- GET  /api/notifications?unread=true&page=     分页列表（当前用户视角，含 read 状态）
- POST /api/notifications/{id}/read             标记已读（持久）
- GET  /api/notifications/unread-count          未读角标
- POST /api/notifications/prefs                 渠道偏好（email_enabled/email_events/muted_events；本人配置，只读级 POST）
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query, Request

from core.responses import ApiError, fail, success

router = APIRouter(prefix="/api/notifications", tags=["notifications"])


def _uid(request: Request) -> str:
    user = getattr(request.state, "auth_user", None)
    if user is None:
        raise ApiError("UNAUTHORIZED", "未登录或会话已失效", http_status=401)
    return str(user.get("id"))


@router.get("")
def api_list(request: Request, unread: bool = Query(default=False),
             page: int = Query(default=1, ge=1),
             page_size: int = Query(default=50, ge=1, le=200)):
    try:
        uid = _uid(request)
    except ApiError as e:
        return fail(e)
    from notification import list_inbox
    items, total = list_inbox(uid, unread_only=unread, page=page, page_size=page_size)
    return success({"items": items, "total": total, "page": page, "page_size": page_size})


@router.get("/unread-count")
def api_unread_count(request: Request):
    try:
        uid = _uid(request)
    except ApiError as e:
        return fail(e)
    from notification import unread_count
    return success({"unread": unread_count(uid)})


@router.post("/{event_id}/read")
def api_mark_read(event_id: str, request: Request):
    try:
        uid = _uid(request)
    except ApiError as e:
        return fail(e)
    from notification import mark_read, unread_count
    if not mark_read(event_id, uid):
        return fail(ApiError("NOT_FOUND", "站内信不存在", http_status=404))
    return success({"read": True, "unread": unread_count(uid)})


@router.post("/prefs")
def api_put_prefs(request: Request, payload: dict):
    try:
        uid = _uid(request)
    except ApiError as e:
        return fail(e)
    from notification import put_notify_prefs
    prefs = put_notify_prefs(uid, payload or {})
    return success(prefs)


@router.get("/prefs")
def api_get_prefs(request: Request):
    try:
        uid = _uid(request)
    except ApiError as e:
        return fail(e)
    from notification import get_notify_prefs
    return success(get_notify_prefs(uid))
