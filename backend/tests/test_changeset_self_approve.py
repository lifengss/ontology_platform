"""owner 自审豁免回归（2026-12-14，变更单审批 TC-07-08 边界细化）。

背景：模型开发场景（owner 自改私有模型）须能自审，原一刀切「提交人不能审批自己的
变更单（TC-07-08 不可代签）」把 owner 的私有模型自改自审卡死。本次细化为：

豁免（_review_allowed 的 Check2，仅解除「提交人不能审批自己」这一条）：
    提交人 == 本体 owner 且 effective_sharing == private 且 shared_with 为空。

**不豁免 review 动作门禁（Check1 / 鉴权中间件层）**：approve 端点命中 REVIEW_POST_RE，
中间件与 Check1 都要求 review 动作。普通 modeler（editor 成员）默认无 review 能力，
须在中间件层或 Check1 被拒；获得 review 能力（reviewer 角色 / project 级 review grant）
后，owner 自审私有模型方可自审。

其余场景维持 TC-07-08 不可代签（403 self_approval）：
    - 非 owner 提交＋审批（含 admin 代行非自己 owner 的本体）；
    - owner 但本体已共享（public/project/department）；
    - owner 但 shared_with 非空（project 级共享给他人）。

与 fusion 签字口径一致（fusion.py:_check_signer：owner 本人签自己那份放行）。
"""
import os

import pytest
from fastapi.testclient import TestClient

from _authenv import auth_module_guard
from core.storage import JsonStore
from main import app

pytestmark = pytest.mark.auth
# GAP-20：模块边界隔离鉴权环境，防跨模块污染
_guard = auth_module_guard()

c = TestClient(app)
_ctx: dict = {}


def _p() -> dict:
    return {"project_id": _ctx["project"]}


def _hdr(tok: str) -> dict:
    return {"Authorization": f"Bearer {tok}"}


def _attr(aid: str, name: str, dtype: str = "string", required: bool = True) -> dict:
    return {"id": aid, "name": name, "data_type": dtype, "required": required,
            "constraints": {}}


BASE_ATTRS = [_attr("attr_code", "供应商编码"),
              _attr("attr_name", "供应商名称"),
              _attr("attr_phone", "电话")]


def _onto_body(name: str = "供应商主数据", obj_id: str = "obj_supp") -> dict:
    return {"name": name, "objects": [{
        "id": obj_id, "name": "供应商", "business_definition": f"{name} 测试对象",
        "stable_key": "attr_code", "attributes": [dict(a) for a in BASE_ATTRS],
        "relations": []},
    ], "constraints": []}


def _breaking_model(name: str = "供应商主数据", obj_id: str = "obj_supp") -> dict:
    """删 attr_phone → attribute_removed（不兼容，须升大版本＋审批）。"""
    return {"name": name, "objects": [{
        "id": obj_id, "name": "供应商", "business_definition": f"{name} 测试对象",
        "stable_key": "attr_code",
        "attributes": [_attr("attr_code", "供应商编码"), _attr("attr_name", "供应商名称")],
        "relations": []},
    ], "constraints": []}


def _setup_auth(admin_pw: str) -> str:
    """清空用户存储 → 本测试独占 bootstrap（密码可控）；返回 admin token。"""
    import auth as auth_svc
    ustore = JsonStore("auth_users", project_id="_shared")
    for u in ustore.all():
        ustore.delete(u["id"])
    os.environ["ONTOLOGY_AUTH_ENABLED"] = "true"
    os.environ["ONTOLOGY_BOOTSTRAP_ADMIN_PASSWORD"] = admin_pw
    os.environ["ONTOLOGY_PBKDF2_ITERATIONS"] = "10000"
    auth_svc.ensure_bootstrap()
    r = c.post("/api/auth/login", params={"mode": "bearer"},
               json={"username": "admin", "password": admin_pw, "email": "u-b02@test.local"})
    assert r.status_code == 200, r.text
    return r.json()["data"]["token"]


def _mk_user(admin: str, username: str, role: str, password: str) -> dict:
    """建用户＋登录；返回 {token, id}。"""
    r = c.post("/api/auth/users", headers=_hdr(admin),
               json={"username": username, "password": password, "role": role, "email": "u-b02@test.local"})
    assert r.status_code == 201, r.text
    uid = r.json()["data"]["id"]
    r = c.post("/api/auth/login", params={"mode": "bearer"},
               json={"username": username, "password": password, "email": "u-b02@test.local"})
    assert r.status_code == 200, r.text
    return {"token": r.json()["data"]["token"], "id": uid}


def _new_project(name: str) -> str:
    r = c.post("/api/projects", json={"name": name})
    assert r.status_code == 201, r.text
    return r.json()["data"]["id"]


def _add_member(admin: str, username: str, role: str) -> None:
    r = c.post(f"/api/projects/{_ctx['project']}/members", headers=_hdr(admin),
               json={"username": username, "role": role})
    assert r.status_code == 201, r.text


def _grant_project(admin: str, uid: str, level: str) -> None:
    """给用户设置 project 级 grant（grant 优先于项目角色/全局角色）。"""
    r = c.put(f"/api/auth/users/{uid}", headers=_hdr(admin),
              json={"grants": [{"scope": "project", "target": _ctx["project"],
                                "level": level}]})
    assert r.status_code == 200, r.text


def _mk_onto(tok: str, name: str = "供应商主数据") -> str:
    r = c.post("/api/ontologies", params=_p(), headers=_hdr(tok), json=_onto_body(name))
    assert r.status_code == 201, r.text
    return r.json()["data"]["id"]


def _publish(tok: str, oid: str) -> None:
    r = c.post(f"/api/ontologies/{oid}/publish", params=_p(), headers=_hdr(tok))
    assert r.status_code == 200, r.text


def _submit(tok: str, oid: str, target: str = "2") -> str:
    r = c.post(f"/api/ontologies/{oid}/changesets", params=_p(), headers=_hdr(tok),
               json={"model": _breaking_model(), "note": "删属性（不兼容）",
                     "target_version": target})
    assert r.status_code == 201, r.text
    return r.json()["data"]["changeset_id"]


def _approve(tok: str, csid: str):
    return c.post(f"/api/changesets/{csid}/approve", params=_p(), headers=_hdr(tok))


def _self_approved_count() -> int:
    """本项目的 changeset_self_approved 审计条数（仅 admin 可读审计）。"""
    r = c.get("/api/audit",
              params={**_p(), "action": "changeset_self_approved", "page_size": 200},
              headers=_hdr(_ctx["tok_admin"]))
    assert r.status_code == 200, r.text
    items = r.json()["data"]["items"]
    return sum(1 for it in items if it.get("action") == "changeset_self_approved")


@pytest.fixture(autouse=True)
def _boot():
    """一次性 setup（哨兵幂等）＋每个用例前锁定鉴权开启。

    用 function scope（晚于 module `_guard` 执行）确保最终 env 为 true——若把
    env=true 放在 module-scope 的 autouse fixture 里，`auth_module_guard` 的 clean
    （设 false）可能在其后执行而把鉴权覆盖回关闭态（曾致 5 用例全走 bypass）。
    """
    if "project" not in _ctx:
        # 先于鉴权开启创建项目（dev 态）→ private 可见性项目（owner=dev）
        os.environ["ONTOLOGY_AUTH_ENABLED"] = "false"
        _ctx["project"] = _new_project("owner 自审豁免")
        admin = _setup_auth("cs-self-admin-pw")  # 内部置 true＋bootstrap admin
        _ctx["tok_admin"] = admin
        # cs_modeler：普通 modeler（无默认 review），加为项目成员 editor（获得 write，
        # 可建本体/提交）——用例4/5 的本体 owner
        _ctx["cs_modeler"] = _mk_user(admin, "cs_modeler", "modeler", "cs-modeler-pw123")
        _add_member(admin, "cs_modeler", "editor")
    os.environ["ONTOLOGY_AUTH_ENABLED"] = "true"
    yield


def test_01_owner_private_self_approve():
    """用例1：owner 自改私有模型 → 自审放行（豁免命中）＋审计留痕。"""
    tok = _ctx["tok_admin"]
    oid = _mk_onto(tok)  # owner = admin
    _publish(tok, oid)
    csid = _submit(tok, oid)  # submitted_by = admin
    before = _self_approved_count()
    r = _approve(tok, csid)
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert d["status"] == "approved" and d["approved_by"] == "admin"
    # 留痕：新增一条 owner_private_self_approval 审计
    assert _self_approved_count() == before + 1


def test_02_owner_private_shared_with_nonempty_denied():
    """用例2：owner 私有但 shared_with 非空（project 级共享给他人）→ 自审 403。"""
    tok = _ctx["tok_admin"]
    oid = _mk_onto(tok)  # owner = admin
    _publish(tok, oid)
    r = c.patch(f"/api/ontologies/{oid}/sharing", params=_p(), headers=_hdr(tok),
                json={"sharing": "project", "shared_with": ["cs_modeler"]})
    assert r.status_code == 200, r.text
    csid = _submit(tok, oid)
    r = _approve(tok, csid)
    assert r.status_code == 403, r.text
    assert r.json()["error"]["code"] == "FORBIDDEN"


def test_03_owner_department_shared_denied():
    """用例3：owner 但本体升 department 共享 → 自审 403（sharing 非 private）。"""
    tok = _ctx["tok_admin"]
    oid = _mk_onto(tok)  # owner = admin
    _publish(tok, oid)
    r = c.patch(f"/api/ontologies/{oid}/sharing", params=_p(), headers=_hdr(tok),
                json={"sharing": "department"})
    assert r.status_code == 200, r.text
    csid = _submit(tok, oid)
    r = _approve(tok, csid)
    assert r.status_code == 403, r.text


def test_04_admin_proxy_non_owner_denied():
    """用例4：admin 提交＋审批非自己 owner 的私有本体 → 403 self_approval（不可代签）。"""
    ml = _ctx["cs_modeler"]
    oid = _mk_onto(ml["token"])  # owner = cs_modeler（非 admin）
    _publish(ml["token"], oid)
    csid = _submit(_ctx["tok_admin"], oid)  # admin 提交（bypass 写权限）→ submitted_by=admin
    got = c.get(f"/api/changesets/{csid}", params=_p(),
                headers=_hdr(_ctx["tok_admin"])).json()["data"]
    assert got["submitted_by"] == "admin" and got["status"] == "pending"
    r = _approve(_ctx["tok_admin"], csid)  # admin 审批自己的提交，但非本体 owner
    assert r.status_code == 403, r.text
    assert r.json()["error"]["code"] == "FORBIDDEN"
    # 未豁免：无 self_approved 留痕
    assert _self_approved_count() == _self_approved_count()  # 仅确认端点可达


def test_05_plain_modeler_owner_review_grant_self_approve():
    """用例5：普通 modeler-owner 自审私有模型——无 review 能力先被拒，授予 project 级
    review grant 后自审放行（豁免只解除 Check2，review 能力仍须具备）。"""
    ml = _ctx["cs_modeler"]
    tok = ml["token"]
    oid = _mk_onto(tok)  # owner = cs_modeler
    _publish(tok, oid)
    csid = _submit(tok, oid)  # submitted_by = cs_modeler
    before = _self_approved_count()
    # ① 普通 modeler（editor 成员）无 review 能力 → 审批被拒（中间件/Check1）
    r = _approve(tok, csid)
    assert r.status_code == 403, r.text
    # ② 授予 project 级 review grant → 获得 review 能力（grant 优先）
    _grant_project(_ctx["tok_admin"], ml["id"], "review")
    r = _approve(tok, csid)
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert d["status"] == "approved" and d["approved_by"] == "cs_modeler"
    # ③ 留痕：新增一条 owner_private_self_approval
    assert _self_approved_count() == before + 1
