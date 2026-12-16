"""完整模型包导出/导入 + TTL 互通导入测试（2026-11-23 新功能）。"""
import json
import os
import sys
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fastapi.testclient import TestClient  # noqa: E402

from main import app  # noqa: E402
from modeling_translator import translate_to_turtle  # noqa: E402
from modeling_translator.turtle_parser import parse_turtle_to_ontology  # noqa: E402
from core.storage import JsonStore  # noqa: E402

client = TestClient(app)

RICH = {
    "name": "导入导出测试本体",
    "modeling_type": "manual",
    "objects": [
        {"id": "obj_device",
         "name": "设备",
         "description": "设备对象",
         "business_definition": "被管理的物理设备对象，包含属性与关系",
         "stable_key": "attr_code",
         "attributes": [
             {"id": "attr_code", "name": "编码", "data_type": "string", "required": True,
              "constraints": {"min_length": 2, "max_length": 32}},
             {"id": "attr_weight", "name": "重量", "data_type": "float", "required": False,
              "constraints": {"minimum": 0.0, "maximum": 1000.0}},
             {"id": "attr_level", "name": "等级", "data_type": "integer", "required": False,
              "constraints": {"enum": [1, 2, 3]}},
             {"id": "attr_serial", "name": "序列号", "data_type": "string", "required": False,
              "constraints": {"pattern": "^[A-Z]{2}-[0-9]{4}$"}},
         ],
         "relations": [
             {"id": "rel_owner", "name": "归属", "target_object": "obj_site",
              "cardinality": "many_to_one", "inverse_name": "持有设备"},
         ]},
        {"id": "obj_site",
         "name": "站点",
         "business_definition": "设备所在的物理站点",
         "attributes": [
             {"id": "attr_site_name", "name": "站点名", "data_type": "string", "required": True,
              "constraints": {}},
         ],
         "relations": []},
    ],
    "constraints": [
        {"id": "cst_dev_unique", "name": "设备编码唯一", "scope": "obj_device",
         "rule": "unique", "params": {"attributes": ["attr_code", "attr_serial"]}},
    ],
}


def _mk_ontology():
    r = client.post("/api/ontologies", json=RICH)
    assert r.status_code == 201, r.text
    return r.json()["data"]


# ---------------------------------------------------------------------------
# 1) TTL round-trip（translate_to_turtle → parse_turtle_to_ontology）
# ---------------------------------------------------------------------------
def test_ttl_round_trip_restores_model():
    m = parse_turtle_to_ontology(translate_to_turtle(RICH))
    assert len(m["objects"]) == 2
    by_id = {o["id"]: o for o in m["objects"]}
    dev = by_id["obj_device"]
    assert dev.get("parent") is None
    assert dev["name"] == "设备"
    assert dev.get("description") == "设备对象"
    # business_definition / cardinality / stable_key 不编码进 TTL：属 bundle 保真、TTL 通道回退的丢失项
    # 属性还原
    attrs = {a["id"]: a for a in dev["attributes"]}
    assert set(attrs) == {"attr_code", "attr_weight", "attr_level", "attr_serial"}
    assert attrs["attr_code"]["required"] is True
    assert attrs["attr_code"]["data_type"] == "string"
    assert attrs["attr_code"]["constraints"]["min_length"] == 2
    assert attrs["attr_code"]["constraints"]["max_length"] == 32
    assert attrs["attr_weight"]["data_type"] == "float"
    assert attrs["attr_weight"]["constraints"]["minimum"] == 0.0
    assert attrs["attr_weight"]["constraints"]["maximum"] == 1000.0
    assert attrs["attr_level"]["data_type"] == "integer"
    assert attrs["attr_level"]["constraints"]["enum"] == [1, 2, 3]
    assert attrs["attr_serial"]["constraints"]["pattern"] == "^[A-Z]{2}-[0-9]{4}$"
    # 关系还原（inverse；cardinality 回退默认 many_to_one —— TTL 未编码）
    rels = {r["id"]: r for r in dev["relations"]}
    assert rels["rel_owner"]["target_object"] == "obj_site"
    assert rels["rel_owner"]["inverse_name"] == "持有设备"
    assert rels["rel_owner"]["cardinality"] == "many_to_one"
    # unique 约束还原
    uniq = [c for c in m["constraints"] if c["rule"] == "unique" and c["scope"] == "obj_device"]
    assert len(uniq) == 1
    assert uniq[0]["params"]["attributes"] == ["attr_code", "attr_serial"]
    # 无解析警告（自生成 TTL 应完整还原）
    assert m["warnings"] == []


def test_ttl_round_trip_parent_and_site():
    m = parse_turtle_to_ontology(translate_to_turtle(RICH))
    site = next(o for o in m["objects"] if o["id"] == "obj_site")
    assert site["name"] == "站点"
    attrs = {a["id"]: a for a in site["attributes"]}
    assert attrs["attr_site_name"]["required"] is True


# ---------------------------------------------------------------------------
# 2) API：TTL 导入（import-ttl）
# ---------------------------------------------------------------------------
def test_api_import_ttl_creates_draft():
    oid = _mk_ontology()["id"]
    ttl = client.post(f"/api/ontologies/{oid}/export").json()["data"]["content"]
    r = client.post("/api/ontologies/import-ttl",
                    files={"file": ("roundtrip.ttl", ttl.encode("utf-8"), "text/turtle")})
    assert r.status_code == 201, r.text
    data = r.json()["data"]
    assert data["name"] == "roundtrip"
    assert data["status"] == "draft"
    assert data["warnings"] == []
    by_id = {o["id"]: o for o in data["objects"]}
    assert set(by_id) == {"obj_device", "obj_site"}
    attrs = {a["id"]: a for a in by_id["obj_device"]["attributes"]}
    assert attrs["attr_code"]["required"] is True
    assert attrs["attr_level"]["constraints"]["enum"] == [1, 2, 3]
    # 新建为独立记录（id 不同）
    assert data["id"] != oid
    # TTL 校验还原出的模型必须过业务层校验（validate 通过）
    v = client.post(f"/api/ontologies/{data['id']}/validate")
    assert v.status_code == 200 and v.json()["data"]["valid"] is True, v.text


def test_api_import_ttl_rejects_garbage():
    r = client.post("/api/ontologies/import-ttl",
                    files={"file": ("bad.ttl", b"this is not turtle at all <<<", "text/turtle")})
    assert r.status_code == 422
    r2 = client.post("/api/ontologies/import-ttl",
                     files={"file": ("empty.ttl", b"@prefix a: <http://x/> .\n", "text/turtle")})
    assert r2.status_code == 422


# ---------------------------------------------------------------------------
# 3) API：完整模型包（export-bundle / import-bundle）
# ---------------------------------------------------------------------------
def test_api_bundle_round_trip():
    oid = _mk_ontology()["id"]
    # 关联能力 + 字典词条（导出应包含）
    cap_name = "cap_exp_" + uuid.uuid4().hex[:8]
    cr = client.post("/api/capabilities", json={
        "name": cap_name, "display_name": "导出测试能力", "kind": "derive",
        "implementation": "expression", "ontology_id": oid, "object_type": "obj_device",
        "expression": "this.attr_weight * 2", "output_attribute": "attr_weight",
    })
    assert cr.status_code == 201, cr.text
    term_canonical = "设备编码" + uuid.uuid4().hex[:6]
    tr = client.post("/api/dictionary/terms", json={
        "canonical": term_canonical, "object_type": "obj_device", "property_id": "attr_code",
        "synonyms": ["编号"], "system_bindings": {},
    })
    assert tr.status_code == 201, tr.text

    # 导出
    r = client.post(f"/api/ontologies/{oid}/export-bundle")
    assert r.status_code == 200, r.text
    payload = r.json()["data"]
    assert payload["format"] == "model-bundle"
    assert payload["filename"].endswith(".modelbundle.json")
    bundle = json.loads(payload["content"])
    assert bundle["format"] == "ontology-platform-model-bundle"
    assert bundle["ontology"]["name"] == RICH["name"]
    assert len(bundle["ontology"]["objects"]) == 2
    assert "owl:Class" in bundle["ttl"]
    assert any(t["canonical"] == term_canonical for t in bundle["dictionaryTerms"])
    assert any(c["name"] == cap_name for c in bundle["capabilities"])

    # 导入（其他地方复现）→ 新本体 + 字典/能力迁移
    r2 = client.post("/api/ontologies/import-bundle",
                     files={"file": (payload["filename"], payload["content"].encode("utf-8"),
                                     "application/json")})
    assert r2.status_code == 201, r2.text
    data = r2.json()["data"]
    assert data["ontology"]["id"] != oid
    assert data["ontology"]["status"] == "draft"
    # 保真复现：对象/属性/关系/约束逐项一致
    src = {o["id"]: o for o in bundle["ontology"]["objects"]}
    dst = {o["id"]: o for o in data["ontology"]["objects"]}
    assert set(src) == set(dst)
    for k in src:
        assert src[k]["attributes"] == dst[k]["attributes"], f"attributes differ for {k}"
        for sr, dr in zip(src[k]["relations"], dst[k]["relations"]):
            assert sr["cardinality"] == dr["cardinality"]  # bundle 保真（TTL 通道会丢）
    assert data["ontology"]["constraints"] == bundle["ontology"]["constraints"]
    # 同项目 round-trip：canonical 已存在 → 计入 skipped（跨项目导入则为 imported）
    assert data["imported"]["dictionaryTerms"] + data["skipped"]["dictionaryTerms"] >= 1
    assert data["imported"]["capabilities"] == 1
    # 能力指向新本体；同项目 round-trip 时原名已被源能力占用 → 自动改名（_2）导入
    assert data["renamedCapabilities"] >= 1
    caps = JsonStore("capabilities", "default").all()
    moved = [c for c in caps if c.get("name") in (cap_name, f"{cap_name}_2")
             and c.get("ontology_id") == data["ontology"]["id"]]
    assert len(moved) == 1


def test_api_import_bundle_rejects_ttl():
    r = client.post("/api/ontologies/import-bundle",
                    files={"file": ("x.json", json.dumps({"format": "other"}).encode(), "application/json")})
    assert r.status_code == 422
    r2 = client.post("/api/ontologies/import-bundle",
                     files={"file": ("x.json", b"not json", "application/json")})
    assert r2.status_code == 422


def test_api_import_bundle_capability_name_conflict_suffix():
    oid = _mk_ontology()["id"]
    cap_name = "cap_conflict_" + uuid.uuid4().hex[:8]
    cr = client.post("/api/capabilities", json={
        "name": cap_name, "display_name": "冲突测试", "kind": "derive",
        "implementation": "expression", "ontology_id": oid, "object_type": "obj_device",
        "expression": "this.attr_code", "output_attribute": "attr_code",
    })
    assert cr.status_code == 201, cr.text
    bundle = json.loads(client.post(f"/api/ontologies/{oid}/export-bundle").json()["data"]["content"])
    # 连续导入两次 → 第二次能力名冲突应自动改名而非失败
    outs = []
    for _ in range(2):
        r = client.post("/api/ontologies/import-bundle",
                        files={"file": ("b.json", json.dumps(bundle).encode(), "application/json")})
        assert r.status_code == 201, r.text
        outs.append(r.json()["data"])
    names = {c["name"] for c in JsonStore("capabilities", "default").all()}
    assert cap_name in names
    assert f"{cap_name}_2" in names
    assert outs[1]["renamedCapabilities"] >= 1
