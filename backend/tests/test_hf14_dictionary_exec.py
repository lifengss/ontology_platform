"""HF-14：数据字典接入能力执行链（值级别名归一化）+ field_map 固化为映射模板。

① 执行链：lookup 维度值命中前过字典别名归一化（源值 → 标准值）；
   - 空字典 / miss → 原值透传（行为与接入前完全一致，向后兼容）；
   - 命中 → 用 canonical 匹配 + trace.lookups[].dims_normalized 留痕（验收 1）；
   - 字典变更即时生效，不触发能力版本变更（验收 2）。
② 模板：approve 成功后 field_map 固化为 mapping_templates 项目级资产，
   UI 可查看/编辑/复用（验收 3 的后端部分）。

边界（HF-14 §4）：仅"值级别名（查找替换）"进字典；"计算口径"留在表达式——
本测试同时锁定：别名进字典后表达式无需改动即可命中（字典为空时行为不变）。

测试全部基于 conftest 的临时 DATA_DIR（不污染生产数据）；每个测试用唯一 PID。
"""
from __future__ import annotations

import sys
import uuid  # noqa: E402
from datetime import datetime, timezone  # noqa: E402
from pathlib import Path  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))  # noqa: E402

from capabilities import CapabilityService  # noqa: E402
from core.instance_store import JsonlInstanceStore  # noqa: E402
from core.storage import JsonStore  # noqa: E402
import dictionary as dict_svc  # noqa: E402

OT = "Supplier"
CANON = "华夏（天津、山东、河北）"
ALIAS = "华北厂"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _mk_cap(cid: str, pid: str) -> dict:
    return {
        "id": cid,
        "name": "hf14_price_by_region",
        "object_type": OT,
        # 计算口径留在表达式（HF-14 §4）：只做 lookup 取价，不写别名分支
        "expression": 'lookup("Supplier", {"name": this.supplierAlias}, "attr_price")',
        "output_attribute": "region_price",
        "kind": "derive",
        "implementation": "expression",
        "version": "0.1.0",
        "status": "active",
        "channel": "api",
        "project_id": pid,
    }


def _mk_inst(iid: str, instance: dict, pid: str) -> dict:
    return {
        "id": iid,
        "project_id": pid,
        "ontology_id": "hf14-ont",
        "object_type": OT,
        "instance": instance,
        "imported_at": _now(),
    }


def _mk_service(pid: str) -> CapabilityService:
    store = JsonlInstanceStore(pid)
    JsonStore("capabilities", pid).insert(_mk_cap(f"hf14-cap-{pid[-4:]}", pid))
    store.insert(_mk_inst(f"{pid}-main", {"supplierAlias": ALIAS, "orderCode": "M1"}, pid))
    store.insert(_mk_inst(f"{pid}-a", {"name": CANON, "attr_price": 100.0, "orderCode": "A"}, pid))
    store.insert(_mk_inst(f"{pid}-b", {"name": "北京厂", "attr_price": 200.0, "orderCode": "B"}, pid))
    return CapabilityService(pid)


def _mk_term(pid: str) -> dict:
    return dict_svc.create_term(pid, {
        "canonical": CANON,
        "object_type": OT,
        "property_id": "name",
        "synonyms": [ALIAS, "华夏"],
    })


# ---------------------------------------------------------------------------
# ① 单元：value_alias_map / normalize_dimension_value 三分支
# ---------------------------------------------------------------------------

def test_01_alias_map_structure():
    pid = f"hf14-{uuid.uuid4().hex[:8]}"
    _mk_term(pid)
    amap = dict_svc.value_alias_map(pid)
    key = (OT, "name")
    assert key in amap
    m = amap[key]
    assert m[dict_svc.normalize_text(ALIAS)] == CANON
    assert m[dict_svc.normalize_text("华夏")] == CANON
    # canonical 自身归一化形态也登记（映射到原文）
    assert m[dict_svc.normalize_text(CANON)] == CANON


def test_02_normalize_hit_and_miss():
    pid = f"hf14-{uuid.uuid4().hex[:8]}"
    _mk_term(pid)
    amap = dict_svc.value_alias_map(pid)
    # 命中：别名 → canonical
    eff, hit = dict_svc.normalize_dimension_value(amap, OT, "name", ALIAS)
    assert eff == CANON and hit == {"alias": ALIAS, "canonical": CANON}
    # 大小写/空白差异也命中（normalize_text 口径）
    eff, hit = dict_svc.normalize_dimension_value(amap, OT, "name", " 华北厂 ")
    assert eff == CANON and hit is not None
    # miss：原值透传
    eff, hit = dict_svc.normalize_dimension_value(amap, OT, "name", "北京厂")
    assert eff == "北京厂" and hit is None
    # 非字符串值不做归一化
    eff, hit = dict_svc.normalize_dimension_value(amap, OT, "name", 42)
    assert eff == 42 and hit is None


def test_03_alias_map_empty_when_no_synonyms():
    pid = f"hf14-{uuid.uuid4().hex[:8]}"
    # 只有 canonical 无 synonyms 的词条不进映射表
    dict_svc.create_term(pid, {"canonical": "某术语", "object_type": OT, "property_id": "name"})
    assert dict_svc.value_alias_map(pid) == {}
    # 空字典项目 → 空表
    assert dict_svc.value_alias_map(f"hf14-empty-{uuid.uuid4().hex[:6]}") == {}


# ---------------------------------------------------------------------------
# ① 集成：执行引擎 lookup 归一化（三分支 + trace 留痕）
# ---------------------------------------------------------------------------

def _exec_main(pid: str) -> dict:
    svc = _mk_service(pid)
    cap_id = f"hf14-cap-{pid[-4:]}"
    return svc.execute(cap_id, f"{pid}-main", channel="api", trigger_source="manual")


def test_04_empty_dict_lookup_not_found():
    """空字典：别名值 miss → LOOKUP_NOT_FOUND，行为与字典接入前完全一致（验收 4）。"""
    pid = f"hf14-{uuid.uuid4().hex[:8]}"
    res = _exec_main(pid)
    assert res["status"] == "error"
    assert res["error_code"] == "LOOKUP_NOT_FOUND"
    # trace 无归一化标记
    assert all("dims_normalized" not in lk for lk in res["trace"]["lookups"])


def test_05_alias_hit_via_dict():
    """有字典：别名命中 → 用 canonical 匹配成功；trace 留痕归一化（验收 1）。"""
    pid = f"hf14-{uuid.uuid4().hex[:8]}"
    _mk_term(pid)
    res = _exec_main(pid)
    assert res["status"] == "success", res
    assert res["value"] == 100.0
    hits = [lk.get("dims_normalized") for lk in res["trace"]["lookups"] if lk.get("dims_normalized")]
    assert hits == [{"name": {"alias": ALIAS, "canonical": CANON}}]
    # trace.dims 保持提交原值（不改动既有字段语义）
    assert res["trace"]["lookups"][0]["dims"]["name"] == ALIAS


def test_06_no_dict_change_no_version_bump():
    """验收 2：字典变更不产生新的本体/能力版本——词条增删后重执行即时生效，能力 version 不变。"""
    pid = f"hf14-{uuid.uuid4().hex[:8]}"
    svc = _mk_service(pid)
    cap_id = f"hf14-cap-{pid[-4:]}"
    # 无字典 → 失败
    res = svc.execute(cap_id, f"{pid}-main", channel="api", trigger_source="manual")
    assert res["status"] == "error"
    # 加词条 → 即时命中（无任何版本/发布动作；同一 service 实例，映射表每次执行重建）
    _mk_term(pid)
    res2 = svc.execute(cap_id, f"{pid}-main", channel="api", trigger_source="manual")
    assert res2["status"] == "success" and res2["value"] == 100.0
    # 能力记录 version 未变
    rec = JsonStore("capabilities", pid).get(f"hf14-cap-{pid[-4:]}")
    assert rec["version"] == "0.1.0"


def test_07_miss_passthrough_exact_value():
    """未命中的原值照常精确匹配（字典不干扰既有精确命中）。"""
    pid = f"hf14-{uuid.uuid4().hex[:8]}"
    _mk_term(pid)
    svc = _mk_service(pid)
    cap_id = f"hf14-cap-{pid[-4:]}"
    # 主实例别名换成池内另一条的精确 name（非字典别名）→ 原样匹配 B
    JsonlInstanceStore(pid).update(f"{pid}-main",
                                   {"instance": {"supplierAlias": "北京厂", "orderCode": "M1"}})
    res = svc.execute(cap_id, f"{pid}-main", channel="api", trigger_source="manual")
    assert res["status"] == "success" and res["value"] == 200.0
    assert all("dims_normalized" not in lk for lk in res["trace"]["lookups"])


# ---------------------------------------------------------------------------
# ② 映射模板：upsert / 编辑 / 删除 / 端点信封
# ---------------------------------------------------------------------------

def test_08_template_upsert_and_use_count():
    pid = f"hf14-{uuid.uuid4().hex[:8]}"
    fm = {"供应商名称": "name", "单价": "attr_price"}
    t1 = dict_svc.upsert_mapping_template(pid, "ont1", OT, "维保报价.xlsx", fm)
    assert t1 and t1["field_map"] == fm and t1["use_count"] == 0
    # 同 (ontology, object_type, source_ref) 再 approve → 更新而非新建，use_count +1
    t2 = dict_svc.upsert_mapping_template(pid, "ont1", OT, "维保报价.xlsx",
                                          {"供应商名称": "name"})
    assert t2["id"] == t1["id"]
    assert t2["use_count"] == 1
    assert list(t2["field_map"].keys()) == ["供应商名称"]
    # 不同 source_ref → 新模板
    t3 = dict_svc.upsert_mapping_template(pid, "ont1", OT, "维保报价-v2.xlsx", fm)
    assert t3["id"] != t1["id"]
    assert len(dict_svc.list_mapping_templates(pid)) == 2
    # 空 field_map → 不落模板
    assert dict_svc.upsert_mapping_template(pid, "ont1", OT, "empty.xlsx", {}) is None


def test_09_template_update_and_delete():
    pid = f"hf14-{uuid.uuid4().hex[:8]}"
    t = dict_svc.upsert_mapping_template(pid, "ont1", OT, "s.xlsx", {"a": "attr_a"})
    upd = dict_svc.update_mapping_template(pid, t["id"], {"field_map": {"a": "attr_a", "b": "attr_b"}})
    assert upd["field_map"] == {"a": "attr_a", "b": "attr_b"}
    # 空 field_map 拒绝
    import pytest as _pytest
    from core.responses import ApiError
    with _pytest.raises(ApiError):
        dict_svc.update_mapping_template(pid, t["id"], {"field_map": {}})
    assert dict_svc.delete_mapping_template(pid, t["id"]) is True
    assert dict_svc.list_mapping_templates(pid) == []


def test_10_template_endpoint_envelope():
    """端点信封：GET /api/ingest/mapping-templates 返回 {success, data:{items}}（结构化非裸数组）。"""
    pid = f"hf14-{uuid.uuid4().hex[:8]}"
    dict_svc.upsert_mapping_template(pid, "ont1", OT, "s.xlsx", {"a": "attr_a"})
    from starlette.testclient import TestClient
    from main import app
    client = TestClient(app)
    r = client.get("/api/ingest/mapping-templates", params={"project_id": pid})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body.get("success") is True
    items = body["data"]["items"]
    assert isinstance(items, list) and len(items) == 1
    assert items[0]["field_map"] == {"a": "attr_a"}
    # 删除端点
    r2 = client.delete(f"/api/ingest/mapping-templates/{items[0]['id']}", params={"project_id": pid})
    assert r2.status_code == 200
    assert not dict_svc.list_mapping_templates(pid)
