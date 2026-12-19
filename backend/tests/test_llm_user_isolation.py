"""LLM 配置用户级隔离回归（2026-12-16）。

背景：V2 多用户下 LLM endpoint/key 原是安装级单套——任何登录用户可读明文
（GET /api/llm/settings/reveal 仅要求 read）、任何写权限用户可改（PUT 仅要求
write）并全安装生效。修复为双层模型：

- 平台层（admin 维护）：data/llm_config.json + secrets/LLM_API_KEY.json；
- 用户层（个人覆盖）：data/shared/llm_user_configs.json +
  secrets/LLM_API_KEY_<username>.json；个人层存在字段覆盖平台层，缺失回退。

权限：
- GET /settings：本人有效配置；admin 额外 platform 段。
- reveal scope=user 仅本人 key；scope=platform 仅 admin。
- PUT scope=user 任何写权限用户；scope=platform 仅 admin。
- contextvar 承载请求用户；无上下文（后台/MCP）回退平台层。

环境隔离：沿用 auth_module_guard（模块边界清洁鉴权环境）＋function 级
setup 锁定鉴权开启（同 test_changeset_self_approve 的坑位约定）。
"""
import os

import pytest
from fastapi.testclient import TestClient

from _authenv import auth_module_guard
from core.storage import JsonStore
from main import app

pytestmark = pytest.mark.auth
_guard = auth_module_guard()

c = TestClient(app)
_ctx: dict = {}

ADMIN_PW = "LlmTest#Admin1"
U1_PW, U2_PW = "LlmTest#User1a", "LlmTest#User2b"


def _hdr(tok: str) -> dict:
    return {"Authorization": f"Bearer {tok}"}


@pytest.fixture(scope="module", autouse=True)
def _llm_platform_backup():
    """备份/还原平台层 LLM 配置与 key（测试直用真实 data 目录，
    避免覆盖开发者本机的 llm_config.json / LLM_API_KEY secret）。"""
    import shutil
    from config import get_settings
    from credential_store import delete_secret, load_secret
    settings = get_settings()
    cfg_path = os.path.join(settings.data_dir, "llm_config.json")
    cfg_backup = None
    if os.path.exists(cfg_path):
        cfg_backup = cfg_path + ".testbak"
        shutil.copy2(cfg_path, cfg_backup)
    plat_key = load_secret("LLM_API_KEY")  # 注意：env 优先——env 存在时文件 key 原样不动
    env_key = os.getenv("LLM_API_KEY")
    # 摘除 env LLM key（load_secret 约定 env 优先于文件；不摘除则文件 key 被遮蔽，
    # 无法验证「设置页保存的平台 key 生效」）。teardown 还原。
    saved_env_keys = {}
    for k in ("LLM_API_KEY", "OPENAI_API_KEY"):
        if os.environ.get(k):
            saved_env_keys[k] = os.environ[k]
            os.environ.pop(k)
    # 平台 key 文件原始内容（无条件备份，teardown 原样还原，避免误删开发者已有 key）
    from credential_store import _secret_path
    plat_key_file = _secret_path("LLM_API_KEY")
    saved_file_key = open(plat_key_file, "r", encoding="utf-8").read() if os.path.exists(plat_key_file) else None
    yield
    # 还原平台层
    if cfg_backup:
        shutil.move(cfg_backup, cfg_path)
        os.remove(cfg_backup)
    for k, v in saved_env_keys.items():
        os.environ[k] = v
    if saved_file_key is not None:
        os.makedirs(os.path.dirname(plat_key_file), exist_ok=True)
        with open(plat_key_file, "w", encoding="utf-8") as f:
            f.write(saved_file_key)
    else:
        delete_secret("LLM_API_KEY")
    # 清理测试用户残留
    from ai_helper.config import get_llm_config
    cfg = get_llm_config()
    for name in ("alice", "bob", "carol", "dev"):
        cfg.delete_user_override(name)
        delete_secret(f"LLM_API_KEY_{name}")
    from ai_helper.config import reload_llm_config
    reload_llm_config()


def _setup():
    """独占 bootstrap：清空用户存储 → admin 口令可控 → 建 alice/bob。"""
    import auth as auth_svc
    ustore = JsonStore("auth_users", project_id="_shared")
    for u in ustore.all():
        ustore.delete(u["id"])
    os.environ["ONTOLOGY_AUTH_ENABLED"] = "true"
    os.environ["ONTOLOGY_BOOTSTRAP_ADMIN_PASSWORD"] = ADMIN_PW
    os.environ["ONTOLOGY_PBKDF2_ITERATIONS"] = "10000"
    auth_svc.ensure_bootstrap()
    r = c.post("/api/auth/login", params={"mode": "bearer"},
               json={"username": "admin", "password": ADMIN_PW, "email": "u-b02@test.local"})
    assert r.status_code == 200, r.text
    admin = r.json()["data"]["token"]
    for name, pw, role in (("alice", U1_PW, "modeler"), ("bob", U2_PW, "modeler")):
        r = c.post("/api/auth/users", headers=_hdr(admin),
                   json={"username": name, "password": pw, "role": role, "email": "u-b02@test.local"})
        assert r.status_code == 201, r.text
        r = c.post("/api/auth/login", params={"mode": "bearer"},
                   json={"username": name, "password": pw, "email": "u-b02@test.local"})
        assert r.status_code == 200, r.text
        _ctx[name] = r.json()["data"]["token"]
    _ctx["admin"] = admin


@pytest.fixture(autouse=True)
def _boot():
    """每个用例前：独占 bootstrap（幂等）＋锁定鉴权开启。"""
    if "admin" not in _ctx:
        _setup()
    os.environ["ONTOLOGY_AUTH_ENABLED"] = "true"
    yield


def _put_user(tok: str, **fields):
    body = {"scope": "user"}
    body.update(fields)
    r = c.put("/api/llm/settings", headers=_hdr(tok), json=body)
    assert r.status_code == 200, r.text
    return r.json()["data"]


def _get(tok: str):
    r = c.get("/api/llm/settings", headers=_hdr(tok))
    assert r.status_code == 200, r.text
    return r.json()["data"]


def test_user_isolation_and_reveal():
    """两用户各自 key 互不可见；reveal 仅本人；未配个人 key 时回退平台。"""
    # alice 配个人 endpoint + key
    _put_user(_ctx["alice"], base_url="http://alice-llm.local/v1",
              model="alice-model", api_key="sk-alice-secret-1")
    # bob 配个人 endpoint + key
    _put_user(_ctx["bob"], base_url="http://bob-llm.local/v1",
              model="bob-model", api_key="sk-bob-secret-2")

    a = _get(_ctx["alice"])
    b = _get(_ctx["bob"])
    # 各自有效配置互不串扰
    assert a["effective"]["base_url"] == "http://alice-llm.local/v1"
    assert a["effective"]["model"] == "alice-model"
    assert a["effective"]["api_key_source"] == "user"
    assert b["effective"]["base_url"] == "http://bob-llm.local/v1"
    assert b["effective"]["model"] == "bob-model"
    assert b["effective"]["api_key_source"] == "user"

    # reveal：各自只能看到自己的 key
    ra = c.get("/api/llm/settings/reveal", headers=_hdr(_ctx["alice"]))
    rb = c.get("/api/llm/settings/reveal", headers=_hdr(_ctx["bob"]))
    assert ra.json()["data"]["api_key"] == "sk-alice-secret-1"
    assert rb.json()["data"]["api_key"] == "sk-bob-secret-2"
    # 响应里绝不出现对方的 key
    assert "sk-bob" not in ra.text
    assert "sk-alice" not in rb.text

    # admin 的 reveal scope=user = admin 自己的（未配 → 空串 + using_platform_default）
    rd = c.get("/api/llm/settings/reveal", headers=_hdr(_ctx["admin"]))
    dd = rd.json()["data"]
    assert dd["scope"] == "user"
    assert dd["api_key"] == ""
    assert dd["using_platform_default"] is True


def test_platform_scope_admin_only():
    """platform reveal/PUT 仅 admin；非 admin 403；平台段对非 admin 不可见。"""
    # 非 admin 改平台 → 403
    r = c.put("/api/llm/settings", headers=_hdr(_ctx["alice"]),
              json={"scope": "platform", "model": "evil-model"})
    assert r.status_code == 403, r.text
    # 非 admin 看平台 key → 403
    r = c.get("/api/llm/settings/reveal?scope=platform", headers=_hdr(_ctx["bob"]))
    assert r.status_code == 403, r.text
    # 非 admin 的 /settings 无 platform 段
    b = _get(_ctx["bob"])
    assert b["is_admin"] is False
    assert b["platform"] is None

    # admin 可改平台 + 看平台 key
    r = c.put("/api/llm/settings", headers=_hdr(_ctx["admin"]),
              json={"scope": "platform", "base_url": "http://platform-llm.local/v1",
                    "model": "platform-model", "api_key": "sk-platform-1"})
    assert r.status_code == 200, r.text
    rd = c.get("/api/llm/settings/reveal?scope=platform", headers=_hdr(_ctx["admin"]))
    assert rd.json()["data"]["api_key"] == "sk-platform-1"

    # 未配个人 key 的用户 → 有效配置回退平台层
    from credential_store import delete_secret
    delete_secret("LLM_API_KEY_carol")
    r = c.post("/api/auth/users", headers=_hdr(_ctx["admin"]),
               json={"username": "carol", "password": "LlmTest#Carol1", "role": "modeler", "email": "u-b02@test.local"})
    assert r.status_code == 201, r.text
    r = c.post("/api/auth/login", params={"mode": "bearer"},
               json={"username": "carol", "password": "LlmTest#Carol1", "email": "u-b02@test.local"})
    carol = r.json()["data"]["token"]
    cr = _get(carol)
    assert cr["effective"]["base_url"] == "http://platform-llm.local/v1"
    assert cr["effective"]["model"] == "platform-model"
    assert cr["effective"]["api_key_source"] != "user"  # 回退平台（file）
    # carol 的 reveal 不回显平台 key 明文
    rv = c.get("/api/llm/settings/reveal", headers=_hdr(carol))
    assert rv.json()["data"]["api_key"] == ""
    assert rv.json()["data"]["using_platform_default"] is True


def test_user_override_precedence_and_partial():
    """个人层只覆盖自己填的字段，未填字段回退平台层；清 key 后回退。"""
    _put_user(_ctx["alice"], model="alice-only-model")  # 仅覆盖 model
    a = _get(_ctx["alice"])
    assert a["effective"]["model"] == "alice-only-model"
    # base_url 未再填 → 仍是上次个人值（个人层持续生效）
    assert a["effective"]["base_url"] == "http://alice-llm.local/v1"

    # 清个人 key → 回退平台 key（source 不再是 user）
    _put_user(_ctx["alice"], clear_api_key=True)
    a = _get(_ctx["alice"])
    assert a["effective"]["api_key_source"] != "user"
    assert a["effective"]["base_url"] == "http://alice-llm.local/v1"  # endpoint 仍在


def test_test_endpoint_uses_user_config():
    """/test 缺省参数按 scope 作用域取生效配置（此处只验证不 500、且参数透传生效）。"""
    # 显式传一个不可达地址 → 连通失败但结构正常（不依赖真实 LLM）
    r = c.post("/api/llm/test", headers=_hdr(_ctx["alice"]),
               json={"base_url": "http://127.0.0.1:1/v1", "model": "x",
                     "api_key": "sk-test", "timeout": 1})
    assert r.status_code == 200, r.text
    d = r.json()["data"]
    assert d["ok"] is False
    assert "127.0.0.1:1" in (d.get("url") or "")
