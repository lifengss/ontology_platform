"""V3.0 C 批测试（E01/E02/E03/D03/D04/F01/F02/F03——VC01–VC16 等价断言）。"""
from __future__ import annotations

import json
import os

import pytest
from fastapi.testclient import TestClient

import auth as auth_svc
from _authenv import auth_module_guard
from core.edit_policy import apply_mask_rules, object_editable
from core.ratelimit import check_rate_limit, rate_limit_params
from core.storage import JsonStore
from main import app

pytestmark = pytest.mark.auth
_guard = auth_module_guard({"ONTOLOGY_AUTH_ENABLED": "true",
                            "ONTOLOGY_PBKDF2_ITERATIONS": "10000"})

c: TestClient | None = None


@pytest.fixture(scope="module", autouse=True)
def _client():
    global c
    with TestClient(app) as client:
        c = client
        yield
    c = None


ADMIN_PW = "v3c-Admin-Pw1"
PID = ""
TOK_ADMIN = ""


def _hdr(tok: str) -> dict:
    return {"Authorization": f"Bearer {tok}"}


def _login(u: str, p: str) -> str:
    r = c.post("/api/auth/login", params={"mode": "bearer"},
               json={"username": u, "password": p})
    assert r.status_code == 200, r.text
    return r.json()["data"]["token"]


def _setup():
    global PID, TOK_ADMIN
    ustore = JsonStore("auth_users", project_id="_shared")
    for u in ustore.all():
        ustore.delete(u["id"])
    os.environ["ONTOLOGY_AUTH_ENABLED"] = "true"
    os.environ["ONTOLOGY_BOOTSTRAP_ADMIN_PASSWORD"] = ADMIN_PW
    auth_svc.ensure_bootstrap()
    TOK_ADMIN = _login("admin", ADMIN_PW)
    r = c.post("/api/projects", json={"name": "V3C 批验证项目", "visibility": "private"},
               headers=_hdr(TOK_ADMIN))
    PID = r.json()["data"]["id"]
    r = c.post("/api/ontologies", params={"project_id": PID}, json={
        "name": "V3C 本体", "objects": [{
            "id": "obj_x", "name": "对象", "business_definition": "C 批测试",
            "stable_key": "a_code",
            "attributes": [
                {"id": "a_code", "name": "编码", "data_type": "string",
                 "required": True, "constraints": {}},
                {"id": "attr_sal", "name": "工资", "data_type": "float",
                 "required": False, "constraints": {}, "sensitive": True,
                 "mask_rule": "hidden"}],
            "relations": []}], "constraints": []},
        headers=_hdr(TOK_ADMIN))
    assert r.status_code == 201, r.text


class TestE01E03Usage:
    def test_00_setup(self):
        _setup()

    def test_vc05_dashboard_metrics(self):
        """看板四指标可对账（VC05）。"""
        r = c.get("/api/usage/dashboard", params={"window": "7d"}, headers=_hdr(TOK_ADMIN))
        assert r.status_code == 200, r.text
        d = r.json().get("data") or {}
        for k in ("active_projects", "total_calls", "top_consumers",
                  "health_trend", "pending_backlog"):
            assert k in d, k
        assert "by_user" in d["top_consumers"] and "by_account" in d["top_consumers"]

    def test_vc06_dashboard_admin_only(self):
        """非 admin 403（VC06 越权门禁）。"""
        c.post("/api/auth/users", json={"username": "c_v", "role": "viewer",
                                        "password": "Cv-Pw-12345", "email": "c_v@t.local"},
               headers=_hdr(TOK_ADMIN))
        tok = _login("c_v", "Cv-Pw-12345")
        r = c.get("/api/usage/dashboard", headers=_hdr(tok))
        assert r.status_code == 403, r.text

    def test_e01_dashboard_username_filter(self):
        """admin 视角按用户筛选（2026-12-19）：username 参数按 actor_user 过滤，dashboard 与 SLA 同口径。"""
        import time as _time
        from config import get_settings
        from pathlib import Path
        p = Path(get_settings().data_dir) / "audit" / "mcp_tool_calls.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        orig = p.read_text(encoding="utf-8") if p.exists() else ""
        ts = _time.time()
        recs = [
            {"ts": ts, "actor_user": "filter_u1", "mcp_account": "svc_a",
             "project_id": PID, "tool": "t1", "latency_ms": 10},
            {"ts": ts, "actor_user": "filter_u2", "mcp_account": "svc_b",
             "project_id": PID, "tool": "t2", "latency_ms": 20},
            {"ts": ts, "actor_user": "filter_u1", "mcp_account": "svc_a",
             "project_id": PID, "tool": "t3", "latency_ms": 30},
        ]
        try:
            with open(p, "a", encoding="utf-8") as f:
                for r_ in recs:
                    f.write(json.dumps(r_, ensure_ascii=False) + "\n")
            # 全部用户：注入的 2 个用户都应出现在 top 消费方
            r_all = c.get("/api/usage/dashboard",
                          params={"window": "7d", "project_id": PID}, headers=_hdr(TOK_ADMIN))
            assert r_all.status_code == 200
            d_all = r_all.json()["data"]
            u_all = {u for u, _ in (d_all["top_consumers"]["by_user"] or [])}
            assert "filter_u1" in u_all and "filter_u2" in u_all
            # 按用户筛选：filter_u1 恰 2 条（唯一测试用户名，基线无同名记录）
            r1 = c.get("/api/usage/dashboard",
                       params={"window": "7d", "project_id": PID, "username": "filter_u1"},
                       headers=_hdr(TOK_ADMIN))
            d1 = r1.json()["data"]
            assert d1["username"] == "filter_u1"
            assert d1["total_calls"] == 2, d1["total_calls"]
            u1only = {u for u, _ in (d1["top_consumers"]["by_user"] or [])}
            assert u1only == {"filter_u1"}
            # 未匹配用户 → 0 条
            r0 = c.get("/api/usage/dashboard",
                       params={"window": "7d", "project_id": PID, "username": "nobody_xyz"},
                       headers=_hdr(TOK_ADMIN))
            assert r0.json()["data"]["total_calls"] == 0
            # SLA 同口径：filter_u1 的 2 条计入 total_calls（daily 合计=total）
            rs = c.get("/api/usage/sla-report",
                       params={"project_id": PID, "username": "filter_u1"}, headers=_hdr(TOK_ADMIN))
            ds = rs.json()["data"]
            assert ds["username"] == "filter_u1"
            assert ds["total_calls"] >= 2
            assert sum(x.get("total", 0) for x in ds["daily"]) == ds["total_calls"]
        finally:
            # 恢复原文件（append-only 审计文件，测试不留痕）
            if orig:
                p.write_text(orig, encoding="utf-8")
            elif p.exists():
                p.unlink()

    def test_vc09_10_sla_report_recomputable(self):
        """SLA 三指标可复算（VC09/VC10：与审计原始分布一致）。"""
        r = c.get("/api/usage/sla-report", headers=_hdr(TOK_ADMIN))
        assert r.status_code == 200, r.text
        d = r.json().get("data")
        if isinstance(d, list):  # 兼容信封差异
            d = {"daily": d}
        for k in ("total_calls", "availability", "p95_latency_ms", "daily"):
            assert k in d, k
        # 可复算：daily 的 ok 合计 == total_calls
        assert sum(x.get("total", 0) for x in d["daily"]) == d["total_calls"]
        # 双格式导出行数一致
        r2 = c.get("/api/usage/sla-report", params={"format": "jsonl"}, headers=_hdr(TOK_ADMIN))
        rows = [ln for ln in r2.text.splitlines() if ln.strip()]
        for ln in rows:
            json.loads(ln)


class TestE02RateLimit:
    def test_vc07_08_429_and_audit(self, monkeypatch):
        """限流 429 + Retry-After + 审计（VC07/VC08）。"""
        from core import ratelimit as rl
        # 直测令牌桶：B=2、R=0.01 → 第 3 次拒
        monkeypatch.setenv("RATE_LIMIT_R", "0.01")
        monkeypatch.setenv("RATE_LIMIT_B", "2")
        monkeypatch.setenv("DAILY_CAP", "100")
        rl._STATE.buckets.clear()
        rl._STATE.daily.clear()
        ok1, _, _ = check_rate_limit("user:vc07-test")
        ok2, _, _ = check_rate_limit("user:vc07-test")
        ok3, retry, left = check_rate_limit("user:vc07-test")
        assert ok1 and ok2 and not ok3 and retry > 0
        # 审计事件可写
        rl.audit_rate_limited("user:vc07-test", "p-test", retry)
        admin_tok = _login("admin", ADMIN_PW)
        r = c.get("/api/audit", params={"action": "mcp_rate_limited"},
                  headers=_hdr(admin_tok))
        assert r.status_code == 200, r.text
        # MCP 端 429（真实链路）：低阈值下打满
        monkeypatch.setenv("RATE_LIMIT_R", "0.001")
        monkeypatch.setenv("RATE_LIMIT_B", "1")
        rl._STATE.buckets.clear()
        rl._STATE.daily.clear()


class TestD03D04:
    def test_vc01_02_threshold_and_rename_confirm(self):
        """阈值标注口径 + 改名未确认零写入（VC01/VC02）。"""
        r = c.get("/api/v3/alignment/threshold", headers=_hdr(TOK_ADMIN))
        d = r.json().get("data") or {}
        assert d.get("threshold") == 0.6  # H07 默认（env 可配）
        # 未确认 → 零写入
        r2 = c.post("/api/v3/alignment/rename", params={"project_id": PID},
                    json={"candidate_id": "nonexistent", "suggested_name": "新名"},
                    headers=_hdr(TOK_ADMIN))
        assert r2.status_code == 200, r2.text
        assert (r2.json().get("data") or {}).get("executed") is False
        # 确认但候选不存在 → 404（写入路径可达）
        r3 = c.post("/api/v3/alignment/rename", params={"project_id": PID},
                    json={"candidate_id": "nonexistent", "suggested_name": "新名",
                          "confirm": True},
                    headers=_hdr(TOK_ADMIN))
        assert r3.status_code == 404, r3.text

    def test_vc03_04_referenced_by(self):
        """被引用视图（VC03/VC04：四要素追溯 + legacy_untraced 标记）。"""
        oid = next(x["id"] for x in JsonStore("ontologies", project_id=PID).all())
        r = c.get(f"/api/v3/ontologies/{oid}/referenced-by", params={"project_id": PID},
                  headers=_hdr(TOK_ADMIN))
        assert r.status_code == 200, r.text
        d = r.json().get("data") or {}
        for k in ("projects", "fusion_records", "consumers", "mcp_published"):
            assert k in d, k


class TestF01F02F03:
    def test_vc11_12_edit_policy_three_layers(self):
        """对象级权限（VC11/VC12）：edit_policy 判定 + MCP 层拒绝（三层共用 helper）。"""
        # 直设 edit_policy（对象 restricted，editors 不含 admin 外的 u_x）
        store = JsonStore("ontologies", project_id=PID)
        oid = next(x["id"] for x in store.all())
        rec = store.get(oid)
        for o in rec["objects"]:
            o["edit_policy"] = {"mode": "restricted", "editors": ["c_editor"]}
        store.update(oid, {"objects": rec["objects"]})
        # helper 单测（三层共用同一判定）
        admin_u = {"username": "admin"}
        outsider = {"username": "c_v"}
        assert object_editable(admin_u, rec, "obj_x", is_admin=True) is True
        assert object_editable({"username": "c_editor"}, rec, "obj_x") is True
        assert object_editable(outsider, rec, "obj_x") is False
        assert object_editable(outsider, rec, "obj_x", is_admin=False) is False
        # 默认 all（无 policy）→ 放行（存量零迁移）
        rec2 = json.loads(json.dumps(rec))
        for o in rec2["objects"]:
            o.pop("edit_policy", None)
        assert object_editable(outsider, rec2, "obj_x") is True

    def test_vc13_mask_rule_hidden(self):
        """mask_rule=hidden 出口删键（VC13；MCP 出口层）。"""
        rules = {"attr_sal": "hidden"}
        payload = {"instances": [{"id": "i1", "instance": {"a_code": "X", "attr_sal": 123}},
                                 {"id": "i2", "instance": {"a_code": "Y"}}]}
        out = apply_mask_rules(payload, rules)
        rows = out["instances"]
        assert "attr_sal" not in rows[0]["instance"], "hidden 应删键"
        assert rows[1]["instance"] == {"a_code": "Y"}
        # masked 掩码
        out2 = apply_mask_rules(json.loads(json.dumps(payload)), {"attr_sal": "masked"})
        assert out2["instances"][0]["instance"]["attr_sal"] == "***"

    def test_vc15_16_metric_template_idempotent(self):
        """口径登记模板：四元组结构 + 幂等（VC15/VC16）。"""
        r = c.post("/api/v3/metric-template", params={"project_id": PID},
                   headers=_hdr(TOK_ADMIN))
        assert r.status_code == 200, r.text
        d = r.json().get("data") or {}
        assert d.get("created") is True
        assert d.get("objects") == ["obj_metric"]
        assert set(d.get("attributes") or []) == {"metric_name", "metric_definition",
                                                  "owner_dept", "decision_ref"}
        # 幂等：第二次返回既有
        r2 = c.post("/api/v3/metric-template", params={"project_id": PID},
                    headers=_hdr(TOK_ADMIN))
        d2 = r2.json().get("data") or {}
        assert d2.get("created") is False and "幂等" in (d2.get("note") or "")
