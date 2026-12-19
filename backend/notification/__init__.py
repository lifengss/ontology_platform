"""V3.0 B 批通知服务（FP-B01 站内信 / FP-B02 邮件 / 渠道规则）。

事件入口 publish_event（impl-B §3.1）：
    {event_type, recipient(s), payload, severity, channel_cfg?}
event_type 枚举：changeset_pending / cosign_request / member_change / token_expiring /
                 sensitive_alert / sla_breach / breaking_release

渠道规则（B02 需求③）：默认站内信；sensitive_alert / sla_breach / breaking_release
默认站内信+邮件（用户未显式配置时）；其余按 per-user notify_prefs。

站内信持久存储：JsonStore("notifications", project_id="_shared")，per-user 未读计数即时算。
"""
from __future__ import annotations

import time
from typing import Any, Optional

from core.storage import JsonStore
from logging_setup import get_logger

logger = get_logger("notification")

# 默认双渠道（站内信+邮件）事件类型（B02 需求③；breaking_release 不可关——impl-B 口径注 3）
DEFAULT_EMAIL_EVENTS = {"sensitive_alert", "sla_breach", "breaking_release"}
FORCE_EMAIL_EVENTS = {"breaking_release"}  # 不可关闭

EVENT_TYPES = {
    "changeset_pending", "cosign_request", "member_change", "token_expiring",
    "sensitive_alert", "sla_breach", "breaking_release",
}


def _store() -> JsonStore:
    return JsonStore("notifications", project_id="_shared")


def _prefs_store() -> JsonStore:
    return JsonStore("notify_prefs", project_id="_shared")


def get_notify_prefs(user_id: str) -> dict:
    """per-user 渠道偏好：{email_enabled: bool, email_events: [...], muted_events: [...]}。"""
    rec = _prefs_store().get(user_id) or {}
    return {
        "email_enabled": bool(rec.get("email_enabled", True)),
        "email_events": list(rec.get("email_events") or []),
        "muted_events": list(rec.get("muted_events") or []),
    }


def put_notify_prefs(user_id: str, patch: dict) -> dict:
    cur = get_notify_prefs(user_id)
    for k in ("email_enabled", "email_events", "muted_events"):
        if k in (patch or {}):
            cur[k] = patch[k]
    _prefs_store().update(user_id, cur) or _prefs_store().insert({"id": user_id, **cur})
    return cur


def publish_event(event: dict) -> str:
    """统一事件入口：落站内信 + 按规则发邮件。返回 event_id。

    失败不阻断主流程（通知是旁路），异常只 logger.exception。
    """
    event = dict(event or {})
    etype = str(event.get("event_type") or "").strip()
    recipients = list(event.get("recipients") or [])
    if event.get("recipient"):
        recipients.append(event["recipient"])
    recipients = [str(r) for r in recipients if r]
    if not etype or not recipients:
        logger.warning("publish_event 缺 event_type/recipients，忽略：%s", str(event)[:200])
        return ""
    payload = event.get("payload") or {}
    severity = str(event.get("severity") or "info")
    now = time.time()
    rec = _store().insert({
        "event_type": etype,
        "recipients": recipients,
        "payload": payload,
        "severity": severity,
        "sender": str(event.get("sender") or "").strip(),  # 2026-12-19：发件人（触发人用户名，系统事件为空）
        "title": str(event.get("title") or payload.get("title") or etype),
        "body": str(event.get("body") or payload.get("body") or ""),
        "created_at": now,
        "reads": {},           # user_id -> ts（已读状态持久，VB02）
        "emailed": [],         # 已发邮件的 user_id（幂等）
    })
    # 邮件渠道（B02）：默认事件/用户偏好开启 → deliver_email
    for uid in recipients:
        try:
            if _should_email(etype, uid):
                deliver_email(rec["id"], uid)
        except Exception:  # noqa: BLE001——邮件失败不影响站内信
            logger.exception("deliver_email 失败 event=%s user=%s", etype, uid)
    return rec["id"]


def _should_email(etype: str, user_id: str) -> bool:
    if etype in FORCE_EMAIL_EVENTS:
        return True
    prefs = get_notify_prefs(user_id)
    if etype in prefs.get("muted_events", []):
        return False
    if etype in DEFAULT_EMAIL_EVENTS:
        return True  # 默认发信（用户可 mute，见上）
    if etype in prefs.get("email_events", []):
        return True
    return False


def deliver_inbox(event_id: str, user_id: str) -> None:
    """站内信投递（持久存储；publish_event 已按 recipients 落库，此为显式补投接口）。"""
    rec = _store().get(event_id)
    if rec is None:
        return
    users = list(rec.get("recipients") or [])
    if user_id not in users:
        users.append(user_id)
        _store().update(event_id, {"recipients": users})


def resolve_email(user_id: str) -> str:
    """按 user_id 解析注册邮箱（auth 用户存储 email 字段）。"""
    try:
        import auth as auth_svc
        u = auth_svc.get_user(user_id) or {}
        return str(u.get("email") or "")
    except Exception:  # noqa: BLE001
        return ""


def deliver_email(event_id: str, user_id: str) -> bool:
    """SMTP 发送（B02）。测试环境走捕获桩（email_sender.capture 模式）。幂等：同事件同收件人只发一次。"""
    rec = _store().get(event_id)
    if rec is None:
        return False
    emailed = list(rec.get("emailed") or [])
    if user_id in emailed:
        return False
    to = resolve_email(user_id)
    if not to:
        return False
    from notification.email_sender import send_email
    subject = f"[本体平台] {rec.get('title') or rec.get('event_type')}"
    body = rec.get("body") or str(rec.get("payload") or {})
    ok = send_email(to=to, subject=subject, body=body,
                    event_type=str(rec.get("event_type") or ""))
    if ok:
        emailed.append(user_id)
        _store().update(event_id, {"emailed": emailed})
    return ok


# ---- 站内信查询/已读（HTTP 契约的底层） ----

def list_inbox(user_id: str, *, unread_only: bool = False,
               page: int = 1, page_size: int = 50) -> tuple[list[dict], int]:
    """返回 (items, total)。items 按时间倒序，含 read 字段（当前用户视角）。"""
    items = []
    for rec in _store().all():
        if user_id not in (rec.get("recipients") or []):
            continue
        reads = rec.get("reads") or {}
        it = {
            "id": rec.get("id"),
            "event_type": rec.get("event_type"),
            "title": rec.get("title"),
            "body": rec.get("body"),
            "payload": rec.get("payload"),
            "severity": rec.get("severity"),
            "sender": rec.get("sender", ""),  # 历史记录无此字段 → 空串
            "created_at": rec.get("created_at"),
            "read": user_id in reads,
            "read_at": reads.get(user_id),
        }
        if unread_only and it["read"]:
            continue
        items.append(it)
    items.sort(key=lambda x: x.get("created_at") or 0, reverse=True)
    total = len(items)
    start = (max(1, page) - 1) * page_size
    return items[start:start + page_size], total


def unread_count(user_id: str) -> int:
    n = 0
    for rec in _store().all():
        if user_id in (rec.get("recipients") or []) \
                and user_id not in (rec.get("reads") or {}):
            n += 1
    return n


def mark_read(event_id: str, user_id: str) -> bool:
    rec = _store().get(event_id)
    if rec is None or user_id not in (rec.get("recipients") or []):
        return False
    reads = dict(rec.get("reads") or {})
    if user_id not in reads:
        reads[user_id] = time.time()
        _store().update(event_id, {"reads": reads})
    return True
