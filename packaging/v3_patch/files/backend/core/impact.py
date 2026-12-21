"""V3.0 FP-D02 影响面分析（impl-B §3.4）。

analyze_impact(changeset) -> ImpactReport：
- instances_affected / sample_ids：受影响实例（被删属性有值的实例数）；
- projects：引用项目（融合/模板引用该本体）；
- mcp_consumers：MCP 消费方（服务账号 scopes 命中该本体）；
- diff：复用变更单既有 before/after 快照。

 VB19/VB20（变更单详情展示）与 VB12（B05 通告内容）消费本结构。
"""
from __future__ import annotations

from typing import Any

from core.storage import JsonStore
from logging_setup import get_logger

logger = get_logger("core.impact")


def _removed_attr_ids(diff: dict) -> set[str]:
    out: set[str] = set()
    for c in (diff or {}).get("changes") or []:
        if c.get("kind") in ("attribute_removed", "object_removed"):
            if c.get("attribute_id"):
                out.add(str(c["attribute_id"]))
            # 对象级删除：其全部属性视作受影响
            for a in (c.get("attributes") or []):
                if isinstance(a, dict) and a.get("id"):
                    out.add(str(a["id"]))
                elif isinstance(a, str):
                    out.add(a)
    return out


def _new_enums(diff: dict) -> dict[str, list]:
    """改枚举域（constraint enum 变更）：{attr_id: new_enum}。"""
    out: dict[str, list] = {}
    for c in (diff or {}).get("changes") or []:
        if c.get("kind") == "attribute_updated":
            new = ((c.get("after") or {}).get("constraints") or {}).get("enum")
            old = ((c.get("before") or {}).get("constraints") or {}).get("enum")
            if new is not None and new != old:
                out[str(c.get("attribute_id"))] = list(new)
    return out


def analyze_impact(project_id: str, changeset: dict) -> dict:
    """对不兼容提案做三维影响面扫描。返回 ImpactReport（impl-B §3.4 结构）。"""
    ontology_id = str(changeset.get("ontology_id") or "")
    diff = changeset.get("diff") or {}
    model = changeset.get("model") or changeset.get("proposal_model") or {}
    removed = _removed_attr_ids(diff)
    enums = _new_enums(diff)
    affected_attrs = removed | set(enums.keys())

    # ① 受影响实例：属性有值的实例数
    instances_affected = 0
    sample_ids: list[str] = []
    try:
        inst_store = JsonStore("instances", project_id=project_id)
        for r in inst_store.all():
            if ontology_id and str(r.get("ontology_id") or "") != ontology_id:
                continue
            inst = r.get("instance") or {}
            if any(k in inst and inst.get(k) not in (None, "") for k in affected_attrs):
                instances_affected += 1
                if len(sample_ids) < 20:
                    sample_ids.append(str(r.get("id") or ""))
    except Exception:  # noqa: BLE001
        logger.exception("impact 实例扫描失败 project_id=%s", project_id)

    # ② 引用项目：融合/模板引用该本体
    projects: list[dict] = []
    try:
        from core.project_store import ProjectStore
        ps = ProjectStore()
        for p in ps.list():
            pid = p.get("id")
            if not pid or pid == project_id:
                continue
            refs = []
            for rec in JsonStore("ontologies", project_id=pid).all():
                for f in rec.get("fusions") or []:
                    if str(f.get("source_ontology_id") or f.get("ontology_id") or "") == ontology_id:
                        refs.append({"kind": "fusion", "ontology_id": rec.get("id"),
                                     "name": rec.get("name")})
                for t in rec.get("template_refs") or []:
                    if str(t.get("ontology_id") or "") == ontology_id:
                        refs.append({"kind": "template", "ontology_id": rec.get("id"),
                                     "name": rec.get("name")})
            if refs:
                projects.append({"project_id": pid, "name": p.get("name"), "refs": refs})
    except Exception:  # noqa: BLE001
        logger.exception("impact 项目扫描失败 project_id=%s", project_id)

    # ③ MCP 消费方：服务账号 scopes 命中该本体
    mcp_consumers: list[dict] = []
    try:
        from mcp_server import get_mcp_server
        server = get_mcp_server()
        for acct in JsonStore("mcp_service_accounts", project_id=project_id).all():
            scopes = {str(s).strip() for s in (acct.get("scopes") or [])}
            hit = (not scopes) or (ontology_id in scopes)
            if hit:
                mcp_consumers.append({
                    "account_id": acct.get("id"), "name": acct.get("name"),
                    "role": acct.get("role"), "scope_hit": ontology_id in scopes,
                })
        # 已发布即存在工具消费面
        published = ontology_id in (server._published_ontologies.get(project_id) or [])
    except Exception:  # noqa: BLE001
        published = False
        logger.exception("impact MCP 消费方扫描失败 project_id=%s", project_id)

    return {
        "ontology_id": ontology_id,
        "instances_affected": instances_affected,
        "sample_ids": sample_ids,
        "affected_attributes": sorted(affected_attrs),
        "enum_changes": {k: v for k, v in enums.items()},
        "projects": projects,
        "mcp_consumers": mcp_consumers,
        "mcp_published": published,
        "diff": diff,
    }
