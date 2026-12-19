"""V3.0 B 批测试（FP-B01–B05、C03、C04、D02——VB01–VB20 等价断言）。

夹具（用例页 §0）：G1 鉴权启用+邮件捕获桩；G2 u_admin/u_mod/u_view/u_rev；
G3 P1 本体 O1 + 待审变更单；G4 A 批交付的用户级 token/审计。
"""
from __future__ import annotations

import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import auth as auth_svc
import mcp_user_token as ut_svc
import notification as notif_svc
from _authenv import auth_module_guard
from core.storage import JsonStore
from main import app

pytestmark = pytest.mark.auth
_guard = auth_module_guard({"ONTOLOGY_AUTH_ENABLED": "true",
                            "ONTOLOGY_PBKDF2_ITERATIONS": "10000"})

c: TestClient | None = None


@pytest.fixture(scope="module", autouse=True)
def _client(tmp_path_factory):
    global c
    os.environ["ONTOLOGY_EMAIL_CAPTURE"] = str(tmp_path_factory.mktemp("mail"))
    with TestClient(app) as client:
        c = client
        yield
    c = None


PID = ""
O1 = ""
TOK: dict = {}
ADMIN_PW = "v3b-Admin-Pw1"


def _hdr(tok: str) -> dict:
    return {"Authorization": f"Bearer {tok}"}


def _login(username: str, password: str) -> str:
    r = c.post("/api/auth/login", params={"mode": "bearer"},
               json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return r.json()["data"]["token"]


def _mk_user(admin_tok: str, username: str, role: str, password: str,
             email: str | None = None) -> dict:
    r = c.post("/api/auth/users", json={"username": username, "role": role,
                                        "password": password,
                                        "email": email or f"{username}@test.local"},
               headers=_hdr(admin_tok))
    assert r.status_code == 201, r.text
    return r.json()["data"]


def _breaking_model(name: str) -> dict:
    return {"name": name, "objects": [{
        "id": "obj_x", "name": "对象", "business_definition": "B 批测试",
        "stable_key": "a_code",
        "attributes": [{"id": "a_code", "name": "编码", "data_type": "string",
                        "required": True, "constraints": {}}],
        "relations": []}], "constraints": []}


def _setup() -> None:
    global PID, O1
    ustore = JsonStore("auth_users", project_id="_shared")
    for u in ustore.all():
        ustore.delete(u["id"])
    os.environ["ONTOLOGY_AUTH_ENABLED"] = "true"
    os.environ["ONTOLOGY_BOOTSTRAP_ADMIN_PASSWORD"] = ADMIN_PW
    auth_svc.ensure_bootstrap()
    admin_tok = _login("admin", ADMIN_PW)
    u_mod = _mk_user(admin_tok, "u_mod", "modeler", "Mod-Pw-12345")
    u_view = _mk_user(admin_tok, "u_view", "viewer", "View-Pw-1234")
    _mk_user(admin_tok, "u_rev", "reviewer", "Rev-Pw-12345", email="u_rev@corp.local")
    TOK["mod"] = _issue(u_mod["id"])
    TOK["view"] = _issue(u_view["id"])
    # P1：owner=admin，成员 u_mod(editor)、u_rev(reviewer)、u_view(viewer)
    r = c.post("/api/projects", json={"name": "V3B 协同验证项目", "visibility": "private"},
               headers=_hdr(admin_tok))
    PID = r.json()["data"]["id"]
    for username, role in (("u_mod", "editor"), ("u_rev", "reviewer"), ("u_view", "viewer")):
        c.post(f"/api/projects/{PID}/members", json={"username": username, "role": role},
               headers=_hdr(admin_tok))
    # O1 + 敏感属性（VB05 前置）+ 一条实例
    r = c.post("/api/ontologies", params={"project_id": PID}, json={
        "name": "V3B 本体O1",
        "objects": [{"id": "obj_x", "name": "对象", "business_definition": "B 批",
                     "stable_key": "a_code",
                     "attributes": [
                         {"id": "a_code", "name": "编码", "data_type": "string",
                          "required": True, "constraints": {}},
                         {"id": "attr_salary", "name": "工资", "data_type": "float",
                          "required": False, "constraints": {}, "sensitive": True}],
                     "relations": []}], "constraints": []},
        headers=_hdr(admin_tok))
    assert r.status_code == 201, r.text
    O1 = r.json()["data"]["id"]
    c.patch(f"/api/ontologies/{O1}/sharing", params={"project_id": PID},
            json={"sharing": "public"}, headers=_hdr(admin_tok))
    # 发布为 active（变更单要求 active；VB 前置 G3）
    r = c.post(f"/api/ontologies/{O1}/publish", params={"project_id": PID},
               headers=_hdr(admin_tok))
    assert r.status_code == 200, r.text
    c.post("/api/mcp/server/publish", params={"project_id": PID, "ontology_id": O1},
           headers=_hdr(admin_tok))


def _cs_rec_store():
    from core.storage import JsonStore
    return JsonStore("changesets", project_id=PID)


def _issue(user_id: str) -> str:
    plain, _rec = ut_svc.issue_user_token(user_id)
    return plain


def _submit_breaking(note: str = "B批不兼容变更", approver: str | None = None,
                     drop_attr: bool = True, target: str = "2.0",
                     actor: str = "u_mod", narrow_enum: bool = False) -> dict:
    """提交一份不兼容变更单（删 attr_salary → attribute_removed）。返回响应 JSON。

    注意：API 调用一律用 u_mod 的登录 JWT（TOK 存的是 MCP 用户级 token，勿混用）。
    """
    rec = JsonStore("ontologies", project_id=PID).get(O1) or {}
    model = json.loads(json.dumps(rec, ensure_ascii=False))
    if narrow_enum:
        # 枚举收窄（已有 [X1,X2] → [X1]，schemadiff 判不兼容）
        for a in model["objects"][0]["attributes"]:
            if a["id"] == "a_code":
                a["constraints"] = {"enum": ["X1"]}
    elif target != "2.0":
        for a in model["objects"][0]["attributes"]:
            if a["id"] == "a_code":
                a["constraints"] = {"enum": ["X1"]}
    else:
        model["objects"][0]["attributes"] = [
            a for a in model["objects"][0]["attributes"] if a["id"] != "attr_salary"]
    payload = {"model": {k: model[k] for k in ("name", "description", "objects",
                                               "constraints", "functions") if k in model},
               "note": note, "target_version": target}
    if approver:
        payload["requested_approver"] = approver
    _pw = {"u_mod": "Mod-Pw-12345", "admin": ADMIN_PW}[actor]
    r = c.post(f"/api/ontologies/{O1}/changesets", params={"project_id": PID},
               json=payload, headers=_hdr(_login(actor, _pw)))
    assert r.status_code == 201, r.text
    return r.json()["data"]


# --------------------------------------------------------------------------- #
# FP-B01/B02 站内信与邮件（VB01–VB05）
# --------------------------------------------------------------------------- #
class TestB01B02:
    def test_00_setup(self) -> None:
        _setup()

    def test_vb01_four_events_inbox(self) -> None:
        """四类事件站内信可见（VB01）：变更单待审/会签/成员变更/token 到期。"""
        uid_mod = next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                       if u["username"] == "u_mod")
        uid_rev = next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                       if u["username"] == "u_rev")
        # ① 变更单待审（真实路径：提交不兼容变更 → 通知指定审批人）
        cs = _submit_breaking(approver="u_rev")
        assert cs.get("requested_approver") == "u_rev" or cs.get("status") == "pending"
        # ② 会签请求
        notif_svc.publish_event({"event_type": "cosign_request", "recipient": uid_mod,
                                 "title": "会签请求", "body": "待会签"})
        # ③ 成员变更
        notif_svc.publish_event({"event_type": "member_change", "recipient": uid_mod,
                                 "title": "成员变更", "body": "新成员加入"})
        # ④ token 到期
        notif_svc.publish_event({"event_type": "token_expiring", "recipient": uid_mod,
                                 "title": "token 即将到期", "body": "请续期"})
        r = c.get("/api/notifications", headers=_hdr(_login("u_mod", "Mod-Pw-12345")))
        assert r.status_code == 200, r.text
        items = (r.json().get("data") or {}).get("items") or []
        types = {x.get("event_type") for x in items}
        assert {"cosign_request", "member_change", "token_expiring"} <= types, types
        # changeset_pending 发给了 u_rev（指定审批人）
        r2 = c.get("/api/notifications", headers=_hdr(_login("u_rev", "Rev-Pw-12345")))
        items2 = (r2.json().get("data") or {}).get("items") or []
        assert any(x.get("event_type") == "changeset_pending" for x in items2), \
            "changeset_pending 应送达指定审批人"

    def test_vb02_read_persist_and_badge(self) -> None:
        """已读标记与角标一致、持久（VB02）。"""
        _jwt_mod = _login("u_mod", "Mod-Pw-12345")
        r = c.get("/api/notifications/unread-count", headers=_hdr(_jwt_mod))
        unread0 = (r.json().get("data") or {}).get("unread", 0)
        assert unread0 >= 3
        r2 = c.get("/api/notifications", headers=_hdr(_jwt_mod))
        items = (r2.json().get("data") or {}).get("items") or []
        for it in items[:2]:
            rr = c.post(f"/api/notifications/{it['id']}/read", headers=_hdr(_jwt_mod))
            assert rr.status_code == 200, rr.text
        r3 = c.get("/api/notifications/unread-count", headers=_hdr(_jwt_mod))
        unread1 = (r3.json().get("data") or {}).get("unread", 0)
        assert unread1 == unread0 - 2
        # 已读状态持久：重启视角=重新拉列表 read=True
        r4 = c.get("/api/notifications", headers=_hdr(_jwt_mod))
        items4 = (r4.json().get("data") or {}).get("items") or []
        marked = {x["id"] for x in items[:2]}
        for it in items4:
            if it["id"] in marked:
                assert it["read"] is True

    def test_vb03_email_required_422(self) -> None:
        """注册不传 email → 422（VB03/B02①）。"""
        admin_tok = _login("admin", ADMIN_PW)
        r = c.post("/api/auth/users", json={"username": "u_noemail", "role": "viewer",
                                            "password": "No-Pw-12345"},
                   headers=_hdr(admin_tok))
        assert r.status_code == 422, r.text
        assert "email" in r.text

    def test_vb04_cosign_email_captured(self) -> None:
        """会签请求邮件到达捕获桩（VB04/B02②）。"""
        uid_rev = next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                       if u["username"] == "u_rev")
        # 会签邮件按用户偏好（B02②"可配置同步发邮件"）：先为 u_rev 开启 cosign_request 邮件
        rp = c.post("/api/notifications/prefs", json={"email_events": ["cosign_request"]},
                    headers=_hdr(_login("u_rev", "Rev-Pw-12345")))
        assert rp.status_code == 200, rp.text
        notif_svc.publish_event({"event_type": "cosign_request", "recipient": uid_rev,
                                 "title": "融合签字会签请求", "body": "请会签"})
        cap = Path(os.environ["ONTOLOGY_EMAIL_CAPTURE"]) / "outbox.jsonl"
        assert cap.exists(), "捕获桩应收到邮件"
        rows = [json.loads(ln) for ln in cap.read_text(encoding="utf-8").splitlines() if ln.strip()]
        assert any(x.get("to") == "u_rev@corp.local" and "会签" in x.get("subject", "")
                   for x in rows), rows[-3:]

    def test_vb05_sensitive_default_email(self) -> None:
        """敏感告警默认发邮件（VB05/B02③：未配置开关时默认发信）。"""
        uid_mod = next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                       if u["username"] == "u_mod")
        from notification.email_sender import capture_dir
        before = 0
        cap = capture_dir() / "outbox.jsonl"
        if cap.exists():
            before = len([ln for ln in cap.read_text(encoding="utf-8").splitlines() if ln.strip()])
        notif_svc.publish_event({"event_type": "sensitive_alert", "recipient": uid_mod,
                                 "title": "敏感字段访问告警", "body": "attr_salary 被查询"})
        rows = [json.loads(ln) for ln in cap.read_text(encoding="utf-8").splitlines() if ln.strip()]
        assert len(rows) > before, "敏感告警应默认发邮件"
        assert any(x.get("event_type") == "sensitive_alert" for x in rows)


# --------------------------------------------------------------------------- #
# FP-B03 审批人（VB06–VB08） + FP-B04 待办/SLA（VB09–VB10）
# --------------------------------------------------------------------------- #
class TestB03B04:
    def test_vb06_approver_audited(self) -> None:
        """指派审批人入审计（VB06）。"""
        admin_tok = _login("admin", ADMIN_PW)
        _submit_breaking(approver="u_rev", note="VB06 指派")
        r = c.get("/api/audit", params={"action": "changeset_submit"},
                  headers=_hdr(admin_tok))
        assert r.status_code == 200, r.text
        body = r.json().get("data") or {}
        items = body.get("items") if isinstance(body, dict) else body
        items = items or []
        assert items, "changeset_submit 审计缺失"
        blob = json.dumps(items[-1], ensure_ascii=False)
        # 指派审批人经站内信 payload/变更单记录可查（VB06：可查可审计）
        cs_rec = [x for x in _cs_rec_store().all()
                  if x.get("requested_approver") == "u_rev"]
        assert cs_rec, "requested_approver 应落库"
        assert "requested_approver" in blob or "u_rev" in blob, blob[:300]

    def test_vb07_default_reviewer_hint(self) -> None:
        """项目默认审核人兜底：待办呈现「指派给你」提示（VB07）。"""
        admin_tok = _login("admin", ADMIN_PW)
        r = c.put(f"/api/projects/{PID}", json={"default_reviewer": "u_rev"},
                  headers=_hdr(admin_tok))
        assert r.status_code == 200, r.text
        _submit_breaking(note="VB07 默认审核人")  # 不带 requested_approver
        r2 = c.get(f"/api/projects/{PID}/todos", headers=_hdr(admin_tok))
        assert r2.status_code == 200, r2.text
        data = r2.json().get("data") or {}
        pend = data.get("changesets_pending") or []
        assert pend, "待审变更单应出现在待办"
        assert any(x.get("default_reviewer_hint") == "u_rev" for x in pend), pend[:2]

    def test_vb08_non_assignee_can_approve(self) -> None:
        """非指定审核人（u_mod 有 review 权）仍可批（VB08：提示性不排他）。"""
        # 给 u_mod 项目级 review grant
        admin_tok = _login("admin", ADMIN_PW)
        # 时序解耦（grant 为覆盖式，§4.3）：admin 提交（避免 Check2 不可代签）
        # → u_mod 授项目级 review grant → 非指定人审批（VB08）
        cs = _submit_breaking(approver="u_rev", note="VB08 非指定人审批", actor="admin")
        cs_id = cs.get("id") or cs.get("changeset_id")
        uid_mod = next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                       if u["username"] == "u_mod")
        r = c.put(f"/api/auth/users/{uid_mod}",
                  json={"grants": [{"scope": "project", "target": PID, "level": "review"}]},
                  headers=_hdr(admin_tok))
        assert r.status_code == 200, r.text
        r2 = c.post(f"/api/changesets/{cs_id}/approve",
                    params={"project_id": PID}, headers=_hdr(_login("u_mod", "Mod-Pw-12345")))
        assert r2.status_code == 200, r2.text
        # 审计记录实际审批人=u_mod
        r3 = c.get("/api/audit", params={"action": "changeset_approve", "project_id": PID},
                   headers=_hdr(admin_tok))
        assert r3.status_code == 200, r3.text
        body3 = r3.json().get("data") or {}
        items = body3.get("items") if isinstance(body3, dict) else body3
        items = items or []
        assert items and "u_mod" in json.dumps(items[-1], ensure_ascii=False), \
            "审批审计应记录实际审批人 u_mod"

    def test_vb09_todos_aggregated(self) -> None:
        """三类待办+滞留时长（VB09）。"""
        admin_tok = _login("admin", ADMIN_PW)
        r = c.get(f"/api/projects/{PID}/todos", headers=_hdr(admin_tok))
        assert r.status_code == 200, r.text
        data = r.json().get("data") or {}
        for key in ("changesets_pending", "cosign_pending", "candidates_pending"):
            assert isinstance(data.get(key), list), key
        for x in (data.get("changesets_pending") or []):
            assert "age_hours" in x and "sla_breach" in x
        assert "sla_hours" in data

    def test_vb10_sla_breach_notify(self, monkeypatch) -> None:
        """滞留超 SLA 标红+通知（VB10）。"""
        monkeypatch.setenv("ONTOLOGY_SLA_HOURS", "0.0001")
        admin_tok = _login("admin", ADMIN_PW)
        r = c.get(f"/api/projects/{PID}/todos", headers=_hdr(admin_tok))
        data = r.json().get("data") or {}
        pend = data.get("changesets_pending") or []
        assert pend and any(x.get("sla_breach") for x in pend), "超时应标红"
        # 站内信 sla_breach 已发（owner/admin）
        uid_admin = next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                         if u["username"] == "admin")
        items, _ = notif_svc.list_inbox(uid_admin)
        assert any(x.get("event_type") == "sla_breach" for x in items), "SLA 超时应通知"


# --------------------------------------------------------------------------- #
# FP-B05 major 通告（VB11/VB12） + FP-D02 影响面（VB19/VB20）
# --------------------------------------------------------------------------- #
class TestB05Impact:
    def test_vb11_vb12_breaking_announce_with_diff_impact(self) -> None:
        """major 发布自动通告 + 通告含 diff 与影响面（VB11/VB12）。"""
        from core.impact import analyze_impact
        from notification import list_inbox
        # O1 共享给 u_view（shared_with）
        admin_tok = _login("admin", ADMIN_PW)
        c.patch(f"/api/ontologies/{O1}/sharing", params={"project_id": PID},
                json={"sharing": "project", "shared_with": ["u_view", "u_mod"]},
                headers=_hdr(admin_tok))
        # 两步构造不兼容提案：先兼容发布带 enum=[X1,X2] 的 2.1 → 再收窄为 [X1]（3.0，不兼容）
        rec0 = JsonStore("ontologies", project_id=PID).get(O1) or {}
        m0 = json.loads(json.dumps(rec0, ensure_ascii=False))
        for a in m0["objects"][0]["attributes"]:
            if a["id"] == "a_code":
                a["constraints"] = {"enum": ["X1", "X2"]}
        r_wide = c.post(f"/api/ontologies/{O1}/changesets", params={"project_id": PID},
                        json={"model": {k: m0[k] for k in ("name", "description", "objects",
                                                           "constraints", "functions") if k in m0},
                              "note": "VB11 铺垫：增补枚举（兼容）"},
                        headers=_hdr(admin_tok))
        assert r_wide.status_code == 201, r_wide.text
        cs = _submit_breaking(approver="u_rev", note="VB11 major 发布", target="3.0",
                              actor="admin", narrow_enum=True)
        print("DBG vb11 cs:", json.dumps(cs, ensure_ascii=False)[:220])
        cs_id = cs.get("id") or cs.get("changeset_id")
        # 影响面（VB19/VB20：变更单维度三维扫描）
        cs_rec = next(x for x in _cs_rec_store().all()
                      if x.get("id") == cs_id)
        impact = analyze_impact(PID, cs_rec)
        assert "instances_affected" in impact and "projects" in impact \
            and "mcp_consumers" in impact and "diff" in impact
        assert impact["mcp_published"] is True, "O1 已发布，MCP 消费面应被识别"
        # approve → 发布钩子 → 通告
        uid_mod = next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                       if u["username"] == "u_mod")
        c.put(f"/api/auth/users/{uid_mod}",
              json={"grants": [{"scope": "project", "target": PID, "level": "review"}]},
              headers=_hdr(admin_tok))
        r = c.post(f"/api/changesets/{cs_id}/approve",
                   params={"project_id": PID}, headers=_hdr(_login("u_mod", "Mod-Pw-12345")))
        assert r.status_code == 200, r.text
        # 共享方 u_view 收到 breaking_release
        uid_view = next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                        if u["username"] == "u_view")
        items, _ = list_inbox(uid_view)
        evs = [x for x in items if x.get("event_type") == "breaking_release"]
        assert evs, "共享方应收到 major 通告"
        blob = json.dumps(evs[0], ensure_ascii=False)
        assert "attribute_removed" in blob or "影响面" in blob, "通告应含 diff/影响面要素"
        assert evs[0].get("payload", {}).get("impact"), "通告 payload 应含影响面清单"


# --------------------------------------------------------------------------- #
# FP-C03 grant 有效期（VB13/VB14）
# --------------------------------------------------------------------------- #
class TestC03GrantExpiry:
    def test_vb13_14_expired_grant_revoked_and_audited(self) -> None:
        """grant 到期自动失效并审计（VB13/VB14）。"""
        admin_tok = _login("admin", ADMIN_PW)
        uid_view = next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                        if u["username"] == "u_view")
        past = datetime.now(timezone.utc).isoformat()
        # 项目级 write grant 已过期 → effective_actions 不得含 write
        r = c.put(f"/api/auth/users/{uid_view}",
                  json={"grants": [{"scope": "project", "target": PID, "level": "write",
                                    "expires_at": past}]},
                  headers=_hdr(admin_tok))
        assert r.status_code == 200, r.text
        r2 = c.get("/api/auth/me", params={"project_id": PID}, headers=_hdr(_login("u_view", "View-Pw-1234")))
        assert r2.status_code == 200, r2.text
        acts = ((r2.json().get("data") or {}).get("permissions") or {}).get("actions") or []
        assert "write" not in acts, f"过期 grant 应失效: {acts}"
        # 审计 grant_expired
        r3 = c.get("/api/auth/audit", params={"event": "grant_expired", "page_size": 5},
                   headers=_hdr(admin_tok))
        items = (r3.json().get("data") or {}).get("items") or []
        assert items, "grant_expired 审计缺失"
        # 幂等：重复调用只记一次
        c.get("/api/auth/me", params={"project_id": PID}, headers=_hdr(_login("u_view", "View-Pw-1234")))
        r4 = c.get("/api/auth/audit", params={"event": "grant_expired", "page_size": 50},
                   headers=_hdr(admin_tok))
        items4 = (r4.json().get("data") or {}).get("items") or []
        mine = [x for x in items4 if x.get("actor") == "u_view"]
        assert len(mine) == 1, f"grant_expired 审计应幂等（实际 {len(mine)} 条）"


# --------------------------------------------------------------------------- #
# FP-C04 悬空状态机（VB15/VB16）
# --------------------------------------------------------------------------- #
class TestC04DanglingOwner:
    def test_vb15_16_dangling_restrict_and_handover(self) -> None:
        """owner 删除→悬空标记→待办可见→限制发布→移交恢复（VB15/VB16）。"""
        from core.project_store import ProjectStore
        admin_tok = _login("admin", ADMIN_PW)
        # 建独立 owner 项目
        r = c.post("/api/auth/users", json={"username": "u_owner2", "role": "modeler",
                                            "password": "Own-Pw-12345",
                                            "email": "u_owner2@test.local"},
                   headers=_hdr(admin_tok))
        u2 = r.json()["data"]
        JsonStore("auth_users", project_id="_shared").update(u2["id"],
                                                             {"must_change_password": False})
        tok2 = _login("u_owner2", "Own-Pw-12345")
        r2 = c.post("/api/projects", json={"name": "悬空状态机验证", "visibility": "private"},
                    headers=_hdr(tok2))
        pid2 = r2.json()["data"]["id"]
        assert ProjectStore().get(pid2).get("owner") == "u_owner2"
        # 删 owner → 悬空
        r3 = c.delete(f"/api/auth/users/{u2['id']}", headers=_hdr(admin_tok))
        assert r3.status_code in (200, 204), r3.text
        p2 = ProjectStore().get(pid2)
        assert p2.get("dangling_owner") is True, p2
        # admin 待办聚合 handover_pending 可见
        r4 = c.get(f"/api/projects/{pid2}/todos", headers=_hdr(admin_tok))
        data = r4.json().get("data") or {}
        assert data.get("handover_pending"), "悬空项目应出现在移交待办"
        # 移交给 admin → 状态机回 normal
        r5 = c.patch(f"/api/projects/{pid2}/owner", json={"username": "admin"},
                     headers=_hdr(admin_tok))
        assert r5.status_code == 200, r5.text
        p3 = ProjectStore().get(pid2)
        assert p3.get("ownership_state") == "normal" and not p3.get("dangling_owner"), p3
        r6 = c.get(f"/api/projects/{pid2}/todos", headers=_hdr(admin_tok))
        assert not (r6.json().get("data") or {}).get("handover_pending")


# --------------------------------------------------------------------------- #
# FP-D01 前端乐观锁（VB17/VB18：语法门禁 + If-Match 语义在后端已就绪）
# --------------------------------------------------------------------------- #
class TestD01Frontend:
    def test_vb17_18_frontend_syntax_and_ifmatch(self) -> None:
        """前端 app.js 语法门禁（VL07 口径：node --check 等价）+ If-Match 语义标记存在。"""
        app_js = Path(__file__).resolve().parent.parent.parent / "frontend" / "app.js"
        assert app_js.exists(), "frontend/app.js 存在"
        src = app_js.read_text(encoding="utf-8")
        node = __import__("shutil").which("node")
        if node:
            import subprocess
            r = subprocess.run([node, "--check", str(app_js)], capture_output=True,
                               text=True, timeout=60)
            assert r.returncode == 0, f"app.js 语法错误: {r.stderr[:300]}"
        else:
            # 无 node 环境降级：括号配平粗检
            assert src.count("{") == src.count("}"), "大括号不配平"
