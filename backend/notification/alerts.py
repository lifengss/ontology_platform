"""V3.0 FP-A07 告警事件（A 批最小闭环：审计 + 日志；B 批接站内信/邮件）。

事件结构（impl-A §3.4，B01/B02 事件源同构）：{event_type, recipients, payload, severity}。
A 批落地=append-only 审计事件 + logger 留痕；渠道转发（站内信/邮件）由 B 批 B01/B02 消费。
"""
from __future__ import annotations

import logging
import os
import time
from typing import Any

from logging_setup import get_logger

logger = get_logger("notification.alerts")

# 单次返回敏感告警阈值（SENSITIVE_ALERT_THRESHOLD，A07 需求②，VA20：可配、不锁死生产默认）
_SENSITIVE_ALERT_THRESHOLD_ENV = "ONTOLOGY_MCP_SENSITIVE_ALERT_THRESHOLD"
_DEFAULT_THRESHOLD = 1


def sensitive_alert_threshold() -> int:
    """单次返回敏感命中告警阈值（行）。env 可配；<=0 视为关闭。"""
    try:
        return int(os.getenv(_SENSITIVE_ALERT_THRESHOLD_ENV, str(_DEFAULT_THRESHOLD)))
    except ValueError:
        return _DEFAULT_THRESHOLD


def emit_alert(event: dict) -> None:
    """发出告警事件。A 批：审计（mcp_alert 事件族）+ 日志；B 批转发站内信/邮件。

    事件结构：{event_type, recipients, payload, severity}——写失败不阻断调用
    （告警是旁路，与审计同口径）。
    """
    event = dict(event or {})
    event.setdefault("ts", time.time())
    event.setdefault("severity", "warning")
    try:
        import auth as auth_svc
        auth_svc.audit("mcp_alert", str(event.get("event_type") or "-"),
                       str(event.get("target") or ""),
                       {"payload": event.get("payload") or {},
                        "recipients": event.get("recipients") or [],
                        "severity": event.get("severity")})
    except Exception:  # noqa: BLE001——审计失败不阻断
        logger.exception("mcp_alert 审计失败 event_type=%s", event.get("event_type"))
    logger.warning("MCP 告警 event_type=%s severity=%s payload=%s",
                   event.get("event_type"), event.get("severity"),
                   str(event.get("payload"))[:300])
    # V3.0 B 批接转发（邮件测试发现断链）：告警 → 通知服务统一入口（站内信+邮件，
    # 渠道规则：sensitive_alert/sla_breach 默认双渠道）。recipients 为空时
    # publish_event 会忽略事件（站内信必须有收件人）——告警类无收件人则仅审计+日志。
    if event.get("recipients"):
        try:
            from notification import publish_event
            publish_event({
                "event_type": event.get("event_type"),
                "recipients": event.get("recipients"),
                "sender": str(event.get("sender") or (event.get("payload") or {}).get("who") or "系统"),
                "title": event.get("title") or str(event.get("event_type")),
                "body": event.get("body") or str(event.get("payload"))[:300],
                "payload": event.get("payload") or {},
                "severity": event.get("severity") or "warning",
            })
        except Exception:  # noqa: BLE001——通知失败不阻断
            logger.exception("mcp_alert 转发通知失败 event_type=%s", event.get("event_type"))


def maybe_emit_sensitive_alert(*, who: str, what: str, which: str,
                               hit_fields: list[str], row_count: int,
                               project_id: str = "") -> bool:
    """命中/超阈双断言入口（VA19/VA20）。返回是否触发告警。

    - 命中即告警（VA19：who/what/which 三要素）；
    - 单次返回行数超阈值再补一条超限告警（VA20：阈值可配）。
    """
    if not hit_fields:
        return False
    # V3.0 修复（截图/邮件测试发现）：真实触发点须携带 recipients（收件人=触发者本人，
    # username→user_id），并使用渠道规则登记的事件类型 sensitive_alert——
    # 否则 publish_event 因缺 recipients 忽略事件，站内信/邮件链路断（测试直调掩盖了该缺陷）。
    import auth as auth_svc
    uname2id = {u.get("username"): u.get("id") for u in auth_svc.list_users()}
    recipients = [uid for uid in (uname2id.get(str(who)),) if uid]
    threshold = sensitive_alert_threshold()
    emit_alert({
        "event_type": "sensitive_alert",
        "recipients": recipients,
        "title": f"敏感字段访问告警：{what} @ {which}",
        "body": f"{who} 在 {what} 调用中命中敏感字段 {', '.join(hit_fields)}"
                f"（{row_count} 行）——project={project_id}。",
        "target": which,
        "payload": {"who": who, "what": what, "which": which,
                    "hit_fields": hit_fields, "row_count": row_count,
                    "project_id": project_id},
        "severity": "warning",
    })
    emitted = True
    if threshold > 0 and row_count > threshold:
        emit_alert({
            "event_type": "sla_breach",  # 超阈沿用默认邮件渠道事件族（sensitive_alert 之外的超量提醒）
            "recipients": recipients,
            "title": f"敏感访问超阈：{what}（{row_count} 行 > 阈值 {threshold}）",
            "body": f"{who} 单次返回敏感命中 {row_count} 行，超过阈值 {threshold}——project={project_id}。",
            "target": which,
            "payload": {"who": who, "what": what, "which": which,
                        "row_count": row_count, "threshold": threshold,
                        "project_id": project_id},
            "severity": "warning",
        })
    return emitted
