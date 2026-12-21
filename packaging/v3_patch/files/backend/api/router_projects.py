"""项目管理路由：项目 CRUD + 可见性/成员/owner 管理（V2 多租户修复，2026-11-26）。

新口径（docs/多租户权限修复方案.md）：
- 创建项目：默认 private，创建者 = owner = project_admin（不再继承「用户租户」）；
- 列表按 can_access_project 过滤（全局角色不再决定跨项目可见性，D3）；
- 项目级管理（删除/归档/恢复/共享提升/改可见性/转移 owner/成员）仅 project_admin，
  操作留审计；legacy（未确认可见性）项目维持现状口径。
"""
from __future__ import annotations

import json as _json
from typing import Any

from fastapi import APIRouter, Query, Request

from core.last_project import get_last_project
from core.project_store import ProjectStore
from core.responses import ApiError, list_payload, parse_pagination, success
from logging_setup import get_logger
from schemas.project import ProjectCreate, ProjectMemberAdd, ProjectOwnerTransfer, ProjectUpdate
from tenant import (
    VISIBILITY_LEVELS,
    bypass, can_access_project, current_user, ensure_project_access,
    is_admin, project_role, project_visibility,
)

router = APIRouter(prefix="/api/projects", tags=["projects"])


def _now() -> str:
    """V3.0：ISO 时间戳（UTC）。"""
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat()


def _json_store(collection: str, project_id: str):
    from core.storage import JsonStore
    return JsonStore(collection, project_id=project_id)
logger = get_logger("api.projects")
_store = ProjectStore()


def _audit(event: str, actor: str, target: str, detail: dict[str, Any] | None = None) -> None:
    try:
        import auth as auth_svc
        auth_svc.audit(event, actor=actor, target=target, detail=detail or {})
    except Exception as e:  # noqa: BLE001
        logger.warning("projects audit failed for %s: %s", event, e)


def _annotate(rec: dict[str, Any], user: dict[str, Any] | None) -> dict[str, Any]:
    """列表/详情统一附：有效可见性、确认状态、当前用户项目内角色。"""
    rec = dict(rec)
    rec.setdefault("status", "active")
    rec.setdefault("department", "默认部门")
    rec["visibility"] = project_visibility(rec)
    rec["visibility_confirmed"] = bool(rec.get("visibility_confirmed"))
    rec["my_role"] = project_role(user, rec)
    return rec


@router.post("", status_code=201)
def create_project(payload: ProjectCreate, request: Request):
    user = current_user(request) or {}
    # 部门为纯组织属性：未显式指定时默认跟随创建者部门（department 级必填由前端约束）
    if not (payload.department or "").strip():
        payload.department = (user.get("department") or "").strip() or None
    owner = user.get("username") or "dev"
    rec = _store.create(payload, owner=owner)
    _audit("project_create", owner, rec["id"],
           {"name": rec["name"], "visibility": rec.get("visibility"),
            "department": rec.get("department")})
    logger.info("create_project id=%s name=%s visibility=%s owner=%s",
                rec["id"], rec["name"], rec.get("visibility"), owner)
    return success(_annotate(rec, user), http_status=201)


@router.get("")
def list_projects(
    request: Request,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100, alias="pageSize"),
    with_stats: bool = Query(default=False, description="附带项目级统计（本体数/实例数/数据量），首页总览用"),
    department: str | None = Query(default=None, description="按所属部门精确过滤（纯组织属性筛选）"),
):
    page, page_size = parse_pagination(page, page_size)
    items = _store.list()
    user = current_user(request)
    if not bypass() and not is_admin(user):
        # V2 修复（D3）：非管理员仅见 can_access_project 命中的项目
        # （legacy 项目 = 旧同租户口径；company 全员；department 同部门；private 成员）
        items = [rec for rec in items if can_access_project(user, rec)]
    if department:
        items = [rec for rec in items if (rec.get("department") or "默认部门") == department]
    total = len(items)
    start = (page - 1) * page_size
    page_items = [_annotate(rec, user) for rec in items[start: start + page_size]]
    if with_stats:
        from mcp_server import get_mcp_server
        mcp = get_mcp_server()
        for rec in page_items:
            st = _store.stats(rec["id"])
            rec["stats"] = st
            rec["mcp_published"] = mcp.server_active(rec["id"])
    data = list_payload(page_items, total, page, page_size)
    # GAP-07：当前身份的默认项目（最近使用且可读 → 该 id；否则 null）
    last = get_last_project((user or {}).get("id"))
    if last:
        from api.dependencies import _project_readable  # 懒导入：依赖层与路由层互不顶层耦合
        if not _project_readable(request, last):
            last = None
    data["default_project"] = last
    return success(data)


@router.get("/{project_id}")
def get_project(request: Request, project_id: str):
    ensure_project_access(request, project_id)
    rec = _store.get(project_id)
    if not rec:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    return success(_annotate(rec, current_user(request)))


@router.put("/{project_id}")
def update_project(request: Request, project_id: str, payload: ProjectUpdate):
    """项目基础信息（名称/描述/部门）：项目级管理操作，仅 project_admin（新模型强制）。"""
    ensure_project_access(request, project_id, min_role="project_admin")
    rec = _store.get(project_id)
    if not rec:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    patch = {k: v for k, v in payload.model_dump(exclude_unset=True).items() if k != "visibility"}
    if "department" in patch:
        patch["department"] = (patch["department"] or "").strip() or "默认部门"
    if not patch:
        return success(_annotate(rec, current_user(request)))
    updated = _store.update(project_id, patch)
    user = current_user(request) or {}
    _audit("project_update", user.get("username", "-"), project_id, detail=patch)
    return success(_annotate(updated or rec, user))


@router.patch("/{project_id}")
def patch_project(request: Request, project_id: str, payload: ProjectUpdate):
    """改可见性（§P2-3）：仅 project_admin / 平台 admin，审计 project_visibility_change。

    - department 级要求项目有非默认部门（缺失时前端须补，或随本请求一并传 department）；
    - owner 不变性：任何可见性下 owner 仍是唯一自动 project_admin（D1/D2）。
    """
    ensure_project_access(request, project_id, min_role="project_admin")
    rec = _store.get(project_id)
    if not rec:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    vis = payload.visibility
    if vis is None or vis not in VISIBILITY_LEVELS:
        raise ApiError("BAD_REQUEST", "缺少合法的 visibility（private/department/company）", http_status=400)
    dept = (payload.department or "").strip()
    if vis == "department" and not (dept and dept not in ("default", "默认部门")):
        if not ((rec.get("department") or "").strip() and rec["department"] not in ("default", "默认部门")):
            raise ApiError("BAD_REQUEST", "department 级项目必须指定非默认部门", http_status=400)
    user = current_user(request) or {}
    updated = _store.set_visibility(project_id, vis, department=dept or None)
    _audit("project_visibility_change", user.get("username", "-"), project_id,
           detail={"from": project_visibility(rec), "to": vis,
                   "department": (updated or {}).get("department")})
    logger.info("project_visibility_change id=%s %s -> %s by=%s",
                project_id, project_visibility(rec), vis, user.get("username"))
    return success(_annotate(updated or rec, user))


@router.post("/{project_id}/members", status_code=201)
def add_project_member(request: Request, project_id: str, payload: ProjectMemberAdd):
    """private 项目加成员/调整成员角色（§P2-3，审计 project_member_grant）。"""
    ensure_project_access(request, project_id, min_role="project_admin")
    rec = _store.get(project_id)
    if not rec:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    if project_visibility(rec) != "private":
        raise ApiError("BAD_REQUEST", "成员名单仅 private 项目支持（department/company 按范围自动只读，D2）",
                       http_status=400)
    import auth as auth_svc
    if not any(u.get("username") == payload.username for u in auth_svc.list_users()):
        raise ApiError("BAD_REQUEST", f"用户不存在: {payload.username}", http_status=400)
    user = current_user(request) or {}
    updated = _store.add_member(project_id, payload.username, payload.role,
                                user.get("username", "-"))
    _audit("project_member_grant", user.get("username", "-"), project_id,
           detail={"username": payload.username, "role": payload.role})
    return success(_annotate(updated or rec, user), http_status=201)


@router.delete("/{project_id}/members/{username}")
def remove_project_member(request: Request, project_id: str, username: str):
    """移除成员（owner 不可移除，须先转移；§P2-3，审计 project_member_revoke）。"""
    ensure_project_access(request, project_id, min_role="project_admin")
    rec = _store.get(project_id)
    if not rec:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    if project_visibility(rec) != "private":
        raise ApiError("BAD_REQUEST", "成员名单仅 private 项目支持", http_status=400)
    if (rec.get("owner") or rec.get("created_by")) == username:
        raise ApiError("BAD_REQUEST", "owner 不可移除，请先转移 owner", http_status=400)
    user = current_user(request) or {}
    updated = _store.remove_member(project_id, username)
    _audit("project_member_revoke", user.get("username", "-"), project_id,
           detail={"username": username})
    return success(_annotate(updated or rec, user))


@router.patch("/{project_id}/owner")
def transfer_project_owner(request: Request, project_id: str, payload: ProjectOwnerTransfer):
    """转移 owner（仅 private；§P2-3，审计 project_owner_transfer）。原 owner 降级 editor。"""
    ensure_project_access(request, project_id, min_role="project_admin")
    rec = _store.get(project_id)
    if not rec:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    if project_visibility(rec) != "private":
        raise ApiError("BAD_REQUEST", "owner 转移仅 private 项目支持", http_status=400)
    import auth as auth_svc
    if not any(u.get("username") == payload.username for u in auth_svc.list_users()):
        raise ApiError("BAD_REQUEST", f"用户不存在: {payload.username}", http_status=400)
    user = current_user(request) or {}
    old_owner = rec.get("owner") or rec.get("created_by")
    updated = _store.set_owner(project_id, payload.username, user.get("username", "-"))
    # V3.0 FP-C04：移交完成 → 状态机回归 normal（清悬空标记，VB15/VB16 链路收口）
    if rec.get("ownership_state") in ("dangling", "pending_handover"):
        updated = _store.update(project_id, {
            "ownership_state": "normal", "dangling_owner": False,
            "handover_required": False, "ownership_updated_at": _now(),
        }) or updated
    _audit("project_owner_transfer", user.get("username", "-"), project_id,
           detail={"from": old_owner, "to": payload.username,
                   "ownership_state": (updated or {}).get("ownership_state") or "normal"})
    logger.info("project_owner_transfer id=%s %s -> %s by=%s",
                project_id, old_owner, payload.username, user.get("username"))
    return success(_annotate(updated or rec, user))


@router.get("/{project_id}/todos")
def project_todos(request: Request, project_id: str):
    """V3.0 FP-B04：待办聚合（VB09：三类待办+滞留时长；VB10：SLA 超时标红+通知）。

    - changesets_pending：待审变更单；
    - cosign_pending：待会签（融合签字口径，status=pending 的 fusion 签字请求）；
    - candidates_pending：待审实例候选（ingest_candidates status=pending）；
    - handover_pending：owner 悬空待移交（FP-C04，admin 面板可见）。
    每项含 age_hours 与 sla_breach（滞留 > SLA_HOURS，env ONTOLOGY_SLA_HOURS，默认 24）。
    """
    import os
    import time as _t
    from fastapi.responses import JSONResponse
    from core.responses import fail
    user = current_user(request) or {}
    rec = _store.get(project_id)
    if not rec:
        return fail(ApiError("NOT_FOUND", "项目不存在", http_status=404))
    try:
        sla_hours = float(os.getenv("ONTOLOGY_SLA_HOURS", "24"))
    except ValueError:
        sla_hours = 24.0
    now = _t.time()

    def _age_hours(ts) -> float:
        try:
            from datetime import datetime
            s = str(ts).replace("Z", "+00:00")
            dt = datetime.fromisoformat(s)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=__import__("datetime").timezone.utc)
            return max(0.0, (now - dt.timestamp()) / 3600.0)
        except Exception:  # noqa: BLE001
            return 0.0

    def _item(id_, title, ts, extra=None):
        age = _age_hours(ts)
        d = {"id": id_, "title": title, "age_hours": round(age, 2),
             "sla_breach": bool(sla_hours > 0 and age > sla_hours)}
        if extra:
            d.update(extra)
        return d

    changesets_pending, cosign_pending, candidates_pending = [], [], []
    try:
        for cs in _json_store("changesets", project_id).all():
            if cs.get("status") == "pending":
                changesets_pending.append(_item(
                    cs.get("id"), f"变更单待审：{cs.get('ontology_name')} → {cs.get('target_version')}",
                    cs.get("submitted_at"),
                    {"requested_approver": cs.get("requested_approver"),
                     "default_reviewer_hint": rec.get("default_reviewer")}))
    except Exception:  # noqa: BLE001
        pass
    try:
        for f in _json_store("fusion_requests", project_id).all():
            if f.get("status") == "pending":
                cosign_pending.append(_item(
                    f.get("id"), f"待会签：{f.get('ontology_name') or f.get('fusion_id') or '融合签字'}",
                    f.get("requested_at") or f.get("created_at")))
    except Exception:  # noqa: BLE001
        pass
    try:
        for c in _json_store("ingest_candidates", project_id).all():
            if c.get("status") == "pending":
                candidates_pending.append(_item(
                    c.get("id"), f"候选待审：{c.get('object_type') or c.get('source') or '实例候选'}",
                    c.get("created_at") or c.get("submitted_at")))
    except Exception:  # noqa: BLE001
        pass
    handover = []
    if rec.get("ownership_state") in ("dangling", "pending_handover") or rec.get("dangling_owner"):
        handover.append(_item(project_id,
                              f"项目 owner 悬空待移交（原 owner：{rec.get('owner') or '已删除'}）",
                              rec.get("dangling_owner_since") or rec.get("created_at"),
                              {"new_owner_required": True}))
    breach_events = 0
    for grp in (changesets_pending, cosign_pending, candidates_pending, handover):
        for it in grp:
            if it.get("sla_breach"):
                breach_events += 1
    if breach_events:
        # VB10：SLA 超时触发通知（站内信；邮件按渠道规则 sla_breach 默认发）
        try:
            import notification as notif_svc
            from core.project_store import ProjectStore
            _p = ProjectStore().get(project_id) or {}
            _uname2id = {u.get("username"): u.get("id") for u in __import__("auth").list_users()}
            _recips = [_uname2id[x] for x in {_p.get("owner"), _p.get("default_reviewer")} if x in _uname2id]
            if _recips:
                notif_svc.publish_event({
                    "event_type": "sla_breach",
                    "recipients": _recips,
                    "sender": "系统",
                    "title": f"待办 SLA 超时：{rec.get('name')}（{breach_events} 项滞留 >{sla_hours:g}h）",
                    "body": f"项目「{rec.get('name')}」有 {breach_events} 项待办超过 SLA（{sla_hours:g} 小时），请及时处理。",
                    "payload": {"project_id": project_id, "breach_count": breach_events},
                })
        except Exception:  # noqa: BLE001——通知失败不阻断聚合
            pass
    return success({
        "changesets_pending": changesets_pending,
        "cosign_pending": cosign_pending,
        "candidates_pending": candidates_pending,
        "handover_pending": handover,
        "sla_hours": sla_hours,
        "sla_breach_total": breach_events,
    })


@router.delete("/{project_id}")
def delete_project(request: Request, project_id: str):
    ensure_project_access(request, project_id, min_role="project_admin")
    if project_id in ("default", "_shared"):
        raise ApiError("FORBIDDEN_WRITE", "不能删除默认项目或共享库", http_status=403)
    if not _store.get(project_id):
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    user = current_user(request) or {}
    # 级联：MCP 发布态下线（尽力而为，未发布则忽略）
    from mcp_server import get_mcp_server
    try:
        get_mcp_server().unpublish(project_id)
    except Exception:  # noqa: BLE001
        logger.warning("delete_project: MCP unpublish failed project_id=%s", project_id)
    _store.delete(project_id)  # 内部级联删除数据目录与归档包
    _audit("project_delete", actor=user.get("username", "-"), target=project_id)
    logger.info("delete_project id=%s", project_id)
    return success({"deleted": True})


@router.post("/{project_id}/archive")
def archive_project(project_id: str, request: Request):
    """归档项目：只保留索引（本体清单/计数），重数据压缩到 archives/<id>.zip。"""
    # HF-15：项目级管理操作，新模型强制 project_admin（legacy 维持现状口径）
    ensure_project_access(request, project_id, min_role="project_admin")
    if project_id in ("default", "_shared"):
        raise ApiError("FORBIDDEN_WRITE", "不能归档默认项目或共享库", http_status=403)
    rec = _store.get(project_id)
    if not rec:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    if rec.get("status") == "archived":
        raise ApiError("BAD_REQUEST", "项目已处于归档状态", http_status=400)
    user = current_user(request) or {}
    # 归档前下线 MCP 发布态（归档后项目不可选，端点必须不可用）
    from mcp_server import get_mcp_server
    try:
        get_mcp_server().unpublish(project_id)
    except Exception:  # noqa: BLE001
        logger.warning("archive_project: MCP unpublish failed project_id=%s", project_id)
    try:
        result = _store.archive(project_id)
    except FileNotFoundError:
        raise ApiError("NOT_FOUND", "项目数据目录不存在，无法归档", http_status=404)
    _audit("project_archive", actor=user.get("username", "-"), target=project_id)
    logger.info("archive_project id=%s size=%s", project_id, (result.get("archive_info") or {}).get("archive_size"))
    return success(result)


@router.post("/{project_id}/restore")
def restore_project(project_id: str, request: Request):
    """恢复归档项目：解压归档包回原目录，status 置回 active。"""
    ensure_project_access(request, project_id, min_role="project_admin")
    rec = _store.get(project_id)
    if not rec:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    if rec.get("status") != "archived":
        raise ApiError("BAD_REQUEST", "项目未处于归档状态，无需恢复", http_status=400)
    user = current_user(request) or {}
    try:
        result = _store.restore(project_id)
    except FileNotFoundError:
        raise ApiError("NOT_FOUND", "归档包不存在，无法恢复（数据可能已丢失）", http_status=404)
    _audit("project_restore", actor=user.get("username", "-"), target=project_id)
    logger.info("restore_project id=%s", project_id)
    return success(result)


@router.post("/{project_id}/promote-to-shared")
def promote_to_shared(request: Request, project_id: str, ontology_id: str = Query(...)):
    """MVP：仅给出功能提示，真正提升到共享库保留到下个版本。"""
    ensure_project_access(request, project_id, min_role="project_admin")
    rec = _store.get(project_id)
    if not rec:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    logger.info("promote-to-shared requested project_id=%s ontology_id=%s (MVP: noop)", project_id, ontology_id)
    return success({
        "promoted": False,
        "reason": "共享库功能将在下个版本开放，MVP 仅保留操作入口用于演示。",
        "project_id": project_id,
        "ontology_id": ontology_id,
    })


@router.post("/{project_id}/seed-example", status_code=201)
def seed_example_project(request: Request, project_id: str):
    """GAP-13 示例项目一条龙：为项目预置示例本体（内置约束示范模板）＋示例实例（每对象 3 条）。

    - 本体经 create_ontology 走与人工建模相同通道（业务校验/审计/RDF 同步），落为 draft；
    - 幂等保护：项目已有本体时 409（避免重复种导致用户数据混淆）；
    - 实例经 InstanceStore 直插（与 CSV 入库记录同构，source=example_seed 便于溯源筛选）。
    """
    ensure_project_access(request, project_id, min_role="editor")
    rec = _store.get(project_id)
    if not rec:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    if rec.get("status") == "archived":
        raise ApiError("BAD_REQUEST", "归档项目不能填充示例数据", http_status=400)
    from api.router_ontologies import _store_for as _onto_store_for, create_ontology
    from core.instance_store import get_instance_store
    from example_seed import build_example_instances, find_builtin_template

    tpl = find_builtin_template()
    if not tpl:
        raise ApiError("NOT_FOUND", "内置示例模板不存在", http_status=404)
    if _onto_store_for(project_id).all():
        raise ApiError("EXAMPLE_EXISTS", "该项目已存在本体，示例数据仅向空项目提供（新建空项目即可一键体验）", http_status=409)
    from schemas.ontology import OntologyCreate
    response = create_ontology(OntologyCreate(**tpl["model"]), request=request, project_id=project_id, namespace=None)
    import json as _json
    ontology = _json.loads(response.body.decode("utf-8")).get("data") or {}
    records = build_example_instances(ontology)
    store = get_instance_store(project_id)
    for r in records:
        store.insert(r)
    logger.info("seed_example project_id=%s ontology_id=%s instances=%d", project_id, ontology.get("id"), len(records))
    return success({
        "ontology_id": ontology.get("id"),
        "ontology_name": ontology.get("name"),
        "objects": len(ontology.get("objects") or []),
        "instances": len(records),
        "template_id": tpl["id"],
    }, http_status=201)


def get_project_store() -> ProjectStore:
    return _store
