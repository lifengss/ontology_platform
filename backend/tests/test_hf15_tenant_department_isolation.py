"""HF-15：部门即隔离边界（多租户隔离失效修复，2026-11-26）→ V2 新模型口径。

原缺陷：新建建模人用户（无论部门）登录后可见全部部门项目并可编辑任意项目。
根因链：UI 建用户/项目 tenant_id 恒 "default"，隔离判定只看 tenant_id → 过滤条件恒真；
前端部门仅 localStorage 本地筛选；archive/restore/promote 漏校验。

V2 多租户权限修复（2026-11-26）后，本测试按方案 §P2「HF-15 相关用例转为
『部门级可见性』口径」重写：
- 部门级项目（visibility=department）：owner=project_admin 可写，同部门其余用户
  viewer 只读（D2），跨部门 404 不泄露存在性（D3）；
- private 项目：仅 owner+成员名单可见，非成员 404；
- company 项目：全员可见，非 owner viewer 只读（D1）；
- legacy 项目（无 visibility，未确认）：维持 HF-15 旧口径双跑（test_10）。
纯函数 legacy 口径测试（test_01~03/09）保留为双跑回归。
"""
from __future__ import annotations

import json
import sys
import uuid  # noqa: E402
from pathlib import Path  # noqa: E402
from types import SimpleNamespace  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))  # noqa: E402

import pytest  # noqa: E402

import tenant as tenant_svc  # noqa: E402
from api import router_projects  # noqa: E402
from api.router_projects import _store as project_store  # noqa: E402
from core.responses import ApiError  # noqa: E402
from schemas.project import ProjectCreate  # noqa: E402

DEPT_A = "华东一部"
DEPT_B = "华北二部"


def _fake_request(user):
    """鉴权开启态下注入身份（与 auth_filter 的 request.state.auth_user 同构）。"""
    return SimpleNamespace(state=SimpleNamespace(auth_user=user))


@pytest.fixture()
def auth_on(monkeypatch):
    monkeypatch.setenv("ONTOLOGY_AUTH_ENABLED", "true")
    yield
    monkeypatch.setenv("ONTOLOGY_AUTH_ENABLED", "false")


def _mk_project(name: str, department: str, visibility: str = "department",
                owner: str = "dev") -> dict:
    """走真实 create：新模型项目默认落 visibility/owner/members（与 UI 通道一致）。"""
    payload = ProjectCreate(name=name, department=department, visibility=visibility)
    rec = project_store.create(payload, tenant_id="default", owner=owner)
    return rec


def _mk_legacy_project(name: str, department: str) -> dict:
    """存量项目形态：无 visibility 字段（未确认）→ legacy 双跑口径。"""
    rec = _mk_project(name, department)
    return project_store.update(rec["id"], {
        "visibility": None, "visibility_confirmed": False, "members": [], "owner": None,
    }) or rec


def _user(username: str, department: str, role: str = "modeler") -> dict:
    return {"id": f"u-{username}", "username": username, "role": role,
            "grants": [], "tenant_id": "default", "department": department}


# --------------------------------------------------------------------------- #
# 纯函数：legacy 口径回归（双跑期保留；存量未确认项目仍消费）
# --------------------------------------------------------------------------- #

def test_01_dept_key_normalization():
    assert tenant_svc._dept_key("") == "default"
    assert tenant_svc._dept_key("  ") == "default"
    assert tenant_svc._dept_key("default") == "default"
    assert tenant_svc._dept_key("DEFAULT") == "default"
    assert tenant_svc._dept_key("默认部门") == "default"
    assert tenant_svc._dept_key(DEPT_A) == DEPT_A


def test_02_tenant_fallback_chain():
    # 显式非 default 租户优先（存量显式租户用法不受影响）
    assert tenant_svc.user_tenant({"tenant_id": "t-x", "department": DEPT_A}) == "t-x"
    assert tenant_svc.project_tenant({"tenant_id": "t-x", "department": DEPT_A}) == "t-x"
    # tenant_id 为 default（UI 建用户/项目的实际落值）→ 回退部门
    assert tenant_svc.user_tenant({"tenant_id": "default", "department": DEPT_A}) == DEPT_A
    assert tenant_svc.project_tenant({"tenant_id": "default", "department": DEPT_B}) == DEPT_B
    # 历史数据无 department → default（行为不收紧）
    assert tenant_svc.user_tenant({"tenant_id": "default", "department": ""}) == "default"
    assert tenant_svc.project_tenant({"tenant_id": "default", "department": "默认部门"}) == "default"
    assert tenant_svc.project_tenant(None) == "default"


def test_03_same_tenant_by_department():
    u_a = _user("u_a", DEPT_A)
    p_a = {"tenant_id": "default", "department": DEPT_A}
    p_b = {"tenant_id": "default", "department": DEPT_B}
    p_legacy = {"tenant_id": "default"}  # 无部门历史项目 = default 桶
    assert tenant_svc.same_tenant(u_a, p_a) is True
    assert tenant_svc.same_tenant(u_a, p_b) is False
    assert tenant_svc.same_tenant(u_a, p_legacy) is False  # 部门用户不再看得到 default 桶
    u_none = _user("u_none", "")
    assert tenant_svc.same_tenant(u_none, p_legacy) is True
    assert tenant_svc.same_tenant(u_none, p_a) is False
    admin = {"role": "admin", "tenant_id": "default", "department": DEPT_A}
    assert tenant_svc.same_tenant(admin, p_b) is True


# --------------------------------------------------------------------------- #
# 部门级可见性（D2）：owner 可写 / 同部门只读 / 跨部门 404
# --------------------------------------------------------------------------- #

def test_04_department_project_roles(auth_on):
    owner_a = "owner_a"
    p_a = project_store.get("hf15-dept-a") or _mk_project("hf15-dept-a", DEPT_A,
                                                          owner=owner_a)
    p_b = project_store.get("hf15-dept-b") or _mk_project("hf15-dept-b", DEPT_B,
                                                          owner="owner_b")
    ont = {"id": "ont1", "owner": None}  # 非 owner；sharing 缺省 department
    # owner：project_admin → 项目门禁通过＋可写 schema
    u_own = _user(owner_a, DEPT_A)
    tenant_svc.ensure_project_access(_fake_request(u_own), p_a["id"])
    assert tenant_svc.can_write_schema(u_own, p_a["id"], ont) is True
    # 同部门非 owner：D2 → viewer 只读（可读实例、拒写 schema）
    u_peer = _user("peer_a", DEPT_A)
    tenant_svc.ensure_project_access(_fake_request(u_peer), p_a["id"])
    assert tenant_svc.project_role(u_peer, p_a) == "viewer"
    assert tenant_svc.can_write_schema(u_peer, p_a["id"], ont) is False
    assert tenant_svc.instance_read_allowed(u_peer, p_a["id"], ont) is True
    # 跨部门：项目门禁 404 不泄露存在性；拒写；实例不可读
    u_b = _user("u_b", DEPT_B)
    with pytest.raises(ApiError) as ei:
        tenant_svc.ensure_project_access(_fake_request(u_b), p_a["id"])
    assert ei.value.http_status == 404
    assert tenant_svc.can_write_schema(u_b, p_a["id"], ont) is False
    assert tenant_svc.instance_read_allowed(u_b, p_a["id"], ont) is False
    # 项目记录缺失（default 桶）→ 部门用户拒写
    assert tenant_svc.can_write_schema(u_peer, "no-such-project", ont) is False


def test_05_list_projects_filtered(auth_on):
    p_a = project_store.get("hf15-list-a") or _mk_project("hf15-list-a", DEPT_A)
    p_b = project_store.get("hf15-list-b") or _mk_project("hf15-list-b", DEPT_B)
    u_a = _user("list_a", DEPT_A)
    resp = router_projects.list_projects(_fake_request(u_a), page=1, page_size=100,
                                         department=None, with_stats=False)
    # 注：直接调用 FastAPI 路由函数时必须显式传 department/with_stats，
    # 否则默认值是 Query 对象（truthy）会误触发过滤/统计分支。
    ids = [r["id"] for r in json.loads(resp.body)["data"]["items"]]
    assert p_a["id"] in ids and p_b["id"] not in ids
    # admin 全可见
    admin = {"id": "admin1", "username": "admin", "role": "admin", "grants": [],
             "tenant_id": "default", "department": DEPT_A}
    resp2 = router_projects.list_projects(_fake_request(admin), page=1, page_size=100,
                                          department=None, with_stats=False)
    ids2 = [r["id"] for r in json.loads(resp2.body)["data"]["items"]]
    assert p_a["id"] in ids2 and p_b["id"] in ids2


def test_06_project_access_404_cross_department(auth_on):
    p_b = project_store.get("hf15-acc-b") or _mk_project("hf15-acc-b", DEPT_B)
    u_a = _user("acc_a", DEPT_A)
    with pytest.raises(ApiError) as ei:
        tenant_svc.ensure_project_access(_fake_request(u_a), p_b["id"])
    assert ei.value.http_status == 404  # 不泄露存在性
    # 同部门放行（不抛）
    tenant_svc.ensure_project_access(_fake_request(_user("acc_b", DEPT_B)), p_b["id"])
    # min_role=project_admin：同部门 viewer 角色不足 → 403（D2 只读边界）
    with pytest.raises(ApiError) as ei2:
        tenant_svc.ensure_project_access(_fake_request(_user("acc_v", DEPT_B,
                                                             role="viewer")),
                                         p_b["id"], min_role="project_admin")
    assert ei2.value.http_status == 403


def test_07_private_project_member_only(auth_on):
    p = project_store.get("hf15-priv") or _mk_project("hf15-priv", DEPT_A,
                                                      visibility="private",
                                                      owner="priv_owner")
    # 成员名单加入 editor
    p = project_store.add_member(p["id"], "priv_member", "editor", "priv_owner")
    member = _user("priv_member", DEPT_B)  # 跨部门但显式成员 → 可见可写
    tenant_svc.ensure_project_access(_fake_request(member), p["id"])
    assert tenant_svc.can_write_schema(member, p["id"], {"id": "o", "owner": None}) is True
    # 同部门非成员 → 404（private 不随部门自动开放）
    outsider = _user("priv_out", DEPT_A)
    with pytest.raises(ApiError) as ei:
        tenant_svc.ensure_project_access(_fake_request(outsider), p["id"])
    assert ei.value.http_status == 404


def test_08_company_project_readonly_others(auth_on):
    p = project_store.get("hf15-comp") or _mk_project("hf15-comp", DEPT_A,
                                                      visibility="company",
                                                      owner="comp_owner")
    ont_pub = {"id": "ont2", "owner": None, "sharing": "public"}
    ont_dept = {"id": "ont3", "owner": None}  # sharing 缺省 department
    # 任意部门登录用户可见（D1：company=全员）；public 级本体实例可读
    u_b = _user("comp_b", DEPT_B)
    tenant_svc.ensure_project_access(_fake_request(u_b), p["id"])
    assert tenant_svc.project_role(u_b, p) == "viewer"
    assert tenant_svc.can_write_schema(u_b, p["id"], ont_pub) is False
    assert tenant_svc.instance_read_allowed(u_b, p["id"], ont_pub) is True
    # §4.4：department 级本体 = 项目所属部门用户，跨部门不可见（独立于项目可见性）
    assert tenant_svc.instance_read_allowed(u_b, p["id"], ont_dept) is False
    # owner：project_admin 可写；同部门（= 项目部门）department 级本体可读
    u_own = _user("comp_owner", DEPT_A)
    assert tenant_svc.project_role(u_own, p) == "project_admin"
    assert tenant_svc.can_write_schema(u_own, p["id"], ont_pub) is True
    assert tenant_svc.instance_read_allowed(u_own, p["id"], ont_dept) is True


def test_09_explicit_tenant_usage_unchanged():
    """向后兼容：显式租户（非 default 值）判定与部门无关（legacy 口径）。"""
    u_x = _user("u_x", DEPT_A)
    u_x["tenant_id"] = "tenant-x"
    p_x = {"tenant_id": "tenant-x", "department": DEPT_B}
    p_y = {"tenant_id": "tenant-y", "department": DEPT_A}
    assert tenant_svc.same_tenant(u_x, p_x) is True   # 显式租户匹配，部门仅别名
    assert tenant_svc.same_tenant(u_x, p_y) is False


# --------------------------------------------------------------------------- #
# 端点级：archive/restore 项目角色门禁（新模型 min_role=project_admin）
# --------------------------------------------------------------------------- #

def test_10_archive_restore_role_guard(auth_on):
    p_b = project_store.get("hf15-arch-b") or _mk_project("hf15-arch-b", DEPT_B,
                                                          owner="arch_owner")
    # 跨部门用户 → 404（D3 不泄露存在性）
    u_a = _user("arch_a", DEPT_A)
    with pytest.raises(ApiError) as ei:
        router_projects.archive_project(p_b["id"], _fake_request(u_a))
    assert ei.value.http_status == 404
    with pytest.raises(ApiError) as ei2:
        router_projects.restore_project(p_b["id"], _fake_request(u_a))
    assert ei2.value.http_status == 404
    # 同部门 viewer（D2 只读）→ 403 角色不足
    u_peer = _user("arch_peer", DEPT_B, role="viewer")
    with pytest.raises(ApiError) as ei3:
        router_projects.archive_project(p_b["id"], _fake_request(u_peer))
    assert ei3.value.http_status == 403
    # owner（project_admin）→ 归档放行（随后恢复，还原状态）
    u_own = _user("arch_owner", DEPT_B)
    router_projects.archive_project(p_b["id"], _fake_request(u_own))
    router_projects.restore_project(p_b["id"], _fake_request(u_own))


# --------------------------------------------------------------------------- #
# legacy 双跑：未确认可见性的存量项目维持 HF-15 现状口径
# --------------------------------------------------------------------------- #

def test_11_legacy_project_dual_run(auth_on):
    p = _mk_legacy_project("hf15-legacy", DEPT_A)
    assert tenant_svc.project_visibility(p) == tenant_svc.LEGACY_VISIBILITY
    ont = {"id": "ont3", "owner": None}
    # 同部门 modeler：旧口径 → 可见＋可写（全局角色 write）
    u_a = _user("leg_a", DEPT_A)
    assert tenant_svc.can_access_project(u_a, p) is True
    assert tenant_svc.can_write_schema(u_a, p["id"], ont) is True
    assert tenant_svc.instance_read_allowed(u_a, p["id"], ont) is True
    # 跨部门：旧口径同样隔离
    u_b = _user("leg_b", DEPT_B)
    assert tenant_svc.can_access_project(u_b, p) is False
    assert tenant_svc.can_write_schema(u_b, p["id"], ont) is False
    with pytest.raises(ApiError) as ei:
        tenant_svc.ensure_project_access(_fake_request(u_b), p["id"])
    assert ei.value.http_status == 404
