"""V3.0 后续：系统邮箱（SMTP）UI/API 配置。

门禁与行为（对应 TASK_CHECKPOINT §118）：
- /api/system/smtp GET/PUT、/api/system/smtp/test 仅 admin（其他角色 403）；
- GET 永不回显密码明文（仅 password_configured 布尔）；
- PUT 持久化到 <DATA_DIR>/system/smtp_config.json（密码走 credential_store 加密）；
- 测试发送走捕获桩（单测绝不误发真实邮件）；
- 配置优先级：捕获桩 > 系统文件配置 > 进程 env（SMTP_HOST 等）。
"""
from __future__ import annotations

import json
import os

import pytest
from fastapi.testclient import TestClient

import auth as auth_svc
from _authenv import auth_module_guard
from credential_store import delete_secret, load_secret
from notification import email_sender
from notification.email_sender import SMTP_CONFIG_KEY
from core.storage import JsonStore
from main import app

pytestmark = pytest.mark.auth
_guard = auth_module_guard({"ONTOLOGY_AUTH_ENABLED": "true",
                            "ONTOLOGY_PBKDF2_ITERATIONS": "10000"})

c: TestClient | None = None
CAP = ""          # 捕获桩目录
CAP_SAVED = None  # 原始 ONTOLOGY_EMAIL_CAPTURE（模块边界恢复）
TOK: dict = {}
_ADMIN_PW = "smtp-Admin-Pw1"


@pytest.fixture(scope="module", autouse=True)
def _client(tmp_path_factory, _guard):
    # 依赖 _guard：保证 auth_module_guard 先于本夹具运行——
    # 其 teardown 以「模块进入前」的 env 快照恢复鉴权态；若本夹具先跑，
    # _setup 的登录会污染快照，teardown 恢复成 auth=true，泄漏给后续无鉴权测试（GAP-20/22）。
    global c, CAP, CAP_SAVED, TOK
    CAP = str(tmp_path_factory.mktemp("mail_smtp"))
    CAP_SAVED = os.environ.get("ONTOLOGY_EMAIL_CAPTURE")
    os.environ["ONTOLOGY_EMAIL_CAPTURE"] = CAP
    _reset_smtp()
    with TestClient(app) as client:
        c = client
        TOK = _setup()
        yield
    c = None
    if CAP_SAVED is None:
        os.environ.pop("ONTOLOGY_EMAIL_CAPTURE", None)
    else:
        os.environ["ONTOLOGY_EMAIL_CAPTURE"] = CAP_SAVED
    _reset_smtp()


def _reset_smtp() -> None:
    try:
        email_sender.smtp_config_path().unlink(missing_ok=True)
    except Exception:  # noqa: BLE001
        pass
    try:
        delete_secret(SMTP_CONFIG_KEY)
    except Exception:  # noqa: BLE001
        pass


def _login(username: str, password: str) -> str:
    r = c.post("/api/auth/login", params={"mode": "bearer"},
               json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return r.json()["data"]["token"]


def _hdr(tok: str) -> dict:
    return {"Authorization": f"Bearer {tok}"}


def _mk_user(admin_tok: str, username: str, role: str, password: str,
             email: str) -> dict:
    r = c.post("/api/auth/users", json={"username": username, "role": role,
                                        "password": password, "email": email},
               headers=_hdr(admin_tok))
    assert r.status_code == 201, r.text
    return r.json()["data"]


def _setup() -> dict:
    ustore = JsonStore("auth_users", project_id="_shared")
    for u in ustore.all():
        ustore.delete(u["id"])
    os.environ["ONTOLOGY_BOOTSTRAP_ADMIN_PASSWORD"] = _ADMIN_PW
    auth_svc.ensure_bootstrap()
    admin_tok = _login("admin", _ADMIN_PW)
    # admin 需登记邮箱（测试发送收件人）
    me = c.get("/api/auth/me", headers=_hdr(admin_tok)).json()["data"]
    admin_id = me["user"]["id"]
    c.put(f"/api/auth/users/{admin_id}", json={"email": "admin@example.com"},
          headers=_hdr(admin_tok))
    u_mod = _mk_user(admin_tok, "sm_mod", "modeler", "Mod-Pw-12345", "mod@example.com")
    u_view = _mk_user(admin_tok, "sm_view", "viewer", "View-Pw-1234", "view@example.com")
    return {
        "admin": admin_tok,
        "mod": _login(u_mod["username"], "Mod-Pw-12345"),
        "view": _login(u_view["username"], "View-Pw-1234"),
    }


# --------------------------------------------------------------------------- #
# 门禁：非 admin 403
# --------------------------------------------------------------------------- #
def test_non_admin_get_forbidden():
    for role in ("mod", "view"):
        r = c.get("/api/system/smtp", headers=_hdr(TOK[role]))
        assert r.status_code == 403, r.text
        assert r.json()["error"]["code"] == "FORBIDDEN"


def test_non_admin_put_forbidden():
    body = {"host": "evil.example.com", "port": 25}
    for role in ("mod", "view"):
        r = c.put("/api/system/smtp", headers=_hdr(TOK[role]), json=body)
        assert r.status_code == 403, r.text


def test_non_admin_test_forbidden():
    for role in ("mod", "view"):
        r = c.post("/api/system/smtp/test", headers=_hdr(TOK[role]), json={})
        assert r.status_code == 403, r.text


# --------------------------------------------------------------------------- #
# admin 读取：不回显密码
# --------------------------------------------------------------------------- #
def test_admin_get_initial():
    r = c.get("/api/system/smtp", headers=_hdr(TOK["admin"]))
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert "password" not in d
    assert d["password_configured"] in (True, False)
    if d["configured"]:
        assert d["source"] in ("system", "env")
    else:
        assert d["source"] == "none"


# --------------------------------------------------------------------------- #
# admin 保存：持久化 + 密码脱敏
# --------------------------------------------------------------------------- #
def test_admin_put_persists_and_redacts():
    body = {
        "host": "mail.example.com",
        "port": 587,
        "tls": True,
        "user": "notify@example.com",
        "from_addr": "本体平台 <notify@example.com>",
        "password": "P@ss-123456",
    }
    r = c.put("/api/system/smtp", headers=_hdr(TOK["admin"]), json=body)
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert d["host"] == "mail.example.com"
    assert d["port"] == 587
    assert d["tls"] is True
    assert d["user"] == "notify@example.com"
    assert d["source"] == "system"
    assert d["password_configured"] is True
    assert "password" not in d

    fc = email_sender.load_file_config()
    assert fc["host"] == "mail.example.com"
    assert fc["port"] == 587
    assert fc["tls"] == "1"
    assert fc["user"] == "notify@example.com"
    assert fc["from"] == "本体平台 <notify@example.com>"

    assert load_secret(SMTP_CONFIG_KEY) == "P@ss-123456"
    g = c.get("/api/system/smtp", headers=_hdr(TOK["admin"])).json()["data"]
    assert g["password_configured"] is True
    assert "P@ss-123456" not in json.dumps(g, ensure_ascii=False)


def test_admin_put_host_requires_port():
    _reset_smtp()  # 干净态：无既有 port 可回退
    r = c.put("/api/system/smtp", headers=_hdr(TOK["admin"]),
              json={"host": "x.example.com"})
    assert r.status_code == 400, r.text


def test_admin_put_password_clear():
    _reset_smtp()
    c.put("/api/system/smtp", headers=_hdr(TOK["admin"]),
          json={"host": "mail.example.com", "port": 587,
                "user": "notify@example.com", "password": "P@ss-123456"})
    g = c.get("/api/system/smtp", headers=_hdr(TOK["admin"])).json()["data"]
    assert g["password_configured"] is True
    r = c.put("/api/system/smtp", headers=_hdr(TOK["admin"]),
              json={"clear_password": True})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["password_configured"] is False
    assert load_secret(SMTP_CONFIG_KEY) is None


# --------------------------------------------------------------------------- #
# 测试发送：捕获桩（绝不误发真实邮件）
# --------------------------------------------------------------------------- #
def test_admin_smtp_test_sends_to_capture():
    c.put("/api/system/smtp", headers=_hdr(TOK["admin"]),
          json={"host": "mail.example.com", "port": 587,
                "user": "notify@example.com"})
    g = c.get("/api/system/smtp", headers=_hdr(TOK["admin"])).json()["data"]
    assert g["configured"] is True
    cap_file = os.path.join(CAP, "outbox.jsonl")
    if os.path.exists(cap_file):
        os.remove(cap_file)
    r = c.post("/api/system/smtp/test", headers=_hdr(TOK["admin"]), json={})
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert d["sent"] is True
    assert d["to"] == "admin@example.com"
    assert os.path.exists(cap_file)
    rec = json.loads(open(cap_file, encoding="utf-8").readline())
    assert rec["to"] == "admin@example.com"
    assert rec["event_type"] == "smtp_test"


def test_admin_smtp_test_no_config_400():
    _reset_smtp()
    for k in ("ONTOLOGY_SMTP_HOST", "ONTOLOGY_SMTP_PORT"):
        os.environ.pop(k, None)
    r = c.post("/api/system/smtp/test", headers=_hdr(TOK["admin"]), json={})
    assert r.status_code == 400, r.text
    _reset_smtp()


# --------------------------------------------------------------------------- #
# 优先级：捕获桩 > 系统文件 > 进程 env
# --------------------------------------------------------------------------- #
def test_precedence_capture_beats_file_and_env():
    saved = {k: os.environ.get(k) for k in ("ONTOLOGY_SMTP_HOST", "ONTOLOGY_SMTP_PORT")}
    try:
        cap_file = os.path.join(CAP, "outbox.jsonl")
        if os.path.exists(cap_file):
            os.remove(cap_file)
        os.environ["ONTOLOGY_SMTP_HOST"] = "real.example.com"
        os.environ["ONTOLOGY_SMTP_PORT"] = "25"
        email_sender.save_file_config({"host": "sys.example.com", "port": "587",
                                       "tls": "1", "user": "u@e.com", "from": ""})
        ok = email_sender.send_email(to="a@b.com", subject="s", body="b", event_type="x")
        assert ok is True
        rec = json.loads(open(cap_file, encoding="utf-8").readline())
        assert rec["to"] == "a@b.com"
    finally:
        _reset_smtp()
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def test_precedence_file_beats_env():
    saved_cap = os.environ.get("ONTOLOGY_EMAIL_CAPTURE")
    saved_host = os.environ.get("ONTOLOGY_SMTP_HOST")
    try:
        os.environ.pop("ONTOLOGY_EMAIL_CAPTURE", None)  # 关捕获桩
        os.environ["ONTOLOGY_SMTP_HOST"] = "env.example.com"
        email_sender.save_file_config({"host": "sys.example.com", "port": "2525",
                                       "tls": "", "user": "su@e.com", "from": ""})
        fc = email_sender.load_file_config()
        from api.router_system import _smtp_view
        view = _smtp_view()
        assert view["host"] == "sys.example.com"
        assert view["source"] == "system"
        assert fc["host"] == "sys.example.com"
    finally:
        _reset_smtp()
        if saved_cap is None:
            os.environ.pop("ONTOLOGY_EMAIL_CAPTURE", None)
        else:
            os.environ["ONTOLOGY_EMAIL_CAPTURE"] = saved_cap
        if saved_host is None:
            os.environ.pop("ONTOLOGY_SMTP_HOST", None)
        else:
            os.environ["ONTOLOGY_SMTP_HOST"] = saved_host
