"""P1 MCP 服务账号（2026-11-26，docs/多租户权限修复方案.md §P1）——T-P1 专项回归。

覆盖（方案 §T-P1 验收 6 条）：
- 服务账号生命周期：创建/列表(脱敏)/改 role/scopes/disabled/expires_at/轮换 token/
  吊销 token/删除；token 只存 sha256（明文仅创建/轮换响应出现一次）；
- `read` 账号调 `action_invoke` → 拒绝（JSON-RPC -32003 PERMISSION_DENIED）；
- `scopes` 收窄：scope 外本体拒绝、空参枚举/全量扫描禁止、scope 内放行；
  tools/list 响应按 role 收窄（read 不见写类工具）；
- 旧静态 token：窗口内可用 + 审计 mcp_legacy_token_used；窗口外 401；
- 审计 actor=`mcp:<name>`（mcp_tool_call）；
- SSE 兼容传输对服务账号 403（仅 Streamable HTTP）。
"""
from __future__ import annotations

import asyncio
import json

import pytest
from fastapi.testclient import TestClient

import auth as auth_svc
from main import app
from mcp_server import _ScopedSend, get_mcp_server, sha256_hex

server = get_mcp_server()

# TestClient 不用 `with` 时每请求新建事件循环 portal（starlette 0.38），
# MCP 常驻端点任务（manager.run()）随请求结束被取消 → 跨请求 503。
# 模块级持久 portal 复现真实 uvicorn 单循环语义。
c: TestClient | None = None


@pytest.fixture(scope="module", autouse=True)
def _client() -> None:
    global c
    with TestClient(app) as client:
        c = client
        yield
    c = None

PID = ""
ONT_A = ""
ONT_B = ""
LEGACY_TOKEN = ""
UT = ""  # V3.0：用户级 token（主身份，FP-A02）
SA = {}  # 测试间传递：token/acct_id/token_id


def _sa(path: str, method: str = "post", **kw):
    kw["params"] = {**(kw.get("params") or {}), "project_id": PID}
    return getattr(c, method)(f"/api/mcp{path}", **kw)


def _mcp_post(payload: dict, token: str, session_id: str | None = None) -> "TestClient":
    """V3.0 载体模型：token 参数=服务账号载体（X-MCP-Service 头）；
    Bearer 恒为用户级 token UT（FP-A01/A02：机器身份单独不放行，红线①）。
    token 传 None 表示不携带载体（仅用户级 token）。"""
    headers = {
        "Authorization": f"Bearer {UT}",
        # SDK 响应类型由服务端 json_response 开关决定（默认 SSE），客户端须同时接受两者
        "Accept": "application/json, text/event-stream",
    }
    if token:
        headers["X-MCP-Service"] = token
    if session_id:
        headers["mcp-session-id"] = session_id
    return c.post(f"/mcp/{PID}", json=payload, headers=headers)


def _mcp_post_legacy(payload: dict, token: str, session_id: str | None = None) -> "TestClient":
    """legacy 静态 token 通道（迁移窗口内行为不变）：Bearer 直接放 legacy token。"""
    headers = {"Authorization": f"Bearer {token}",
               "Accept": "application/json, text/event-stream"}
    if session_id:
        headers["mcp-session-id"] = session_id
    return c.post(f"/mcp/{PID}", json=payload, headers=headers)


def _mcp_json(r) -> dict:
    """解析 JSON-RPC 响应体：兼容 application/json 与 SSE（data: 行，CRLF 收尾）。"""
    ct = r.headers.get("content-type", "")
    if "application/json" in ct:
        return r.json()
    for ln in r.text.splitlines():
        ln = ln.strip()
        if ln.startswith("data:"):
            return json.loads(ln[5:].strip())
    return {}


def _init_session(token: str) -> str:
    """Streamable initialize → 返回 session id（200 + mcp-session-id 头）。"""
    r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {},
        "clientInfo": {"name": "p1-test", "version": "0"}}}, token)
    assert r.status_code == 200, r.text
    sid = r.headers.get("mcp-session-id")
    assert sid, f"initialize 应返回 mcp-session-id: {r.headers}"
    _mcp_post({"jsonrpc": "2.0", "method": "notifications/initialized"}, token, sid)
    return sid


def _setup() -> None:
    global PID, ONT_A, ONT_B, LEGACY_TOKEN, UT
    # V3.0：MCP 主身份=用户级 token——确定性 bootstrap admin 并签发（FP-A02）
    import auth as auth_svc
    import mcp_user_token as ut_svc
    from core.storage import JsonStore as _JS
    _ustore = _JS("auth_users", project_id="_shared")
    for _u0 in _ustore.all():
        _ustore.delete(_u0["id"])
    auth_svc.ensure_bootstrap()
    _users = auth_svc.list_users()
    _u = next((u for u in _users if u.get("role") == "admin"), None)
    assert _u is not None, "bootstrap 用户缺失"
    UT, _ut_rec = ut_svc.issue_user_token(_u["id"], note="p1-v3-carrier-tests")
    r = c.post("/api/projects", json={"name": "P1 服务账号验证"})
    assert r.status_code in (200, 201), r.text
    PID = r.json()["data"]["id"].replace("_", "-")
    for name in ("P1 本体A", "P1 本体B"):
        r = c.post("/api/ontologies", params={"project_id": PID}, json={
            "name": name,
            "objects": [{"id": "obj_x", "name": "对象", "business_definition": "P1 测试",
                         "stable_key": "a_code",
                         "attributes": [{"id": "a_code", "name": "编码", "data_type": "string",
                                         "required": True, "constraints": {}}],
                         "relations": []}],
            "constraints": [],
        })
        assert r.status_code == 201, r.text
        oid = r.json()["data"]["id"]
        r = c.post("/api/mcp/server/publish", params={"project_id": PID, "ontology_id": oid})
        assert r.status_code == 200, r.text
        if not ONT_A:
            ONT_A = oid
        else:
            ONT_B = oid
    r = c.post("/api/mcp/server/token", params={"project_id": PID})
    assert r.status_code in (200, 201), r.text
    LEGACY_TOKEN = r.json()["data"]["token"]


class TestP1McpServiceAccounts:
    def test_00_setup(self) -> None:
        _setup()

    def test_01_create_returns_plaintext_once_and_stores_hash(self) -> None:
        """创建：201 返回一次明文；存储只留 sha256（无明文可查）。"""
        r = _sa("/service-accounts", json={"name": "p1-read-acct", "role": "read", "scopes": []})
        assert r.status_code == 201, r.text
        d = r.json()["data"]
        plain = d["token"]
        assert plain.startswith("mcp_sa_"), plain
        acct_id = d["account"]["id"]
        SA["read_token"] = plain
        SA["read_acct"] = acct_id
        SA["read_token_id"] = d["account"]["tokens"][0]["id"]
        # 存储无明文，token_hash 与明文对应
        rec = server._service_account_store(PID).get(acct_id)
        assert rec, "账号应落盘"
        blob = json.dumps(rec, ensure_ascii=False)
        assert plain not in blob, "存储不得含 token 明文"
        assert rec["tokens"][0]["token_hash"] == "sha256:" + sha256_hex(plain)

    def test_02_list_masks_tokens(self) -> None:
        """列表脱敏：无 token 值字段，仅元信息。"""
        r = _sa("/service-accounts", method="get")
        assert r.status_code == 200, r.text
        items = r.json()["data"]["items"]
        me = next(a for a in items if a["id"] == SA["read_acct"])
        assert me["name"] == "p1-read-acct" and me["role"] == "read"
        assert me["token_count"] == 1
        assert "token" not in me and "token_hash" not in me
        assert SA["read_token"] not in r.text

    def test_03_auth_chain_and_legacy_audit(self) -> None:
        """鉴权链：服务账号/legacy 通，无效 token 401；legacy 命中打审计。"""
        before = len(auth_svc.list_audit(event="mcp_legacy_token_used"))
        sid = None
        r_init = _mcp_post_legacy({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                                   "params": {"protocolVersion": "2025-06-18",
                                              "capabilities": {},
                                              "clientInfo": {"name": "legacy-x", "version": "0"}}},
                                  LEGACY_TOKEN)
        assert r_init.status_code == 200, r_init.text
        sid = r_init.headers.get("mcp-session-id")
        _mcp_post_legacy({"jsonrpc": "2.0", "method": "notifications/initialized"}, LEGACY_TOKEN, sid)
        assert _mcp_post_legacy({"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                                LEGACY_TOKEN, sid).status_code == 200
        after = len(auth_svc.list_audit(event="mcp_legacy_token_used"))
        assert after > before, "legacy token 命中应逐次审计 mcp_legacy_token_used"
        # V3.0 红线①：服务账号 token 单独（无用户绑定）→ 401（impl-A §7.1 行为变更）
        r_sa_only = c.post(f"/mcp/{PID}", json={"jsonrpc": "2.0", "id": 0,
                           "method": "initialize", "params": {
                               "protocolVersion": "2025-06-18", "capabilities": {},
                               "clientInfo": {"name": "bare-sa", "version": "0"}}},
                           headers={"Authorization": f"Bearer {SA['read_token']}",
                                    "Accept": "application/json, text/event-stream"})
        assert r_sa_only.status_code == 401, r_sa_only.text
        # 服务账号作为载体 + 用户级 token → 通
        sid2 = _init_session(SA["read_token"])
        assert sid2
        # 无效 token 401
        r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                       "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                  "clientInfo": {"name": "x", "version": "0"}}},
                      "mcp_sa_not-a-real-token")
        assert r.status_code == 401, r.text

    def test_04_read_account_write_tool_denied(self) -> None:
        """read 账号调 action_invoke → JSON-RPC -32003 PERMISSION_DENIED。"""
        sid = _init_session(SA["read_token"])
        r = _mcp_post({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                       "params": {"name": "action_invoke",
                                  "arguments": {"action_id": "act_x", "dry_run": True}}},
                      SA["read_token"], sid)
        assert r.status_code == 200, r.text
        body = r.json()
        assert "error" in body and body["error"]["code"] == -32003, body
        assert "PERMISSION_DENIED" in body["error"]["message"]

    def test_05_scopes_narrowing(self) -> None:
        """scopes 收窄：scope 外拒绝、空参枚举禁止、scope 内放行。"""
        r = _sa("/service-accounts", json={"name": "p1-scope-acct", "role": "execute",
                                           "scopes": [ONT_A]})
        assert r.status_code == 201, r.text
        tok = r.json()["data"]["token"]
        SA["scope_token"] = tok
        SA["scope_acct"] = r.json()["data"]["account"]["id"]
        sid = _init_session(tok)

        def call(tool: str, args: dict) -> dict:
            r = _mcp_post({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                           "params": {"name": tool, "arguments": args}}, tok, sid)
            assert r.status_code == 200, r.text
            return _mcp_json(r)

        # scope 外本体 → 拒绝
        body = call("ontology_query", {"ontology_id": ONT_B})
        assert body["error"]["code"] == -32003 and "scope" in body["error"]["message"], body
        # 空参枚举已发布本体 → 拒绝（防 scope 外存在性泄露）
        body = call("ontology_query", {})
        assert body["error"]["code"] == -32003, body
        # scope 内放行
        body = call("ontology_query", {"ontology_id": ONT_A})
        assert "error" not in body and "result" in body, body
        # 双本体对：其一越界 → 拒绝；全空参扫描 → 拒绝
        body = call("alignment_candidates", {"ontology_a": ONT_A, "ontology_b": ONT_B})
        assert body["error"]["code"] == -32003, body
        body = call("alignment_candidates", {})
        assert body["error"]["code"] == -32003, body

    def test_06_tools_list_filtered_by_role(self) -> None:
        """tools/list 按 role 收窄：read 账号不见写类工具，execute 账号可见。"""
        sid = _init_session(SA["read_token"])
        r = _mcp_post({"jsonrpc": "2.0", "id": 4, "method": "tools/list"}, SA["read_token"], sid)
        assert r.status_code == 200, r.text
        names_read = {t["name"] for t in _mcp_json(r)["result"]["tools"]}
        assert "action_invoke" not in names_read and "capability_call" not in names_read
        assert "ontology_query" in names_read

        sid2 = _init_session(SA["scope_token"])
        r2 = _mcp_post({"jsonrpc": "2.0", "id": 5, "method": "tools/list"}, SA["scope_token"], sid2)
        names_exec = {t["name"] for t in _mcp_json(r2)["result"]["tools"]}
        assert "action_invoke" in names_exec and "capability_call" in names_exec

    def test_07_audit_actor_mcp_name(self) -> None:
        """tools/call 审计 actor=mcp:<name>（每次 AI 调用可追溯到服务账号）。"""
        recs = auth_svc.list_audit(event="mcp_tool_call")
        hits = [x for x in recs if x.get("actor") == "mcp:p1-scope-acct"
                and x.get("detail", {}).get("tool") == "ontology_query"]
        assert hits, [x for x in recs[:5]]
        assert f"project={PID}" in (hits[0].get("target") or ""), hits[0]

    def test_08_legacy_token_window_expiry(self, monkeypatch) -> None:
        """旧静态 token：迁移窗口截止（env 可调）后一律 401。"""
        monkeypatch.setenv("ONTOLOGY_MCP_LEGACY_TOKEN_CUTOFF", "2026-01-01")
        r = _mcp_post_legacy({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                              "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                         "clientInfo": {"name": "x", "version": "0"}}}, LEGACY_TOKEN)
        assert r.status_code == 401, r.text
        # 服务账号不受窗口影响
        assert _init_session(SA["read_token"])

    def test_09_sse_transport_denied_for_service_account(self) -> None:
        """SSE 兼容传输对服务账号 403（仅 Streamable HTTP）；legacy 身份链不受影响。

        直接驱动 _run_sse ASGI（service→403 在触达 SDK 之前返回，无长流挂死风险）；
        legacy 的完整 SSE 握手依赖 SDK 长连接，只断言身份解析口径。
        """
        async def run_sse(token: str) -> list[dict]:
            sent: list[dict] = []

            async def receive() -> dict:
                return {"type": "http.disconnect"}

            async def send(msg: dict) -> None:
                sent.append(msg)

            scope = {"type": "http", "method": "GET", "path": f"/mcp/{PID}",
                     "headers": [(b"accept", b"text/event-stream"),
                                 (b"authorization", f"Bearer {token}".encode())],
                     "query_string": b""}
            await server._run_sse(PID, scope, receive, send)
            return sent

        sent = asyncio.run(run_sse(SA["read_token"]))
        assert sent and sent[0]["type"] == "http.response.start"
        # V3.0 红线①：服务账号 token 单独（含 SSE 通道）一律 401（行为变更，impl-A §7.1）
        assert sent[0]["status"] == 401, sent[0]
        body = b"".join(m.get("body", b"") for m in sent).decode()
        assert "UNAUTHORIZED" in body or "UNAUTHENTICATED" in body, body[:300]
        # legacy 静态 token 仍解析为 legacy 身份（迁移窗口内 SSE 可用）
        assert server._token_identity(
            PID, {"authorization": f"Bearer {LEGACY_TOKEN}"}, b"") == ("legacy", None)

    def test_10_lifecycle_rotate_revoke_disable_delete(self) -> None:
        """生命周期：轮换（旧 token 不自动失效）→ 吊销单枚 → 禁用账号 → 删除。"""
        aid = SA["read_acct"]
        r = _sa(f"/service-accounts/{aid}/tokens")
        assert r.status_code == 201, r.text
        tok2 = r.json()["data"]["token"]
        SA["read_token2"] = tok2
        # 旧 token 仍可用
        assert _init_session(SA["read_token"])
        # 吊销旧 token → 401；新 token 可用
        r = _sa(f"/service-accounts/{aid}/tokens/{SA['read_token_id']}", method="delete")
        assert r.status_code == 200, r.text
        r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                       "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                  "clientInfo": {"name": "x", "version": "0"}}}, SA["read_token"])
        assert r.status_code == 401, r.text
        assert _init_session(tok2)
        # 禁用账号 → 401
        r = _sa(f"/service-accounts/{aid}", method="patch", json={"disabled": True})
        assert r.status_code == 200, r.text
        assert r.json()["data"]["disabled"] is True
        r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                       "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                  "clientInfo": {"name": "x", "version": "0"}}}, tok2)
        assert r.status_code == 401, r.text
        # 恢复启用 → 可用
        _sa(f"/service-accounts/{aid}", method="patch", json={"disabled": False})
        assert _init_session(tok2)
        # 删除账号 → 全 token 失效
        r = _sa(f"/service-accounts/{aid}", method="delete")
        assert r.status_code == 200, r.text
        r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                       "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                  "clientInfo": {"name": "x", "version": "0"}}}, tok2)
        assert r.status_code == 401, r.text
        # 对不存在账号操作 → 404
        assert _sa(f"/service-accounts/{aid}", method="patch", json={"role": "read"}).status_code == 404
        assert _sa(f"/service-accounts/{aid}", method="delete").status_code == 404

    def test_11_patch_role_scopes_and_expiry(self) -> None:
        """PATCH role/scopes/expires_at：过期账号 401；expires_at=null 清除。"""
        aid = SA["scope_acct"]
        r = _sa(f"/service-accounts/{aid}", method="patch",
                json={"role": "read", "scopes": [ONT_A, ONT_B]})
        assert r.status_code == 200, r.text
        d = r.json()["data"]
        assert d["role"] == "read" and d["scopes"] == [ONT_A, ONT_B]
        # 过期 → 401
        r = _sa(f"/service-accounts/{aid}", method="patch",
                json={"expires_at": "2026-01-01T00:00:00Z"})
        assert r.status_code == 200, r.text
        r = _mcp_post({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                       "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                  "clientInfo": {"name": "x", "version": "0"}}}, SA["scope_token"])
        assert r.status_code == 401, r.text
        # 清除过期时间（显式 null）→ 恢复
        r = _sa(f"/service-accounts/{aid}", method="patch", json={"expires_at": None})
        assert r.status_code == 200 and r.json()["data"]["expires_at"] is None, r.text
        assert _init_session(SA["scope_token"])
        # 非法 role → 422
        r = _sa(f"/service-accounts/{aid}", method="patch", json={"role": "superadmin"})
        assert r.status_code == 422, r.text

    def test_12_admin_only(self, monkeypatch) -> None:
        """管理端点仅 project_admin：同部门非成员 editor 被拒（404 不泄露），owner 放行。

        测试态 auth 关闭时 bypass() 恒 True，故 monkeypatch 关闭豁免、模拟身份。
        """
        import tenant as tenant_svc
        from core.storage import JsonStore

        pid_rec = JsonStore("projects").get(PID) or {}
        owner_name = pid_rec.get("owner") or pid_rec.get("created_by") or "dev"
        editor = {"id": "u1", "username": "p1-editor-u", "role": "editor",
                  "grants": [], "tenant_id": "default"}
        monkeypatch.setattr(tenant_svc, "bypass", lambda: False)
        monkeypatch.setattr(tenant_svc, "current_user", lambda request: editor)
        r = c.post("/api/mcp/service-accounts", params={"project_id": PID},
                   json={"name": "p1-x", "role": "read", "scopes": []})
        assert r.status_code in (403, 404), (r.status_code, r.text[:200])
        # 同部门 owner（project_admin）放行
        owner_user = {"id": "u2", "username": owner_name, "role": "editor",
                      "grants": [], "tenant_id": "default"}
        monkeypatch.setattr(tenant_svc, "current_user", lambda request: owner_user)
        r2 = c.post("/api/mcp/service-accounts", params={"project_id": PID},
                    json={"name": "p1-owner-sa", "role": "read", "scopes": []})
        assert r2.status_code == 201, r2.text
        aid = r2.json()["data"]["account"]["id"]
        monkeypatch.undo()
        # 清理（恢复 bypass 后 dev 管理员可操作）
        assert c.delete(f"/api/mcp/service-accounts/{aid}", params={"project_id": PID}).status_code == 200

    def test_13_scoped_send_sse_crlf_filtering(self) -> None:
        """_ScopedSend SSE（SDK CRLF 帧）事件级过滤：tools 收窄且帧结构完好。"""

        async def drive(chunk: bytes) -> bytes:
            out: list[bytes] = []

            async def send(m: dict) -> None:
                if m.get("type") == "http.response.body":
                    out.append(m.get("body", b""))

            ss = _ScopedSend(send, {"ontology_query"})
            await ss({"type": "http.response.start", "status": 200,
                      "headers": [(b"content-type", b"text/event-stream")]})
            await ss({"type": "http.response.body", "body": chunk, "more_body": False})
            return b"".join(out)

        payload = {"jsonrpc": "2.0", "id": 1,
                   "result": {"tools": [{"name": "ontology_query"},
                                        {"name": "action_invoke"}]}}
        event = b"event: message\r\ndata: " + json.dumps(payload).encode() + b"\r\n\r\n"
        out = asyncio.run(drive(event))
        assert b'"ontology_query"' in out
        assert b'"action_invoke"' not in out, out[:200]
        # SSE 帧结构完好（CRLF 收尾）
        assert out.startswith(b"event: message\r\n") and out.endswith(b"\r\n\r\n"), out[-60:]
