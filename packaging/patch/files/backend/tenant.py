"""tenant：项目可见性分级 + 项目内角色 + 本体共享等级（V2 多租户修复，2026-11-26）。

新模型（docs/多租户权限修复方案.md，决策 D1-D4）：
- 「租户（tenant）」概念退役：部门降级为纯组织属性，不再作为隐式访问边界。
- 项目可见性 visibility 三级：
  - private   ：owner + 显式成员（members 名单，带项目内角色）；
  - department：owner(=创建人, project_admin) + 同部门其他登录用户(viewer)；
  - company   ：owner(project_admin) + 全部其他登录用户(viewer)。
  缺失/非法 visibility = **legacy**：沿用 HF-15 旧口径（显式 tenant_id 优先、部门回退），
  供存量项目「未确认前维持现状」双跑；admin 逐个确认后切换新口径。
- 项目内角色 project_role：project_admin(read/write/review/项目级管理) / editor(read/write) /
  viewer(read)。有效动作判定链（§4.3）：平台 admin → 本体级 grant（含 none 拒绝）→
  项目级 grant → 项目内角色；**全局角色不再决定跨项目可见性（D3）**，仅管平台级端点。
- 本体共享等级（§4.4，独立于项目可见性）：private=owner+项目成员中 editor/project_admin；
  project=shared_with；department=项目所属部门登录用户；public=全部登录用户。
  存量本体无 sharing 字段视为 department（不收紧既有协作）。
- 实例可见 = 项目可访问 且 schema 可见（INV-2：跨共享范围仅见 schema，实例不可见）。
- 跨可见范围访问一律 404「项目不存在」（不泄露存在性）。
- ONTOLOGY_AUTH_ENABLED=false（测试态豁免）时全部检查放行，与 M2-A 同口径。
"""
from __future__ import annotations

from typing import Any, Optional

from fastapi import Query, Request

from core.responses import ApiError
from logging_setup import get_logger

logger = get_logger("tenant")

SHARING_LEVELS = ("private", "project", "department", "public")
VISIBILITY_LEVELS = ("private", "department", "company")
LEGACY_VISIBILITY = "legacy"
PROJECT_ROLES = ("project_admin", "editor", "viewer")
ROLE_RANK = {"viewer": 1, "editor": 2, "project_admin": 3}
PROJECT_ROLE_ACTIONS: dict[str, list[str]] = {
    "project_admin": ["read", "write", "review"],
    "editor": ["read", "write"],
    "viewer": ["read"],
}

EVENT_SHARING_CHANGE = "sharing_change"
EVENT_CONTENT_OPEN = "content_open_grant"
EVENT_CONTENT_REVOKE = "content_open_revoke"


# --------------------------------------------------------------------------- #
# 基础判定
# --------------------------------------------------------------------------- #
def current_user(request: Request) -> Optional[dict[str, Any]]:
    """请求身份：鉴权关闭时返回 dev 管理员（测试态豁免）；未登录返回 None。"""
    user = getattr(request.state, "auth_user", None)
    if user is None:
        import auth as auth_svc
        if not auth_svc.auth_enabled():
            return {"id": "dev", "username": "dev", "role": "admin",
                    "grants": [], "tenant_id": "default"}
        return None
    return user


def bypass() -> bool:
    """测试态豁免（ONTOLOGY_AUTH_ENABLED=false）：与 M2-A 同口径全部放行。"""
    import auth as auth_svc
    return not auth_svc.auth_enabled()


def is_admin(user: Optional[dict[str, Any]]) -> bool:
    return bool(user) and user.get("role") == "admin"


# --------------------------------------------------------------------------- #
# legacy 口径（HF-15，存量项目未确认可见性前双跑；确认后不再消费）
# --------------------------------------------------------------------------- #
def _dept_key(v: Any) -> str:
    """部门归一：""/"default"/"默认部门" 三种写法归一为 default。"""
    s = str(v or "").strip()
    if not s or s == "默认部门" or s.lower() == "default":
        return "default"
    return s


def _effective_tenant(rec: dict[str, Any], tenant_field: str, dept_field: str) -> str:
    """HF-15：显式租户（非 default 值）优先，否则部门作为租户别名，最后 default。"""
    explicit = (rec.get(tenant_field) or "").strip()
    if explicit and explicit.lower() != "default":
        return explicit
    return _dept_key(rec.get(dept_field))


def user_tenant(user: Optional[dict[str, Any]]) -> str:
    return _effective_tenant(user or {}, "tenant_id", "department")


def project_tenant(project: Optional[dict[str, Any]]) -> str:
    """项目所属租户（legacy 口径）：显式 tenant_id 优先，否则回退 department。"""
    if not project:
        return "default"
    return _effective_tenant(project, "tenant_id", "department")


def same_tenant(user: Optional[dict[str, Any]], project: Optional[dict[str, Any]]) -> bool:
    if is_admin(user):
        return True
    return user_tenant(user) == project_tenant(project)


# --------------------------------------------------------------------------- #
# 新模型：项目可见性 + 项目内角色（§4.1/§4.2）
# --------------------------------------------------------------------------- #
def project_visibility(project: Optional[dict[str, Any]]) -> str:
    """项目可见性：private/department/company；缺失或非法 → legacy（双跑旧口径）。"""
    v = (project or {}).get("visibility")
    return v if v in VISIBILITY_LEVELS else LEGACY_VISIBILITY


def visibility_confirmed(project: Optional[dict[str, Any]]) -> bool:
    return bool((project or {}).get("visibility_confirmed"))


def project_owner(project: Optional[dict[str, Any]]) -> Optional[str]:
    p = project or {}
    return p.get("owner") or p.get("created_by")


def project_members(project: Optional[dict[str, Any]]) -> list[dict[str, Any]]:
    return (project or {}).get("members") or []


def _can_access_private(user: dict[str, Any], project: dict[str, Any]) -> bool:
    username = user.get("username")
    owner = project_owner(project)
    if owner and username == owner:
        return True
    return any(m.get("user") == username for m in project_members(project))


def can_access_project(user: Optional[dict[str, Any]],
                       project: Optional[dict[str, Any]]) -> bool:
    """项目可见性判定（§4.1/§4.3）。未命中 = 无访问 → 调用方一律 404。

    - 测试态豁免 / 平台 admin → 全部可见；
    - legacy（未确认）→ HF-15 旧口径 same_tenant（不收紧存量行为）；
    - company → 全部登录用户；
    - department → 同部门登录用户（部门归一匹配）；项目部门缺失（default 桶）
      按 private 收紧（风险缓解：收紧而非放大）；
    - private → owner + 显式成员。
    """
    if bypass():
        return True
    if user is None:
        return False
    if is_admin(user):
        return True
    project = project or {}
    vis = project_visibility(project)
    if vis == LEGACY_VISIBILITY:
        return same_tenant(user, project)
    if vis == "company":
        return True
    if vis == "department":
        pd = _dept_key(project.get("department"))
        if pd == "default":
            return _can_access_private(user, project)
        return _dept_key(user.get("department")) == pd
    return _can_access_private(user, project)


def project_role(user: Optional[dict[str, Any]],
                 project: Optional[dict[str, Any]]) -> Optional[str]:
    """项目内角色（§4.2）。无访问返回 None；命中 can_access_project 后取角色。

    - admin / 测试态 → project_admin；
    - legacy：owner → project_admin；其余按旧 RBAC（含 write → editor，否则 viewer），
      与旧口径（全局角色决定租户内动作）保持一致；
    - private：members 名单中的角色（owner 自动 project_admin）；
    - department / company：owner → project_admin，其他 → viewer（D1/D2）。
    """
    if user is None:
        return None
    if bypass() or is_admin(user):
        return "project_admin"
    project = project or {}
    if not can_access_project(user, project):
        return None
    vis = project_visibility(project)
    username = user.get("username")
    owner = project_owner(project)
    if vis == LEGACY_VISIBILITY:
        if owner and username == owner:
            return "project_admin"
        import auth as auth_svc
        acts = auth_svc.effective_actions(user, project.get("id") or "default", None)
        return "editor" if "write" in acts else "viewer"
    if vis == "private":
        if owner and username == owner:
            return "project_admin"
        for m in project_members(project):
            if m.get("user") == username:
                return m.get("role") if m.get("role") in PROJECT_ROLES else "viewer"
        return None
    return "project_admin" if (owner and username == owner) else "viewer"


def has_min_role(user: Optional[dict[str, Any]], project: Optional[dict[str, Any]],
                 min_role: str) -> bool:
    """项目内角色是否 ≥ min_role。legacy 项目不强制（动作门禁仍由全局角色链路承担，
    未确认项目维持现状，避免行为突变）。"""
    if min_role not in ROLE_RANK:
        return True
    if bypass() or is_admin(user):
        return True
    if project_visibility(project or {}) == LEGACY_VISIBILITY:
        return True
    role = project_role(user, project)
    return bool(role) and ROLE_RANK.get(role, 0) >= ROLE_RANK[min_role]


def min_role_for_action(action: str) -> str | None:
    """动作 → 项目内最低角色（新模型）：read→viewer、write→editor、review→project_admin。"""
    if action in ("read",):
        return "viewer"
    if action in ("write",):
        return "editor"
    if action in ("review",):
        return "project_admin"
    return None


def effective_project_actions(user: Optional[dict[str, Any]],
                              project: Optional[dict[str, Any]],
                              project_id: str | None,
                              ontology_id: str | None) -> list[str]:
    """有效动作判定链（§4.3，自上而下取首个命中）：
    1. 平台 admin → 全部动作；
    2. 本体级 grant（显式覆盖，含 none=拒绝）；
    3. 项目级 grant；
    4. 项目内角色映射；legacy 项目/无项目记录 → 旧口径（全局角色）。
    未命中（无访问）→ 空集。
    """
    if user is None:
        return []
    if is_admin(user):
        import auth as auth_svc
        return list(auth_svc.ROLES["admin"]["actions"])
    import auth as auth_svc
    grants = user.get("grants") or []
    if ontology_id:
        g = next((g for g in grants if g.get("scope") == "ontology"
                  and g.get("target") == ontology_id), None)
        if g is not None:
            return list(auth_svc.GRANT_LEVELS.get(g.get("level", "none"), []))
    g = next((g for g in grants if g.get("scope") == "project"
              and g.get("target") == project_id), None)
    if g is not None:
        return list(auth_svc.GRANT_LEVELS.get(g.get("level", "none"), []))
    if project is None or project_visibility(project) == LEGACY_VISIBILITY:
        return list(auth_svc.ROLES.get(user.get("role", "viewer"),
                                       auth_svc.ROLES["viewer"])["actions"])
    role = project_role(user, project)
    return list(PROJECT_ROLE_ACTIONS.get(role, [])) if role else []


# --------------------------------------------------------------------------- #
# 项目级访问门禁（TC-06-01）
# --------------------------------------------------------------------------- #
def _project(project_id: str) -> Optional[dict[str, Any]]:
    try:
        from api.router_projects import get_project_store
        return get_project_store().get(project_id)
    except Exception:  # noqa: BLE001
        return None


def get_project_record(project_id: str) -> Optional[dict[str, Any]]:
    """公开别名（中间件/路由共用）：读项目元数据，失败返回 None。"""
    return _project(project_id)


def ensure_project_access(request: Request, project_id: str,
                          min_role: str | None = None) -> None:
    """跨可见范围访问项目级资源一律 404（不泄露存在性）。

    min_role（可选）：项目级最低角色要求（写→editor、管理→project_admin）；
    仅对新模型项目强制，legacy 项目维持现状（动作门禁由全局角色链路承担）。
    本体/实例另走资源级判定（schema 可跨项目共享）。
    """
    if bypass():
        return
    user = current_user(request)
    if user is None:
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    if is_admin(user):
        return
    project = _project(project_id)
    if not project or not can_access_project(user, project):
        raise ApiError("NOT_FOUND", "项目不存在", http_status=404)
    if min_role and not has_min_role(user, project, min_role):
        raise ApiError("FORBIDDEN", "项目角色不足，无法执行该操作", http_status=403)


def project_tenant_guard(request: Request,
                         project_id: str | None = Query(default="default")) -> None:
    """FastAPI 路由级依赖：项目级资源统一可见性门禁（TC-06-01 / §4.3）。

    按 HTTP 方法选择最低角色（仅新模型项目强制）：
    GET/HEAD/OPTIONS 与只读计算型 POST → viewer；审批型 POST（REVIEW_POST_RE）→
    project_admin；其余写 POST → editor。legacy 项目只执行 404 隔离，动作门禁
    仍由中间件全局角色链路承担（未确认项目维持现状）。
    """
    min_role: str | None = None
    method = (request.method or "").upper()
    if method not in ("GET", "HEAD", "OPTIONS"):
        import auth as auth_svc
        path = request.url.path
        if auth_svc.REVIEW_POST_RE.match(path):
            min_role = "project_admin"
        elif not auth_svc.READ_ONLY_POST_RE.match(path):
            min_role = "editor"
    ensure_project_access(request, project_id or "default", min_role)


# --------------------------------------------------------------------------- #
# 本体 schema 可见性（TC-06-02/03 / §4.4）
# --------------------------------------------------------------------------- #
def ontology_owner(ont: dict[str, Any]) -> Optional[str]:
    return ont.get("owner") or ont.get("created_by")


def effective_sharing(ont: dict[str, Any]) -> str:
    """存量本体无 sharing 字段时视为 department（不收紧既有同租户协作）。"""
    return ont.get("sharing") if ont.get("sharing") in SHARING_LEVELS else "department"


def _legacy_schema_visible(user: dict[str, Any], project: Optional[dict[str, Any]],
                           ont: dict[str, Any]) -> bool:
    """legacy 口径：同租户按等级（department/public/project 指定），跨租户仅 public/project。"""
    sharing = effective_sharing(ont)
    if same_tenant(user, project):
        if sharing in ("department", "public"):
            return True
        return sharing == "project" and user.get("username") in (ont.get("shared_with") or [])
    if sharing == "public":
        return True
    return sharing == "project" and user.get("username") in (ont.get("shared_with") or [])


def schema_visible(user: Optional[dict[str, Any]], project: Optional[dict[str, Any]],
                   ont: dict[str, Any]) -> bool:
    """schema 可见性：owner / admin / 按共享等级（§4.4，独立于项目可见性）。

    新模型项目：department 等级 = 项目所属部门登录用户；private = owner + 项目成员中
    editor/project_admin（不再对部门自动开放）；public = 全部登录用户；project = shared_with。
    legacy 项目：沿用旧口径（同租户 department/public 可见，跨租户仅 public/project）。
    """
    if user is None:
        return False
    if is_admin(user):
        return True
    if ontology_owner(ont) == user.get("username"):
        return True
    project = project or {}
    if project_visibility(project) == LEGACY_VISIBILITY:
        return _legacy_schema_visible(user, project, ont)
    sharing = effective_sharing(ont)
    if sharing == "public":
        return True
    if sharing == "project":
        return user.get("username") in (ont.get("shared_with") or [])
    if sharing == "department":
        return _dept_key(user.get("department")) == _dept_key(project.get("department"))
    # private：owner 已命中；其余仅项目成员中的 editor/project_admin
    role = project_role(user, project)
    return role in ("editor", "project_admin")


def ensure_schema_visible(request: Request, project_id: str, ont: dict[str, Any]) -> dict[str, Any]:
    """不可见一律 404「本体不存在」，与资源不存在同文案（TC-06-02 不泄露存在性）。返回当前用户。"""
    user = current_user(request)
    if bypass() or schema_visible(user, _project(project_id), ont):
        return user or {}
    raise ApiError("NOT_FOUND", "本体不存在", http_status=404)


def can_write_schema(user: Optional[dict[str, Any]], project_id: str,
                     ont: dict[str, Any]) -> bool:
    """schema 写权限：admin / owner / 项目内 editor/project_admin 且 RBAC 允许 write。

    共享只授读：跨共享范围（含 public/project 共享可见）非 owner 一律拒绝（TC-06-08）。
    legacy 项目沿用旧口径（owner 直通；同租户 + 全局角色 write）。
    """
    if user is None:
        return False
    if is_admin(user):
        return True
    project = _project(project_id) or {}
    if ontology_owner(ont) == user.get("username"):
        if project_visibility(project) == LEGACY_VISIBILITY:
            return True  # 旧口径：owner 直通
        if not can_access_project(user, project):
            return False
        return True
    if project_visibility(project) == LEGACY_VISIBILITY:
        if not same_tenant(user, project or {}):
            return False
        import auth as auth_svc
        return "write" in auth_svc.effective_actions(user, project_id, ont.get("id"))
    if not can_access_project(user, project):
        return False
    role = project_role(user, project)
    if role not in ("editor", "project_admin"):
        return False
    return "write" in effective_project_actions(user, project, project_id, ont.get("id"))


def ensure_schema_write(request: Request, project_id: str, ont: dict[str, Any]) -> dict[str, Any]:
    user = current_user(request)
    if bypass() or can_write_schema(user, project_id, ont):
        return user or {}
    raise ApiError("FORBIDDEN", "共享仅授 schema 只读，写操作被拒", http_status=403)


def can_manage_sharing(user: Optional[dict[str, Any]], project_id: str, ont: dict[str, Any]) -> bool:
    """共享等级调整：仅 owner 或 admin（等级变更属治理操作）。"""
    if user is None:
        return False
    return is_admin(user) or ontology_owner(ont) == user.get("username")


# --------------------------------------------------------------------------- #
# 实例可见性（TC-06-05 / TC-06-07 / INV-2）
# --------------------------------------------------------------------------- #
def instance_read_allowed(user: Optional[dict[str, Any]], project_id: str,
                          ont: dict[str, Any]) -> bool:
    """实例可见 = 项目可访问 且 schema 可见（跨共享范围仅可见 schema，INV-2）。

    legacy 项目：项目可访问 = same_tenant（旧口径，记录缺失视为 default 桶，不收紧存量）。
    """
    if user is None:
        return False
    if is_admin(user):
        return True
    project = _project(project_id)
    if project is None:
        project = {}  # legacy 虚拟 default 桶口径
        if not same_tenant(user, project):
            return False
        return schema_visible(user, project, ont)
    if not can_access_project(user, project):
        return False
    return schema_visible(user, project, ont)


def instance_uploader(rec: dict[str, Any]) -> Optional[str]:
    return rec.get("uploaded_by") or rec.get("created_by")


def instance_is_connection_type(project_id: str, rec: dict[str, Any]) -> bool:
    """源连接型实例判定：经候选的 source_type=external_mcp 判定；无候选元数据按上传型处理。"""
    cid = rec.get("candidate_id")
    if not cid:
        return False
    try:
        from core.storage import JsonStore
        cand = JsonStore("ingest_candidates", project_id=project_id).get(cid)
    except Exception:  # noqa: BLE001
        return False
    return bool(cand) and cand.get("source_type") == "external_mcp"


def _known_departments() -> set[str]:
    """已知部门集合（项目 + 用户，归一化，剔除 default 桶），开放范围校验用。"""
    depts: set[str] = set()
    for p in _all_projects():
        depts.add(_dept_key(p.get("department")))
    import auth as auth_svc
    for u in auth_svc.list_users():
        depts.add(_dept_key(u.get("department")))
    depts.discard("default")
    return depts


def content_open_cap(project_id: str, ont: dict[str, Any]) -> tuple[set[str], set[str]]:
    """开放上限 = 共享等级可见范围，返回 (允许的用户名集合, 允许的部门集合)。

    新模型：department 等级 = 项目所属部门（部门概念取代租户集合）；
    private 等级 = owner + 项目成员中 editor/project_admin；public = 全部用户/已知部门。
    legacy 项目沿用旧口径（租户集合）。
    """
    import auth as auth_svc
    project = _project(project_id) or {}
    sharing = effective_sharing(ont)
    if sharing == "private":
        owner = ontology_owner(ont)
        users = {owner} if owner else set()
        if project_visibility(project) != LEGACY_VISIBILITY:
            users |= {m.get("user") for m in project_members(project)
                      if m.get("role") in ("editor", "project_admin") and m.get("user")}
        return users, set()
    if sharing == "project":
        return set(ont.get("shared_with") or []), set()
    if sharing == "department":
        if project_visibility(project) == LEGACY_VISIBILITY:
            tenant = project_tenant(project)
            users = {u["username"] for u in auth_svc.list_users() if user_tenant(u) == tenant}
            return users, {tenant}
        dept = _dept_key(project.get("department"))
        users = {u["username"] for u in auth_svc.list_users()
                 if _dept_key(u.get("department")) == dept}
        return users, set() if dept == "default" else {dept}
    # public：全部用户 / 全部已知部门
    all_users = {u["username"] for u in auth_svc.list_users()}
    return all_users, _known_departments()


def _all_projects() -> list[dict[str, Any]]:
    try:
        from api.router_projects import get_project_store
        return get_project_store().list()
    except Exception:  # noqa: BLE001
        return []


def content_visible(user: Optional[dict[str, Any]], project_id: str,
                    rec: dict[str, Any], ont: dict[str, Any]) -> bool:
    """上传型实例字段内容可见性：上传者/admin/显式开放范围内；存量无上传者按项目可访问放行。

    源连接型实例：内容以访问者身份联邦代查（TC-06-06），平台侧存量读取不收紧
    （V2-02 实例数据模型随 M4/D3 落地，边界如实标注）。
    """
    if user is None:
        return False
    if is_admin(user):
        return True
    if instance_is_connection_type(project_id, rec):
        return True
    uploader = instance_uploader(rec)
    if not uploader:
        # 存量实例无上传者元数据：不收紧既有行为（新模型按项目可访问，legacy 按同租户）
        project = _project(project_id) or {}
        return can_access_project(user, project)
    if uploader == user.get("username"):
        return True
    open_rec = rec.get("content_open") or {}
    if user.get("username") in (open_rec.get("users") or []):
        return True
    if _dept_key(user.get("department")) in {
            _dept_key(d) for d in (open_rec.get("departments") or [])}:
        return True
    return False


def mask_instance_content(rec: dict[str, Any]) -> dict[str, Any]:
    """内容受限时保留元数据（键/类型/关系），字段值置空并显式标记（不静默）。"""
    masked = dict(rec)
    masked["instance"] = {}
    masked["content_restricted"] = True
    return masked


# --------------------------------------------------------------------------- #
# 开放范围校验（TCE-06-01 / TCE-06-02）
# --------------------------------------------------------------------------- #
def validate_open_targets(project_id: str, ont: dict[str, Any],
                          users: list[str], departments: list[str]) -> dict[str, list[str]]:
    """开放目标合法性：账号必须存在（TCE-06-01）、必须在共享等级可见范围内（TCE-06-02）。"""
    import auth as auth_svc
    cap_users, cap_depts = content_open_cap(project_id, ont)
    existing = {u["username"] for u in auth_svc.list_users()}
    invalid_users = [u for u in users if u not in existing]
    out_of_cap_users = [u for u in users if u in existing and u not in cap_users]
    # 部门目标以「已知部门」为全集（新模型）；legacy 项目沿用租户集合全集（旧口径）
    project = _project(project_id) or {}
    if project_visibility(project) == LEGACY_VISIBILITY:
        all_depts = {project_tenant(p) for p in _all_projects()}
    else:
        all_depts = _known_departments()
    invalid_depts = [d for d in departments if d not in all_depts]
    out_of_cap_depts = [d for d in departments if d in all_depts and d not in cap_depts]
    return {
        "invalid_users": invalid_users,
        "out_of_cap_users": out_of_cap_users,
        "invalid_departments": invalid_depts,
        "out_of_cap_departments": out_of_cap_depts,
    }


def merge_open_targets(rec: dict[str, Any], users: list[str],
                       departments: list[str]) -> dict[str, list[str]]:
    open_rec = dict(rec.get("content_open") or {})
    open_rec["users"] = sorted(set((open_rec.get("users") or [])) | set(users))
    open_rec["departments"] = sorted(set((open_rec.get("departments") or [])) | set(departments))
    return open_rec


def remove_open_targets(rec: dict[str, Any], users: list[str],
                        departments: list[str]) -> dict[str, list[str]]:
    open_rec = dict(rec.get("content_open") or {})
    open_rec["users"] = [u for u in (open_rec.get("users") or []) if u not in set(users)]
    open_rec["departments"] = [d for d in (open_rec.get("departments") or []) if d not in set(departments)]
    return open_rec


# --------------------------------------------------------------------------- #
# 审计
# --------------------------------------------------------------------------- #
def _audit(event: str, actor: str, target: str, detail: dict[str, Any]) -> None:
    try:
        import auth as auth_svc
        auth_svc.audit(event, actor=actor, target=target, detail=detail)
    except Exception as e:  # noqa: BLE001
        logger.warning("tenant audit failed for %s: %s", event, e)


def audit_sharing_change(actor: str, project_id: str, ont_id: str,
                         old: str, new: str, shared_with: list[str]) -> None:
    _audit(EVENT_SHARING_CHANGE, actor, ont_id, {
        "project_id": project_id, "from": old, "to": new, "shared_with": shared_with,
    })


def audit_content_open(actor: str, project_id: str, instance_id: str,
                       users: list[str], departments: list[str], revoked: bool = False) -> None:
    _audit(EVENT_CONTENT_REVOKE if revoked else EVENT_CONTENT_OPEN, actor, instance_id, {
        "project_id": project_id, "users": users, "departments": departments,
    })
