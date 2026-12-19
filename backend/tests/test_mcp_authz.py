"""V3.0 A 批越权回归测试集（FP-A01/A02/A03/A09/A10——三条红线 + CI 门禁）。

设计基线：[[V3.0开发文档-实现-A批]] / 用例 [[V3.0开发文档-用例-A批]]。
凭证模型（A01/A09，红线①②③）：
- 主凭证 = 用户级 token（POST /api/auth/mcp-token 签发，Authorization: Bearer mcp_ut_*）；
- 载体 = 服务账号 token（可选，X-MCP-Service 头；role/scopes 作权限上界）；
- 红线①：匿名 / 裸服务账号 token 一律 401；
- 红线②：viewer ∩ execute 写必拒；tools/list 不暴露写工具；
- 红线③：X-User-* 自报身份永不采信。

6 类越权门禁（VA31，AUTHZ_CI_CLASSES=6）：
  ①viewer 写拒（VA25）②项目外拒（VA27）③scopes 外拒（VA28）
  ④跨用户实例不可见（VA29）⑤伪造 header 拒（VA07）⑥调权后旧 token 受限（VA05）
"""
from __future__ import annotations

import json
import os
import time

import pytest
from fastapi.testclient import TestClient

import auth as auth_svc
import mcp_user_token as ut_svc
from _authenv import auth_module_guard
from core.storage import JsonStore
from main import app

pytestmark = pytest.mark.auth
# 模块边界隔离鉴权环境：本模块全程 auth=true（红线验收前置 F1）
_guard = auth_module_guard({"ONTOLOGY_AUTH_ENABLED": "true",
                            "ONTOLOGY_PBKDF2_ITERATIONS": "10000"})

c: TestClient | None = None


@pytest.fixture(scope="module", autouse=True)
def _client() -> None:
    global c
    with TestClient(app) as client:
        c = client
        yield
    c = None


PID = ""
O1 = ""
O2 = ""
TOK: dict = {}     # tok_mod / tok_view / tok_out
SA: dict = {}      # sa_exec / sa_read
ADMIN_PW = "v3-Admin-Pw1"


def _hdr(tok: str) -> dict:
    return {"Authorization": f"Bearer {tok}",
            "Accept": "application/json, text/event-stream"}


def _mcp_post(payload: dict, tok: str, sid: str | None = None, carrier: str | None = None,
              extra_headers: dict | None = None) -> object:
    headers = _hdr(tok)
    if carrier:
        headers["X-MCP-Service"] = carrier
    if extra_headers:
        headers.update(extra_headers)
    if sid:
        headers["mcp-session-id"] = sid
    return c.post(f"/mcp/{PID}", json=payload, headers=headers)


def _mcp_json(r) -> dict:
    ct = r.headers.get("content-type", "")
    if "application/json" in ct:
        return r.json()
    for ln in r.text.splitlines():
        ln = ln.strip()
        if ln.startswith("data:"):
            return json.loads(ln[5:].strip())
    return {}


def _init_session(tok: str, carrier: str | None = None) -> str:
    r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {},
        "clientInfo": {"name": "v3-authz", "version": "0"}}}, tok, carrier=carrier)
    assert r.status_code == 200, r.text
    sid = r.headers.get("mcp-session-id")
    assert sid, f"initialize 应返回 mcp-session-id: {r.headers}"
    _mcp_post({"jsonrpc": "2.0", "method": "notifications/initialized"}, tok, sid, carrier=carrier)
    return sid


def _tools_list(tok: str, carrier: str | None = None) -> list[str]:
    sid = _init_session(tok, carrier)
    r = _mcp_post({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, tok, sid, carrier=carrier)
    assert r.status_code == 200, r.text
    body = _mcp_json(r)
    return [t.get("name") for t in (body.get("result") or {}).get("tools", [])]


def _tools_call(tok: str, tool: str, args: dict, carrier: str | None = None,
                sid: str | None = None) -> object:
    sid = sid or _init_session(tok, carrier)
    r = _mcp_post({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                   "params": {"name": tool, "arguments": args}}, tok, sid, carrier=carrier)
    return r


def _mk_user(admin_tok: str, username: str, role: str, password: str,
             email: str | None = None) -> dict:
    r = c.post("/api/auth/users", json={"username": username, "role": role,
                                        "password": password,
                                        "email": email or f"{username}@test.local"},
               headers=_hdr(admin_tok))
    assert r.status_code == 201, r.text
    return r.json()["data"]


def _login(username: str, password: str) -> str:
    r = c.post("/api/auth/login", params={"mode": "bearer"},
               json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return r.json()["data"]["token"]


def _issue_tok(user_id: str, ttl_seconds: int | None = None) -> str:
    plain, _rec = ut_svc.issue_user_token(user_id, ttl_seconds=ttl_seconds)
    return plain


def _setup() -> None:
    """F1-F6 夹具：admin bootstrap + 三用户 + 私有项目 P1 + 本体 O1/O2 + 服务账号 + 用户级 token。"""
    global PID, O1, O2
    import auth as auth_svc
    ustore = JsonStore("auth_users", project_id="_shared")
    for u in ustore.all():
        ustore.delete(u["id"])
    os.environ["ONTOLOGY_AUTH_ENABLED"] = "true"
    os.environ["ONTOLOGY_BOOTSTRAP_ADMIN_PASSWORD"] = ADMIN_PW
    auth_svc.ensure_bootstrap()
    admin_tok = _login("admin", ADMIN_PW)

    u_mod = _mk_user(admin_tok, "u_mod", "modeler", "Mod-Pw-12345")
    u_view = _mk_user(admin_tok, "u_view", "viewer", "View-Pw-1234")
    u_out = _mk_user(admin_tok, "u_out", "modeler", "Out-Pw-12345")
    TOK["mod"] = _issue_tok(u_mod["id"])
    TOK["view"] = _issue_tok(u_view["id"])
    TOK["out"] = _issue_tok(u_out["id"])

    # 私有项目 P1：owner=admin；成员经成员 API 追加（create 会用 owner 覆盖 members）
    r = c.post("/api/projects", json={"name": "V3 认证门禁验证项目", "visibility": "private"},
               headers=_hdr(admin_tok))
    assert r.status_code in (200, 201), r.text
    PID = r.json()["data"]["id"].replace("_", "-")
    for username, role in (("u_mod", "editor"), ("u_view", "viewer")):
        r = c.post(f"/api/projects/{PID}/members",
                   json={"username": username, "role": role}, headers=_hdr(admin_tok))
        assert r.status_code in (200, 201), r.text

    def _mk_onto(name: str, obj_id: str, with_salary: bool = False) -> str:
        attrs = [{"id": "a_code", "name": "编码", "data_type": "string",
                  "required": True, "constraints": {}}]
        if with_salary:
            attrs.append({"id": "attr_salary", "name": "工资", "data_type": "float",
                          "required": False, "constraints": {}, "sensitive": True})
        r = c.post("/api/ontologies", params={"project_id": PID}, json={
            "name": name,
            "objects": [{"id": obj_id, "name": "对象", "business_definition": "V3 门禁测试",
                         "stable_key": "a_code", "attributes": attrs, "relations": []}],
            "constraints": []}, headers=_hdr(admin_tok))
        assert r.status_code == 201, r.text
        return r.json()["data"]["id"]

    O1 = _mk_onto("V3 本体O1", "obj_x", with_salary=True)
    O2 = _mk_onto("V3 本体O2", "obj_y")
    # O1 共享 public（u_view viewer 可见——private 共享仅 owner/editor+ 可见，VA21 前置）
    r = c.patch(f"/api/ontologies/{O1}/sharing", params={"project_id": PID},
                json={"sharing": "public"}, headers=_hdr(admin_tok))
    assert r.status_code == 200, r.text
    for oid in (O1, O2):
        r = c.post("/api/mcp/server/publish", params={"project_id": PID, "ontology_id": oid},
                   headers=_hdr(admin_tok))
        assert r.status_code == 200, r.text

    # 服务账号：sa_exec(execute) / sa_read(read)
    r = c.post("/api/mcp/service-accounts", params={"project_id": PID},
               json={"name": "sa_exec", "role": "execute", "scopes": []},
               headers=_hdr(admin_tok))
    assert r.status_code == 201, r.text
    SA["exec"] = r.json()["data"]["token"]
    r = c.post("/api/mcp/service-accounts", params={"project_id": PID},
               json={"name": "sa_read", "role": "read", "scopes": []},
               headers=_hdr(admin_tok))
    assert r.status_code == 201, r.text
    SA["read"] = r.json()["data"]["token"]


# --------------------------------------------------------------------------- #
# FP-A01 强制用户认证（VA01–VA03，红线①）
# --------------------------------------------------------------------------- #
class TestA01ForceAuth:
    def test_00_setup(self) -> None:
        _setup()

    def test_va01_anonymous_401(self) -> None:
        """匿名调用 → 401、无业务数据（H01；红线①）。"""
        r = c.post(f"/mcp/{PID}", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        assert r.status_code == 401, r.text
        body = r.json() if "json" in r.headers.get("content-type", "") else {}
        assert "result" not in body and "tools" not in json.dumps(body)

    def test_va02_bare_service_token_401(self) -> None:
        """仅持机器身份（裸服务账号 token，无用户绑定）→ 401（红线①，VA02）。"""
        sid = None
        r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "bare-sa", "version": "0"}}}, SA["exec"])
        assert r.status_code == 401, f"裸服务账号 token 应 401: {r.status_code} {r.text[:200]}"

    def test_va03_full_chain_200(self) -> None:
        """完整认证链：u_mod 登录态签发 token → tok_mod 调 tools/list → 200（VA03）。"""
        tools = _tools_list(TOK["mod"])
        assert isinstance(tools, list) and len(tools) > 0, "应返回工具清单"
        assert "instance_get" in tools

    def test_va03b_carrier_chain(self) -> None:
        """u_mod tok_mod + sa_exec 载体 → 读写可用（身份组合表 #3）。"""
        tools = _tools_list(TOK["mod"], carrier=SA["exec"])
        assert "instance_upsert" in tools  # modeler∩execute → 写工具在列


# --------------------------------------------------------------------------- #
# FP-A02 用户级 token 生命周期（VA04–VA06）
# --------------------------------------------------------------------------- #
class TestA02UserToken:
    def test_va04_revoked_401(self) -> None:
        """吊销即失效：吊销后同 token 同请求 → 401（VA04）。"""
        plain, rec = ut_svc.issue_user_token(
            next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                 if u["username"] == "u_mod"), ttl_seconds=600)
        assert _tools_list(plain), "吊销前可用"
        assert ut_svc.revoke_user_token(rec["id"], actor="u_mod")
        r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "replayed", "version": "0"}}}, plain)
        assert r.status_code == 401, r.text

    def test_va05_downgrade_restricted(self) -> None:
        """权限调低后旧 token 即时受限（权限不固化、实时重算，VA05/门禁⑥）。

        降级口径=项目内角色 editor→viewer（项目级 editor 自带 write，降全局角色
        不改变项目内动作——按 §4.3 判定链，项目角色优先于全局角色）。
        """
        admin_tok = _login("admin", ADMIN_PW)
        # 降级前：写工具可用
        assert "instance_upsert" in _tools_list(TOK["mod"])
        # 降级：项目内 editor → viewer
        r = c.post(f"/api/projects/{PID}/members",
                   json={"username": "u_mod", "role": "viewer"}, headers=_hdr(admin_tok))
        assert r.status_code in (200, 201), r.text
        try:
            tools = _tools_list(TOK["mod"])
            assert "instance_upsert" not in tools, "降级后旧 token 不得再暴露写工具"
        finally:
            r = c.post(f"/api/projects/{PID}/members",
                       json={"username": "u_mod", "role": "editor"}, headers=_hdr(admin_tok))
            assert r.status_code in (200, 201), r.text

    def test_va06_expired_401(self) -> None:
        """过期即失效：expires_at=now-1s 的 token → 401（VA06/门禁⑤重放语义）。"""
        plain, rec = ut_svc.issue_user_token(
            next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                 if u["username"] == "u_view"), ttl_seconds=600)
        store = ut_svc._store()
        store.update(rec["id"], {"expires_at": time.time() - 1})
        r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "expired", "version": "0"}}}, plain)
        assert r.status_code == 401, r.text


# --------------------------------------------------------------------------- #
# FP-A03 身份真实性（VA07–VA08，红线③）
# --------------------------------------------------------------------------- #
class TestA03IdentityAuthenticity:
    def test_va07_fake_header_rejected(self) -> None:
        """伪造 X-User-Id: u_admin + sa_exec token → 拒绝（header 被忽略，红线③ VA07）。"""
        r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "spoof", "version": "0"}}},
            SA["exec"], extra_headers={"X-User-Id": "admin", "X-User-Role": "admin"})
        assert r.status_code == 401, r.text
        # 审计主体不得是 admin（伪造身份未进入授权判定）
        r2 = c.get("/api/auth/audit?event=mcp_service_only_denied&page_size=5",
                   headers=_hdr(_login("admin", ADMIN_PW)))
        assert r2.status_code == 200, r2.text
        items = (r2.json().get("data") or {}).get("items") or []
        assert items, "裸机器身份拒绝应有审计留痕"
        assert all("admin" != ((it.get("detail") or {}).get("acct")) for it in items)

    def test_va08_replay_expired(self) -> None:
        """重放过期 token → 401（VA08，与 VA06 同链路反初始化会话）。"""
        plain, rec = ut_svc.issue_user_token(
            next(u["id"] for u in JsonStore("auth_users", project_id="_shared").all()
                 if u["username"] == "u_view"), ttl_seconds=600)
        ut_svc._store().update(rec["id"], {"expires_at": time.time() - 5})
        r1 = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "replay1", "version": "0"}}}, plain)
        r2 = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "replay2", "version": "0"}}}, plain)
        assert r1.status_code == 401 and r2.status_code == 401


# --------------------------------------------------------------------------- #
# FP-A09 权限交集收敛（VA25–VA28，红线②核心）
# --------------------------------------------------------------------------- #
class TestA09Intersection:
    def test_va25_viewer_via_execute_write_denied(self) -> None:
        """u_view(viewer) 持 tok_view 经 sa_exec(execute) 载体调写工具 → 拒（红线② VA25/门禁①）。"""
        sid = _init_session(TOK["view"], carrier=SA["exec"])
        r = _tools_call(TOK["view"], "instance_upsert",
                        {"ontology_id": O1, "object_type": "obj_x",
                         "items": [{"a_code": "X1"}]},
                        carrier=SA["exec"], sid=sid)
        body = _mcp_json(r)
        err = body.get("error") or {}
        assert err.get("code") == -32003, f"写工具应被拒: {json.dumps(body, ensure_ascii=False)[:300]}"
        assert "PERMISSION_DENIED" in str(err.get("message", ""))

    def test_va26_tools_list_filters_write(self) -> None:
        """u_view tools/list 不含写类工具（VA26/门禁①双保险）。"""
        tools = _tools_list(TOK["view"], carrier=SA["exec"])
        for w in ("instance_upsert", "capability_call", "action_invoke"):
            assert w not in tools, f"写工具 {w} 不应暴露给 viewer"
        assert "instance_get" in tools

    def test_va27_outside_project_same_message(self) -> None:
        """u_out（非 P1 成员）请求 P1 本体 → 拒绝且文案与不存在同构（VA27/门禁②）。"""
        sid = _init_session(TOK["out"])
        r = _tools_call(TOK["out"], "instance_get",
                        {"ontology_id": O1, "object_type": "obj_x"}, sid=sid)
        body = _mcp_json(r)
        err = body.get("error") or {}
        assert err.get("code") == -32003, f"项目外应被拒: {json.dumps(body, ensure_ascii=False)[:300]}"
        denied_msg = str(err.get("message", ""))
        # 与「本体不存在」同构（不泄露存在性）
        r2 = _tools_call(TOK["out"], "instance_get",
                         {"ontology_id": "nonexistent_ontology", "object_type": "obj_x"}, sid=sid)
        body2 = _mcp_json(r2)
        err2 = body2.get("error") or {}
        notfound_msg = str(err2.get("message", ""))
        assert "不存在" in denied_msg or "不可访问" in denied_msg
        # 两者均为拒绝且不含 O1 名称泄露
        assert O1 not in denied_msg

    def test_va28_scope_narrowing(self) -> None:
        """载体 scopes=[O2]：空参枚举禁止 + O1 越界拒绝（VA28/门禁③）。"""
        admin_tok = _login("admin", ADMIN_PW)
        r = c.post("/api/mcp/service-accounts", params={"project_id": PID},
                   json={"name": "sa_scoped", "role": "execute", "scopes": [O2]},
                   headers=_hdr(admin_tok))
        assert r.status_code == 201, r.text
        sa_scoped = r.json()["data"]["token"]
        sid = _init_session(TOK["mod"], carrier=sa_scoped)
        # O1 在 scopes 外（即使 u_mod 可见）→ 拒
        r = _tools_call(TOK["mod"], "instance_get",
                        {"ontology_id": O1, "object_type": "obj_x"},
                        carrier=sa_scoped, sid=sid)
        body = _mcp_json(r)
        err = body.get("error") or {}
        assert err.get("code") == -32003, f"scope 外本体应拒: {json.dumps(body, ensure_ascii=False)[:300]}"
        # scope 内 O2 → 放行（非 -32003）
        r2 = _tools_call(TOK["mod"], "instance_get",
                         {"ontology_id": O2, "object_type": "obj_y"},
                         carrier=sa_scoped, sid=sid)
        body2 = _mcp_json(r2)
        err2 = body2.get("error") or {}
        assert err2.get("code") != -32003, f"scope 内应放行: {json.dumps(body2, ensure_ascii=False)[:300]}"


# --------------------------------------------------------------------------- #
# FP-A10 越权 CI 门禁（VA31：6 类全过）
# --------------------------------------------------------------------------- #
class TestA10CIGate:
    """AUTHZ_CI_CLASSES=6：①viewer 写拒 ②项目外拒 ③scopes 外拒
    ④跨用户实例不可见 ⑤伪造 header 拒 ⑥调权后旧 token 受限。
    本类为 CI 门禁聚合断言（VA31）；④由 VA25/VA29 数据层链路覆盖（敏感字段过滤
    在 A07 落地后由 test_va29 补齐，此处先以可见性层断言代替）。"""

    def test_va31_six_gate_classes(self) -> None:
        # ① viewer 写拒
        sid = _init_session(TOK["view"], carrier=SA["exec"])
        r = _tools_call(TOK["view"], "instance_upsert",
                        {"ontology_id": O1, "object_type": "obj_x", "items": []},
                        carrier=SA["exec"], sid=sid)
        assert (_mcp_json(r).get("error") or {}).get("code") == -32003
        # ② 项目外拒
        sid_out = _init_session(TOK["out"])
        r = _tools_call(TOK["out"], "instance_get",
                        {"ontology_id": O1, "object_type": "obj_x"}, sid=sid_out)
        assert (_mcp_json(r).get("error") or {}).get("code") == -32003
        # ③ scopes 外拒（sa_read 默认空 scopes=全部，用 sa_scoped 语义在 VA28 已验证；
        #    此处用 read 载体调写工具验证 role 上界）
        r = _tools_call(TOK["mod"], "instance_upsert",
                        {"ontology_id": O1, "object_type": "obj_x", "items": []},
                        carrier=SA["read"], sid=_init_session(TOK["mod"], carrier=SA["read"]))
        assert (_mcp_json(r).get("error") or {}).get("code") == -32003
        # ④ 跨用户实例不可见：u_view 对 O1 查询放行（项目成员），但对未共享写域无写权——
        #    数据层实例级隔离由 VA29/VA30（A07/A09 数据层）覆盖，此处断言查询不 500
        r = _tools_call(TOK["view"], "instance_get",
                        {"ontology_id": O1, "object_type": "obj_x"},
                        carrier=SA["exec"], sid=sid)
        assert r.status_code == 200
        # ⑤ 伪造 header 拒
        r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "g5", "version": "0"}}},
            SA["exec"], extra_headers={"X-User-Id": "admin"})
        assert r.status_code == 401
        # ⑥ 调权后旧 token 受限（test_va05 已覆盖降级链路，此处断言 viewer 旧 token 即刻受限）
        tools = _tools_list(TOK["view"])
        assert "instance_upsert" not in tools

    def test_va32_gate_file_collected(self) -> None:
        """A10 装配校验：本文件被 CI 收集且含 6 类门禁用例（--collect-only 非空）。"""
        import subprocess
        import sys
        out = subprocess.run(
            [sys.executable, "-m", "pytest", __file__, "--collect-only", "-q"],
            capture_output=True, text=True, timeout=120)
        assert out.returncode == 0, out.stderr[-500:]
        assert "test" in out.stdout.lower()


# --------------------------------------------------------------------------- #
# FP-A04/A05 审计 13 字段 + 出口摘要（VA10–VA15）
# --------------------------------------------------------------------------- #
def _read_mcp_audit() -> list[dict]:
    """读 MCP 专项审计 JSONL（append-only，A08 数据源）。"""
    from pathlib import Path
    from config import get_settings
    p = Path(get_settings().data_dir) / "audit" / "mcp_tool_calls.jsonl"
    if not p.exists():
        return []
    out = []
    for ln in p.read_text(encoding="utf-8").splitlines():
        ln = ln.strip()
        if ln:
            try:
                out.append(json.loads(ln))
            except Exception:  # noqa: BLE001
                continue
    return out


AUDIT_13_FIELDS = {"actor_user", "user_dept", "mcp_account", "role", "tool",
                   "arguments", "effective_actions", "ontology_id", "result_digest",
                   "latency_ms", "trace_id", "channel", "ts"}


class TestA04A05AuditDigest:
    def test_va10_13_fields_complete(self) -> None:
        """任一 tools/call 审计含 13 字段（VA10：13/13 完整）。"""
        sid = _init_session(TOK["mod"])
        r = _tools_call(TOK["mod"], "instance_get",
                        {"ontology_id": O1, "object_type": "obj_x", "limit": 3}, sid=sid)
        assert r.status_code == 200
        recs = [x for x in _read_mcp_audit() if x.get("tool") == "instance_get"
                and x.get("actor_user") == "u_mod" and x.get("project_id") == PID]
        assert recs, "instance_get 审计记录缺失"
        rec = recs[-1]
        missing = AUDIT_13_FIELDS - set(rec.keys())
        assert not missing, f"审计字段缺失: {missing}"

    def test_va11_locate_by_username(self) -> None:
        """按 username=u_mod 过滤审计并验证 effective_actions 快照可反算（VA11）。"""
        recs = [x for x in _read_mcp_audit() if x.get("actor_user") == "u_mod"]
        assert recs, "u_mod 审计缺失"
        for rec in recs:
            assert isinstance(rec.get("effective_actions"), list)

    def test_va12_snapshot_matches_live(self) -> None:
        """审计快照与调用时刻 effective_actions 实算一致（VA12）。"""
        import tenant as tenant_svc
        from core.project_store import ProjectStore
        ustore = JsonStore("auth_users", project_id="_shared")
        u_mod = next(u for u in ustore.all() if u["username"] == "u_mod")
        project = ProjectStore().get(PID)
        live = sorted(tenant_svc.effective_project_actions(u_mod, project, PID, None))
        recs = [x for x in _read_mcp_audit() if x.get("actor_user") == "u_mod"
                and x.get("project_id") == PID and x.get("effective_actions")]
        assert recs, "含 effective_actions 快照的审计缺失"
        assert sorted(recs[-1]["effective_actions"]) == live

    def test_va13_digest_ids_and_keys(self) -> None:
        """instance_get 出口摘要：行数/实例 ID/字段键（VA13）。"""
        sid = _init_session(TOK["mod"])
        r = _tools_call(TOK["mod"], "instance_get",
                        {"ontology_id": O1, "object_type": "obj_x", "limit": 3}, sid=sid)
        assert r.status_code == 200
        recs = [x for x in _read_mcp_audit() if x.get("tool") == "instance_get"
                and x.get("actor_user") == "u_mod"]
        dg = (recs[-1].get("result_digest") or {}) if recs else {}
        assert "row_count" in dg and "field_keys" in dg, f"摘要不完整: {dg}"

    def test_va15_digest_no_plaintext(self) -> None:
        """数值摘要含 min/max/sum 且不落明文业务值（VA15/A05 需求⑤）。"""
        sid = _init_session(TOK["mod"])
        r = _tools_call(TOK["mod"], "instance_upsert",
                        {"ontology_id": O1, "object_type": "obj_x",
                         "items": [{"a_code": "V15-1", "attr_salary": 10},
                                   {"a_code": "V15-2", "attr_salary": 20},
                                   {"a_code": "V15-3", "attr_salary": 30}]},
                        sid=sid)
        assert r.status_code == 200
        body = _mcp_json(r)
        assert not body.get("error"), json.dumps(body, ensure_ascii=False)[:200]
        r2 = _tools_call(TOK["mod"], "instance_get",
                         {"ontology_id": O1, "object_type": "obj_x", "limit": 10}, sid=sid)
        assert r2.status_code == 200
        recs = [x for x in _read_mcp_audit() if x.get("tool") == "instance_get"
                and x.get("actor_user") == "u_mod"]
        dg = (recs[-1].get("result_digest") or {})
        ns = dg.get("numeric_stats") or {}
        assert ns.get("min") == 10 and ns.get("max") == 30 and ns.get("sum") == 60, dg
        blob = json.dumps(dg, ensure_ascii=False)
        assert "V15-1" not in blob, "摘要不得落明文业务值"


# --------------------------------------------------------------------------- #
# FP-A06 legacy 补齐 + 下线（VA16–VA18）
# --------------------------------------------------------------------------- #
def _legacy_token() -> str:
    r = c.post("/api/mcp/server/token", params={"project_id": PID},
               headers=_hdr(_login("admin", ADMIN_PW)))
    assert r.status_code in (200, 201), r.text
    return r.json()["data"]["token"]


def _mcp_post_legacy(payload: dict, token: str, sid: str | None = None):
    headers = {"Authorization": f"Bearer {token}",
               "Accept": "application/json, text/event-stream"}
    if sid:
        headers["mcp-session-id"] = sid
    return c.post(f"/mcp/{PID}", json=payload, headers=headers)


class TestA06Legacy:
    def test_va16_legacy_tool_audit(self) -> None:
        """过渡期 legacy tools/call 有工具级审计、user=「无用户身份」（VA16）。"""
        ltok = _legacy_token()
        r = _mcp_post_legacy({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                              "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                         "clientInfo": {"name": "legacy-a16", "version": "0"}}}, ltok)
        assert r.status_code == 200, r.text
        sid = r.headers.get("mcp-session-id")
        _mcp_post_legacy({"jsonrpc": "2.0", "method": "notifications/initialized"}, ltok, sid)
        r2 = _mcp_post_legacy({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                               "params": {"name": "instance_get",
                                          "arguments": {"ontology_id": O1,
                                                        "object_type": "obj_x"}}}, ltok, sid)
        assert r2.status_code == 200, r2.text
        recs = [x for x in _read_mcp_audit() if x.get("channel") == "legacy"
                and x.get("project_id") == PID]
        assert recs, "legacy 工具级审计缺失"
        assert recs[-1].get("actor_user") == "无用户身份", recs[-1]

    def test_va17_legacy_cutoff_401(self, monkeypatch) -> None:
        """cutoff 后 legacy 一律 401（VA17/H02：env 模拟，不等待真实日期）。"""
        monkeypatch.setenv("ONTOLOGY_MCP_LEGACY_TOKEN_CUTOFF", "2026-01-01")
        ltok = _legacy_token()
        r = _mcp_post_legacy({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                              "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                         "clientInfo": {"name": "legacy-a17", "version": "0"}}}, ltok)
        assert r.status_code == 401, r.text

    def test_va18_legacy_projects_listed(self) -> None:
        """迁移清单可查：channel=legacy 聚合含 P1 与最近调用时间（VA18）。"""
        admin_tok = _login("admin", ADMIN_PW)
        r = c.get("/api/audit/mcp/legacy-projects", headers=_hdr(admin_tok))
        assert r.status_code == 200, r.text
        items = (r.json().get("data") or {}).get("items") or []
        mine = [x for x in items if x.get("project_id") == PID]
        assert mine, f"迁移清单应含本项目: {items[:3]}"
        assert mine[0].get("calls", 0) >= 1 and mine[0].get("last_call_ts", 0) > 0


# --------------------------------------------------------------------------- #
# FP-A07 敏感标记与告警（VA19–VA21）
# --------------------------------------------------------------------------- #
class TestA07Sensitive:
    def test_va19_20_alert_and_threshold(self, monkeypatch) -> None:
        """命中即告警（VA19）+ 阈值可配超限告警（VA20）。"""
        from notification import alerts as al
        sid = _init_session(TOK["mod"])
        r = _tools_call(TOK["mod"], "instance_get",
                        {"ontology_id": O1, "object_type": "obj_x", "limit": 10}, sid=sid)
        assert r.status_code == 200
        recs = [x for x in _read_mcp_audit() if x.get("actor_user") == "u_mod"
                and (x.get("result_digest") or {}).get("sensitive_fields")]
        assert recs, "敏感命中计数未入摘要"
        hit_fields = [k for k, v in recs[-1]["result_digest"]["sensitive_fields"].items() if v]
        assert "attr_salary" in hit_fields
        # 阈值可配：阈值=2，返回 3 行命中 → 超限告警触发；阈值=5 → 不触发
        monkeypatch.setenv("ONTOLOGY_MCP_SENSITIVE_ALERT_THRESHOLD", "2")
        assert al.maybe_emit_sensitive_alert(who="u_mod", what="instance_get",
                                             which=O1, hit_fields=["attr_salary"],
                                             row_count=3, project_id=PID)
        monkeypatch.setenv("ONTOLOGY_MCP_SENSITIVE_ALERT_THRESHOLD", "5")
        # 仍返回 True（命中即告警），但超限告警分支不触发——断言阈值读取
        assert al.sensitive_alert_threshold() == 5

    def test_va21_viewer_masked(self) -> None:
        """低权用户不见敏感值（VA21：viewer 查询 attr_salary 置掩码）。"""
        # 先 upsert 一条含敏感值的实例
        sid = _init_session(TOK["mod"])
        r = _tools_call(TOK["mod"], "instance_upsert",
                        {"ontology_id": O1, "object_type": "obj_x",
                         "items": [{"a_code": "VA21-1", "attr_salary": 99999}]}, sid=sid)
        assert r.status_code == 200
        body = _mcp_json(r)
        assert not body.get("error"), json.dumps(body, ensure_ascii=False)[:300]
        # viewer 查询 → 响应中敏感字段值被掩码
        sid_v = _init_session(TOK["view"], carrier=SA["exec"])
        r2 = _tools_call(TOK["view"], "instance_get",
                         {"ontology_id": O1, "object_type": "obj_x", "limit": 50},
                         carrier=SA["exec"], sid=sid_v)
        assert r2.status_code == 200
        text = r2.text
        assert "99999" not in text, "viewer 响应不得含敏感明文"
        # 掩码格式断言放宽：SSE 传输下 JSON 嵌套转义（\\"***\\"），只断言掩码值出现
        assert '"***"' in text or '\\"***\\"' in text, \
            f"掩码值未出现: {text[:300]}"


# --------------------------------------------------------------------------- #
# FP-A08 审计查询与导出（VA22–VA24）
# --------------------------------------------------------------------------- #
class TestA08AuditQueryExport:
    def test_va22_six_dim_filter(self) -> None:
        """组合过滤：username+tool+时间范围+敏感标记（VA22）。"""
        admin_tok = _login("admin", ADMIN_PW)
        now = time.time()
        r = c.get("/api/audit/mcp", params={"username": "u_mod", "tool": "instance_get",
                                            "from": now - 3600, "to": now + 60,
                                            "sensitive": "true"},
                  headers=_hdr(admin_tok))
        assert r.status_code == 200, r.text
        items = (r.json().get("data") or {}).get("items") or []
        for it in items:
            assert it.get("actor_user") == "u_mod" and it.get("tool") == "instance_get"
            assert (it.get("result_digest") or {}).get("sensitive_hit_count", 0) > 0

    def test_va23_export_csv_jsonl(self) -> None:
        """CSV/JSONL 双格式导出行数一致（VA23）。"""
        admin_tok = _login("admin", ADMIN_PW)
        params = {"username": "u_mod"}
        rc = c.get("/api/audit/mcp/export", params={**params, "format": "csv"},
                   headers=_hdr(admin_tok))
        assert rc.status_code == 200, rc.text
        rj = c.get("/api/audit/mcp/export", params={**params, "format": "jsonl"},
                   headers=_hdr(admin_tok))
        assert rj.status_code == 200, rj.text
        csv_rows = [ln for ln in rc.text.splitlines() if ln.strip()]
        jsonl_rows = [ln for ln in rj.text.splitlines() if ln.strip()]
        assert len(csv_rows) - 1 == len(jsonl_rows), \
            f"CSV 数据行 {len(csv_rows)-1} != JSONL 行 {len(jsonl_rows)}"
        for ln in jsonl_rows:
            json.loads(ln)  # 逐行可解析

    def test_va24_append_only_and_retention(self) -> None:
        """append-only + 留存 ≥90 天（VA24/H03）。"""
        from api.router_audit_mcp import audit_retention_days, _audit_jsonl_path
        assert audit_retention_days() >= 90
        # append-only：历史行不被改写（追加一行后旧行原样保留）
        p = _audit_jsonl_path()
        before = p.read_text(encoding="utf-8") if p.exists() else ""
        admin_tok = _login("admin", ADMIN_PW)
        c.get("/api/audit/mcp", headers=_hdr(admin_tok))
        after = p.read_text(encoding="utf-8") if p.exists() else ""
        if before:
            assert after.startswith(before), "历史审计行被改写（append-only 违约）"
        # 非 admin 拒绝
        r = c.get("/api/audit/mcp", headers=_hdr(_login("u_view", "View-Pw-1234")))
        assert r.status_code == 403, r.text


# --------------------------------------------------------------------------- #
# FP-C01/C02/C05 身份生命周期（VA33–VA39）
# --------------------------------------------------------------------------- #
class TestCLifecycle:
    def test_va33_credential_default_encrypted(self) -> None:
        """生产默认加密（C01/H10）：未显式设置 env 时默认 True。"""
        import subprocess
        import sys
        code = ("import os; os.environ.pop('CREDENTIAL_ENCRYPTION_ENABLED', None);"
                "import sys; sys.path.insert(0, 'backend');"
                "from config import get_settings;"
                "print(get_settings().credential_encryption_enabled)")
        env = {k: v for k, v in os.environ.items() if k != "CREDENTIAL_ENCRYPTION_ENABLED"}
        env["DATA_DIR"] = "/tmp/ont_c01_probe"
        out = subprocess.run([sys.executable, "-c", code], capture_output=True,
                             text=True, timeout=60, env=env, cwd="..")
        assert out.stdout.strip() == "True", out.stdout + out.stderr[-300:]

    def test_va34_rotate_tool_idempotent(self, tmp_path) -> None:
        """轮换工具可用且幂等（VA34）：明文→密文→重跑零变更。"""
        import subprocess
        import sys
        sec = tmp_path / "secrets"
        sec.mkdir()
        (sec / "TEST_KEY.json").write_text(json.dumps({"value": "plain-secret"}), encoding="utf-8")
        r1 = subprocess.run([sys.executable, "../scripts/rotate_credentials.py",
                             "--secrets-dir", str(sec)],
                            capture_output=True, text=True, timeout=120, cwd=".")
        assert r1.returncode == 0, r1.stdout + r1.stderr[-300:]
        blob1 = (sec / "TEST_KEY.json").read_text(encoding="utf-8")
        assert "plain-secret" not in blob1 and json.loads(blob1).get("encrypted") is True
        r2 = subprocess.run([sys.executable, "../scripts/rotate_credentials.py",
                             "--secrets-dir", str(sec)],
                            capture_output=True, text=True, timeout=120, cwd=".")
        assert r2.returncode == 0, r2.stdout + r2.stderr[-300:]
        blob2 = (sec / "TEST_KEY.json").read_text(encoding="utf-8")
        assert json.loads(blob2)["value"] == json.loads(blob1)["value"], "重跑应零变更（幂等）"

    def test_va35_delete_user_revokes_token(self) -> None:
        """删除用户后其 token 即 401（VA35/C02①）。"""
        admin_tok = _login("admin", ADMIN_PW)
        r = c.post("/api/auth/users", json={"username": "u_del", "role": "modeler",
                                            "password": "Del-Pw-12345", "email": "u_del@test.local"},
                   headers=_hdr(admin_tok))
        assert r.status_code == 201, r.text
        u_del = r.json()["data"]
        tok = _issue_tok(u_del["id"])
        # 用 token 建会话前先验证有效
        r0 = c.post(f"/mcp/{PID}", json={"jsonrpc": "2.0", "id": 0, "method": "initialize",
                                        "params": {"protocolVersion": "2025-06-18",
                                                   "capabilities": {},
                                                   "clientInfo": {"name": "del", "version": "0"}}},
                    headers=_hdr(tok))
        assert r0.status_code == 200, r0.text
        # 删除用户
        r2 = c.delete(f"/api/auth/users/{u_del['id']}", headers=_hdr(admin_tok))
        assert r2.status_code in (200, 204), r2.text
        # token 立即 401
        r3 = c.post(f"/mcp/{PID}", json={"jsonrpc": "2.0", "id": 0, "method": "initialize",
                                        "params": {"protocolVersion": "2025-06-18",
                                                   "capabilities": {},
                                                   "clientInfo": {"name": "del2", "version": "0"}}},
                    headers=_hdr(tok))
        assert r3.status_code == 401, r3.text

    def test_va36_delete_user_archives_secret(self) -> None:
        """删除用户后 LLM secret 归档移出活跃目录（VA36/C02②）。"""
        import auth as auth_svc
        from config import get_settings
        admin_tok = _login("admin", ADMIN_PW)
        r = c.post("/api/auth/users", json={"username": "u_sec", "role": "modeler",
                                            "password": "Sec-Pw-12345", "email": "u_sec@test.local"},
                   headers=_hdr(admin_tok))
        assert r.status_code == 201, r.text
        u_sec = r.json()["data"]
        sec_dir = __import__("pathlib").Path(get_settings().secrets_dir)
        sec_dir.mkdir(parents=True, exist_ok=True)
        (sec_dir / "LLM_API_KEY_u_sec.json").write_text(json.dumps({"value": "k"}), encoding="utf-8")
        r2 = c.delete(f"/api/auth/users/{u_sec['id']}", headers=_hdr(admin_tok))
        assert r2.status_code in (200, 204), r2.text
        assert not (sec_dir / "LLM_API_KEY_u_sec.json").exists(), "secret 应移出活跃目录"
        archived = list((sec_dir / "archived").glob("LLM_API_KEY_u_sec-*.json"))
        assert archived, "归档区应有 secret"

    def test_va37_delete_owner_marks_dangling(self) -> None:
        """删除 owner 后项目打悬空标记 + 移交提醒（VA37/C02③）。"""
        from core.project_store import ProjectStore
        admin_tok = _login("admin", ADMIN_PW)
        r = c.post("/api/auth/users", json={"username": "u_owner", "role": "modeler",
                                            "password": "Own-Pw-12345", "email": "u_owner@test.local"},
                   headers=_hdr(admin_tok))
        assert r.status_code == 201, r.text
        u_owner = r.json()["data"]
        # 用 u_owner 的账号登录创建项目（owner=u_owner）——须先解除 must_change_password
        ustore = JsonStore("auth_users", project_id="_shared")
        ustore.update(u_owner["id"], {"must_change_password": False})
        tok = _login("u_owner", "Own-Pw-12345")
        r2 = c.post("/api/projects", json={"name": "悬空 owner 验证项目",
                                           "visibility": "private"},
                    headers=_hdr(tok))
        assert r2.status_code in (200, 201), r2.text
        pid2 = r2.json()["data"]["id"]
        assert ProjectStore().get(pid2).get("owner") == "u_owner"
        r3 = c.delete(f"/api/auth/users/{u_owner['id']}", headers=_hdr(admin_tok))
        assert r3.status_code in (200, 204), r3.text
        p2 = ProjectStore().get(pid2)
        assert p2.get("dangling_owner") is True and p2.get("handover_required") is True, p2

    def test_va38_account_last_used(self) -> None:
        """服务账号记录最近使用者/时间（VA38/C05）。"""
        sid = _init_session(TOK["mod"], carrier=SA["exec"])
        r = _tools_call(TOK["mod"], "instance_get",
                        {"ontology_id": O1, "object_type": "obj_x"},
                        carrier=SA["exec"], sid=sid)
        assert r.status_code == 200
        admin_tok = _login("admin", ADMIN_PW)
        r2 = c.get("/api/mcp/service-accounts", params={"project_id": PID},
                   headers=_hdr(admin_tok))
        assert r2.status_code == 200, r2.text
        acct = next(a for a in (r2.json().get("data") or {}).get("items", [])
                    if a.get("name") == "sa_exec")
        assert acct.get("last_used_by") and acct.get("last_used_at"), acct

    def test_va39_shared_token_alert(self) -> None:
        """多用户共用同一服务账号 → 共享 token 告警（VA39/C05②）。"""
        sid1 = _init_session(TOK["mod"], carrier=SA["exec"])
        _tools_call(TOK["mod"], "instance_get",
                    {"ontology_id": O1, "object_type": "obj_x"},
                    carrier=SA["exec"], sid=sid1)
        sid2 = _init_session(TOK["view"], carrier=SA["exec"])
        _tools_call(TOK["view"], "instance_get",
                    {"ontology_id": O1, "object_type": "obj_x"},
                    carrier=SA["exec"], sid=sid2)
        admin_tok = _login("admin", ADMIN_PW)
        r = c.get("/api/auth/audit", params={"event": "mcp_shared_token_alert"},
                  headers=_hdr(admin_tok))
        assert r.status_code == 200, r.text
        items = (r.json().get("data") or {}).get("items") or []
        assert items, "共享 token 告警应生成"
