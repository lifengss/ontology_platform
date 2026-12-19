"""V3.0 D 批测试（G01/G03/G02/X02——VD01–VD10 等价断言 + X 评估落档口径）。"""
from __future__ import annotations

import json
import os

import pytest
from fastapi.testclient import TestClient

import auth as auth_svc
from _authenv import auth_module_guard
from api.router_v3d import eval_argmax, eval_within_tol, normalize_aliases, validate_dict_entry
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


ADMIN_PW = "v3d-Admin-Pw1"
PID = ""
OID = ""
INST = ""


def _hdr(tok: str) -> dict:
    return {"Authorization": f"Bearer {tok}"}


def _login(u: str, p: str) -> str:
    r = c.post("/api/auth/login", params={"mode": "bearer"},
               json={"username": u, "password": p})
    assert r.status_code == 200, r.text
    return r.json()["data"]["token"]


def _setup():
    global PID, OID, INST
    ustore = JsonStore("auth_users", project_id="_shared")
    for u in ustore.all():
        ustore.delete(u["id"])
    os.environ["ONTOLOGY_AUTH_ENABLED"] = "true"
    os.environ["ONTOLOGY_BOOTSTRAP_ADMIN_PASSWORD"] = ADMIN_PW
    auth_svc.ensure_bootstrap()
    TOK = _login("admin", ADMIN_PW)
    r = c.post("/api/projects", json={"name": "V3D 批验证项目", "visibility": "private"},
               headers=_hdr(TOK))
    PID = r.json()["data"]["id"]
    r = c.post("/api/ontologies", params={"project_id": PID}, json={
        "name": "V3D 本体", "objects": [{
            "id": "obj_x", "name": "对象", "business_definition": "D 批测试",
            "stable_key": "a_code",
            "attributes": [
                {"id": "a_code", "name": "编码", "data_type": "string",
                 "required": True, "constraints": {}},
                {"id": "attr_extra", "name": "附加", "data_type": "string",
                 "required": False, "constraints": {}}],
            "relations": []}], "constraints": []}, headers=_hdr(TOK))
    OID = r.json()["data"]["id"]
    c.post(f"/api/ontologies/{OID}/publish", params={"project_id": PID}, headers=_hdr(TOK))
    # 建一条实例（与 MCP instance_upsert 同一存储路径：core.instance_store）
    import uuid as _uuid
    from core.instance_store import get_instance_store
    store = get_instance_store(PID)
    rec = store.insert({"id": _uuid.uuid4().hex, "project_id": PID, "ontology_id": OID,
                        "object_type": "obj_x",
                        "instance": {"a_code": "D-1", "attr_extra": "to-be-deleted"},
                        "updated_at": "2026-12-18T00:00:00+00:00"})
    INST = rec["id"]


class TestG01DeleteKeys:
    def test_00_setup(self):
        _setup()

    def test_vd01_02_03_delete_syntax(self):
        """删键双语法 + 幂等 + 审计（VD01/VD02/VD03）。"""
        TOK = _login("admin", ADMIN_PW)
        # 语法①哨兵
        r = c.patch(f"/api/ingest/instances/{INST}", params={"project_id": PID},
                    json={"patch": {"attr_extra": {"__delete__": True}}}, headers=_hdr(TOK))
        assert r.status_code == 200, r.text
        from core.instance_store import get_instance_store as _gis
        rec = _gis(PID).get(INST)
        assert rec is not None and "attr_extra" not in (rec.get("instance") or {}), \
            (rec or {}).get("instance")
        # 键已删：再删 = 幂等 no-op
        r2 = c.patch(f"/api/ingest/instances/{INST}", params={"project_id": PID},
                     json={"delete_attrs": ["attr_extra"]}, headers=_hdr(TOK))
        assert r2.status_code == 200, r2.text
        # 混用 → 422
        r3 = c.patch(f"/api/ingest/instances/{INST}", params={"project_id": PID},
                     json={"patch": {"a_code": {"__delete__": True}},
                           "delete_attrs": ["a_code"]}, headers=_hdr(TOK))
        assert r3.status_code == 422, r3.text
        # 字段级审计（before/after=<deleted>）
        r4 = c.get("/api/audit", params={"action": "instance_attrs_deleted", "project_id": PID},
                   headers=_hdr(TOK))
        assert r4.status_code == 200, r4.text
        body = r4.json().get("data") or {}
        items = body.get("items") if isinstance(body, dict) else body
        assert items, "删键审计缺失"
        blob = json.dumps(items[-1], ensure_ascii=False)
        assert "<deleted>" in blob or "noop" in blob


class TestG03Dict:
    def test_vd07_10_alias_normalize_and_boundary(self):
        """字典别名归一化即时生效（VD07）+ 两层真相禁入（VD10）。"""
        # 别名归一：值级别名 → 规范键
        store = JsonStore("dictionary", project_id="_shared")
        store.insert({"id": "dict-g03", "canonical": "供应商编码", "aliases": ["SupplierCode", "supp_code"]})
        out = normalize_aliases("SupplierCode 与 supp_code 均指向规范", project_id="_shared")
        assert "供应商编码" in out and "SupplierCode" not in out
        # 即时生效：新加别名立即生效（无编译产物）
        store.insert({"id": "dict-g03b", "canonical": "工资", "aliases": ["salary"]})
        out2 = normalize_aliases("salary 字段", project_id="_shared")
        assert "工资" in out2
        # VD10：含公式/条件的别名拒绝
        ok1, r1 = validate_dict_entry({"canonical": "X", "aliases": ["a = b"]})
        assert ok1 is False and "公式" in r1 or "计算" in r1
        ok2, _ = validate_dict_entry({"canonical": "X", "aliases": ["合法别名"]})
        assert ok2 is True
        # HTTP 校验端点
        r = c.post("/api/v3/dictionary/validate-entry",
                   json={"canonical": "X", "aliases": ["if x then y"]}, headers=_hdr(_login("admin", ADMIN_PW)))
        assert (r.json().get("data") or {}).get("valid") is False

    def test_vd08_09_field_map_templates(self):
        """field_map 模板 CRUD 闭环（VD08/VD09）。"""
        TOK = _login("admin", ADMIN_PW)
        r = c.post("/api/v3/field-map-templates", params={"project_id": PID},
                   json={"name": "D批模板", "field_map": {"编码": "a_code"}},
                   headers=_hdr(TOK))
        assert r.status_code == 201, r.text
        tid = r.json()["data"]["id"]
        r2 = c.get("/api/v3/field-map-templates", params={"project_id": PID}, headers=_hdr(TOK))
        assert any(x["id"] == tid for x in (r2.json().get("data") or {}).get("items", []))
        r3 = c.patch(f"/api/v3/field-map-templates/{tid}", params={"project_id": PID},
                     json={"field_map": {"编码": "a_code", "附加": "attr_extra"}}, headers=_hdr(TOK))
        assert r3.status_code == 200, r3.text
        r4 = c.delete(f"/api/v3/field-map-templates/{tid}", params={"project_id": PID},
                      headers=_hdr(TOK))
        assert r4.status_code == 200, r4.text


class TestG02Expr:
    def test_vd04_05_06_operators(self):
        """表达式算子对账（VD04/VD05：同输入同输出，容差 1e-9；VD06 白名单无循环）。"""
        items = [{"name": "A", "score": 3.0}, {"name": "B", "score": 3.0}, {"name": "C", "score": 1.0}]
        best = eval_argmax(items, lambda it: it["score"])
        assert best["name"] == "A"  # 并列取候选序首个（口径登记）
        assert eval_within_tol(10.0, 9.0, 11.0, 0.5) is True
        assert eval_within_tol(10.5, 9.0, 11.0, 1e-9) is True   # 边界容差 1e-9
        assert eval_within_tol(12.0, 9.0, 11.0, 0.5) is False
        # HTTP 对账端点
        TOK = _login("admin", ADMIN_PW)
        r = c.post("/api/v3/expr/within-tol", json={"x": 10.0, "lo": 9.0, "hi": 11.0, "tol": 0.5},
                   headers=_hdr(TOK))
        assert (r.json().get("data") or {}).get("within") is True
        r2 = c.post("/api/v3/expr/argmax", json={"items": items, "key": "score"}, headers=_hdr(TOK))
        assert ((r2.json().get("data") or {}).get("argmax") or {}).get("name") == "A"


class TestX02DerivedGraph:
    def test_x02_default_off(self):
        """派生图默认关闭（X02：性能选项，权威源=主链）。"""
        r = c.get("/api/v3/derived-graph/status", headers=_hdr(_login("admin", ADMIN_PW)))
        d = r.json().get("data") or {}
        assert d.get("default") is False and d.get("enabled") is False


class TestG02McpTools:
    """G02 MCP 工具层（reverse_lookup/knapsack_solve）：注册 + 确定性输出（VD04/VD05）。"""

    def test_g02_registered_and_deterministic(self):
        from mcp_server import TOOLS_CONTRACT
        assert "reverse_lookup" in TOOLS_CONTRACT and "knapsack_solve" in TOOLS_CONTRACT
        # 纯函数层确定性：同输入两次调用结果一致（并列取首个）
        items = [{"__id": "a", "v": 5, "c": 3, "score": 2.0},
                 {"__id": "b", "v": 5, "c": 2, "score": 2.0},
                 {"__id": "c", "v": 9, "c": 5, "score": 1.0}]
        r1 = mcp_server_mod._g02_reverse_lookup(items, {"v": 5}, 0.0, "score", 5)
        r2 = mcp_server_mod._g02_reverse_lookup(items, {"v": 5}, 0.0, "score", 5)
        assert [x["__id"] for x in r1] == [x["__id"] for x in r2] == ["a", "b"]
        k1 = mcp_server_mod._g02_knapsack(items, budget=7.0, value_attr="v", cost_attr="c")
        k2 = mcp_server_mod._g02_knapsack(items, budget=7.0, value_attr="v", cost_attr="c")
        assert k1 == k2, "同输入同结果（确定性）"
        # 最优=b+c（value 14 / cost 7 ≤ budget 7）；a+c 超预算被排除
        assert k1["total_value"] == 14.0 and k1["total_cost"] == 7.0, k1
        # 容差下限 1e-9（L1 硬基准惯例）：边界内 True；超出 1e-9 才 False
        from api.router_v3d import eval_within_tol as _wt
        assert _wt(11.0, 9.0, 11.0, 0.0) is True
        assert _wt(11.000000001, 9.0, 11.0, 0.0) is True   # 1e-9 容差内
        assert _wt(11.001, 9.0, 11.0, 0.0) is False


import mcp_server as mcp_server_mod  # noqa: E402
