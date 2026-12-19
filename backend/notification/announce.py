"""V3.0 FP-B05 major 发布通告（breaking_release）。

announce_breaking_release(changeset)：
- 收件人 = 共享方（shared_with）∪ 引用项目成员 ∪ MCP 消费方登记账号（created_by）；
- 内容 = 变更单字段级 diff + core.impact.analyze_impact 影响面清单；
- 渠道 = 站内信 + 邮件（默认且不可关——impl-B 口径注 3）。
"""
from __future__ import annotations

from core.impact import analyze_impact
from logging_setup import get_logger

logger = get_logger("notification.announce")


def _recipients(project_id: str, ontology: dict, impact: dict) -> list[str]:
    """收件人聚合（去重）：shared_with ∪ 引用项目成员 ∪ MCP 账号 created_by。"""
    out: list[str] = []
    # shared_with 存 username；站内信按 user_id 索引——统一转 user_id
    import auth as auth_svc
    uname2id = {u.get("username"): u.get("id")
                for u in auth_svc.list_users() if u.get("username")}
    for name in ontology.get("shared_with") or []:
        uid = uname2id.get(str(name))
        if uid:
            out.append(str(uid))
    for p in impact.get("projects") or []:
        try:
            from core.project_store import ProjectStore
            rec = ProjectStore().get(p.get("project_id")) or {}
            for m in rec.get("members") or []:
                uid = uname2id.get(str(m.get("user") or ""))
                if uid:
                    out.append(str(uid))
        except Exception:  # noqa: BLE001
            continue
    for c in impact.get("mcp_consumers") or []:
        # 服务账号登记人（created_by 存 username）
        uid = uname2id.get(str(c.get("created_by") or ""))
        if uid:
            out.append(str(uid))
    seen, uniq = set(), []
    for x in out:
        if x not in seen:
            seen.add(x)
            uniq.append(x)
    return uniq


def _render_diff_text(diff: dict) -> str:
    lines = []
    for c in (diff or {}).get("changes") or []:
        kind = c.get("kind")
        what = c.get("attribute_id") or c.get("object_id") or c.get("target") or ""
        compat = "兼容" if c.get("compatible") else "不兼容"
        lines.append(f"- [{kind}] {what}（{compat}）")
    return "\n".join(lines) or "（无字段级变更明细）"


def announce_breaking_release(project_id: str, changeset: dict,
                              ontology: dict, new_version: str) -> str | None:
    """major 发布钩子入口。返回 event_id（无收件人时返回 None）。"""
    try:
        impact = analyze_impact(project_id, changeset)
        recipients = _recipients(project_id, ontology or {}, impact)
        if not recipients:
            logger.info("breaking_release 无收件人 ontology=%s", ontology.get("id"))
            return None
        body = (
            f"本体「{ontology.get('name')}」已发布不兼容新版本 {new_version}。\n"
            f"变更单：{changeset.get('id')}\n\n字段级变更：\n{_render_diff_text(changeset.get('diff') or {})}\n\n"
            f"影响面：受影响实例 {impact.get('instances_affected')} 条；"
            f"引用项目 {len(impact.get('projects') or [])} 个；"
            f"MCP 消费方 {len(impact.get('mcp_consumers') or [])} 个"
            f"（{'已发布' if impact.get('mcp_published') else '未发布'}）。\n"
            f"受影响属性：{', '.join(impact.get('affected_attributes') or []) or '无'}"
        )
        from notification import publish_event
        return publish_event({
            "event_type": "breaking_release",
            "recipients": recipients,
            "sender": "系统",
            "title": f"不兼容版本发布：{ontology.get('name')} {new_version}",
            "body": body,
            "severity": "critical",
            "payload": {"changeset_id": changeset.get("id"),
                        "ontology_id": ontology.get("id"),
                        "new_version": new_version,
                        "impact": {k: v for k, v in impact.items() if k != "diff"}},
        })
    except Exception:  # noqa: BLE001——通告失败不阻断发布
        logger.exception("breaking_release 通告失败 project_id=%s", project_id)
        return None
