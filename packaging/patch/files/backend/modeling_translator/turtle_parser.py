"""TTL → 业务层模型反向解析（互通通道）。

定位（与 translate_to_turtle 配套）：
- 对本平台导出的 OWL2-RL + SHACL TTL：可完整 round-trip 还原对象/属性/关系与
  约束（required/minLength/maxLength/pattern/minimum/maximum/enum/uniqueKey）。
- 对第三方标准 OWL TTL（owl:Class / owl:DatatypeProperty / owl:ObjectProperty）：
  尽力解析（best-effort）；TTL 未编码的业务层字段（cardinality、stable_key、
  business_definition、namespace）按平台默认值回退，并在 warnings 中说明。

导出保真通道请用完整模型包（POST /api/ontologies/{id}/export-bundle，含本体
JSON 全字段 + TTL + 数据字典 + 能力 + 命名空间），TTL 仅作跨工具互通用。
"""
from __future__ import annotations

from typing import Any

from rdflib import OWL, RDF, RDFS, SH, BNode, Graph, URIRef

from logging_setup import get_logger

logger = get_logger("modeling_translator.parser")

XSD_TO_TYPE = {
    "http://www.w3.org/2001/XMLSchema#string": "string",
    "http://www.w3.org/2001/XMLSchema#integer": "integer",
    "http://www.w3.org/2001/XMLSchema#float": "float",
    "http://www.w3.org/2001/XMLSchema#double": "float",
    "http://www.w3.org/2001/XMLSchema#decimal": "float",
    "http://www.w3.org/2001/XMLSchema#boolean": "boolean",
    "http://www.w3.org/2001/XMLSchema#date": "date",
    "http://www.w3.org/2001/XMLSchema#dateTime": "datetime",
}

# 业务层轻量门（与 translator 的 DATA_TYPES 一致）
KNOWN_TYPES = {"string", "integer", "float", "boolean", "date", "datetime"}


def _local(uri: URIRef) -> str:
    """URI → local name（与 _local 反向对应：翻译时 BASE + _local(id)）。"""
    s = str(uri)
    if "#" in s:
        s = s.rsplit("#", 1)[-1]
    elif "/" in s:
        s = s.rsplit("/", 1)[-1]
    return s


def _rdf_list_items(g: Graph, head: Any) -> list[Any]:
    """展开 RDF list（sh:in / sh:uniqueKey / sh:or）。防环：节点访问上限。"""
    items: list[Any] = []
    node = head
    seen: set[str] = set()
    while node is not None and node != RDF.nil:
        key = str(node)
        if key in seen:
            break  # 环防御
        seen.add(key)
        first = g.value(node, RDF.first)
        if first is not None:
            items.append(first)
        node = g.value(node, RDF.rest)
    return items


def _literal_value(lit: Any, data_type: str = "string") -> Any:
    """sh:in 枚举项 → 业务值（integer/float 数值化，与 DataItemType 匹配规则一致）。"""
    if isinstance(lit, BNode):
        return None
    if data_type in ("integer", "float"):
        try:
            v = float(str(lit))
            return int(v) if data_type == "integer" else v
        except (TypeError, ValueError):
            return str(lit)
    return str(lit)


def parse_turtle_to_ontology(ttl: str) -> dict[str, Any]:
    """解析 TTL → OntologyCreate 形状 dict（含 warnings）。

    返回：{"name": str, "description": str|None, "objects": [...],
           "constraints": [...], "functions": [], "warnings": [...]}
    name 由调用方指定（文件名），此处仅提供 description 建议。
    """
    g = Graph()
    g.parse(data=ttl, format="turtle")
    warnings: list[str] = []

    # ---- 1) 收集 owl:Class（排除 BNode / owl:Thing / 系统命名空间杂项）----
    class_uris = {
        s for s, _, _ in g.triples((None, RDF.type, OWL.Class))
        if not isinstance(s, BNode) and str(s) != str(OWL.Thing)
    }

    # ---- 2) 属性按 domain 分桶（DatatypeProperty / ObjectProperty）----
    attr_props: dict[URIRef, list[URIRef]] = {}
    rel_props: dict[URIRef, list[URIRef]] = {}
    for p in {s for s, _, _ in g.triples((None, RDF.type, OWL.DatatypeProperty))}:
        for dom in g.objects(p, RDFS.domain):
            if dom in class_uris:
                attr_props.setdefault(dom, []).append(p)
    # inverse 属性（生成端 rel_ownerInv 形态）不是独立业务关系，先排除
    inverse_props: set[URIRef] = {o for _, _, o in g.triples((None, OWL.inverseOf, None))}
    for p in {s for s, _, _ in g.triples((None, RDF.type, OWL.ObjectProperty))} - inverse_props:
        for dom in g.objects(p, RDFS.domain):
            if dom in class_uris:
                rel_props.setdefault(dom, []).append(p)

    # id 去重（不同命名空间同 local name 时加后缀）
    used_ids: set[str] = set()

    def _unique_id(base: str) -> str:
        cand = base or "x"
        i = 2
        while cand in used_ids:
            cand = f"{base}_{i}"
            i += 1
        used_ids.add(cand)
        return cand

    obj_by_uri: dict[URIRef, str] = {}
    objects: list[dict[str, Any]] = []
    for cls in sorted(class_uris, key=lambda u: _local(u)):
        obj_id = _unique_id(_local(cls))
        obj_by_uri[cls] = obj_id
        label = g.value(cls, RDFS.label)
        comment = g.value(cls, RDFS.comment)
        obj: dict[str, Any] = {
            "id": obj_id,
            "name": str(label) if label is not None else obj_id,
            "attributes": [],
            "relations": [],
        }
        if comment is not None:
            obj["description"] = str(comment)
        # parent（subClassOf 指向已收录类时还原；否则忽略）
        for sup in g.objects(cls, RDFS.subClassOf):
            if sup in class_uris and sup != OWL.Thing and not isinstance(sup, BNode):
                obj["parent"] = _local(sup)
                break
        objects.append(obj)

    # ---- 3) 属性 / 关系（rdfs:range 给类型，SHACL 层在 step 4 修正/补约束）----
    attr_by_prop: dict[URIRef, dict[str, Any]] = {}
    rel_by_prop: dict[URIRef, dict[str, Any]] = {}
    for cls, props in attr_props.items():
        obj = next(o for o in objects if o["id"] == obj_by_uri[cls])
        for p in props:
            label = g.value(p, RDFS.label)
            rng = g.value(p, RDFS.range)
            data_type = XSD_TO_TYPE.get(str(rng), "string") if rng is not None else "string"
            if data_type not in KNOWN_TYPES:
                warnings.append(f"属性 {_local(p)} 的 range {rng} 不受支持，回退 string")
                data_type = "string"
            attr = {
                "id": _unique_id(_local(p)),
                "name": str(label) if label is not None else _local(p),
                "data_type": data_type,
                "required": False,
                "constraints": {},
            }
            obj["attributes"].append(attr)
            attr_by_prop.setdefault(p, attr)
    for cls, props in rel_props.items():
        obj = next(o for o in objects if o["id"] == obj_by_uri[cls])
        for p in props:
            label = g.value(p, RDFS.label)
            rng = g.value(p, RDFS.range)
            rel: dict[str, Any] = {
                "id": _unique_id(_local(p)),
                "name": str(label) if label is not None else _local(p),
                "target_object": obj_by_uri.get(rng, "") if rng is not None else "",
                # TTL 未编码 cardinality（平台默认 many_to_one）；inverse 可从 owl:inverseOf 还原
                "cardinality": "many_to_one",
                "inverse_name": None,
            }
            obj["relations"].append(rel)
            rel_by_prop.setdefault(p, rel)
            # inverse
            inv = g.value(p, OWL.inverseOf)
            if inv is not None:
                inv_label = g.value(inv, RDFS.label)
                if inv_label is not None:
                    rel["inverse_name"] = str(inv_label)

    # domain 缺失的属性（第三方 TTL 常见）：无法归属对象 → 警告（inverse 属性除外）
    for kind, bucket, props in (("DatatypeProperty", attr_by_prop, OWL.DatatypeProperty),
                                ("ObjectProperty", rel_by_prop, OWL.ObjectProperty)):
        ps_all = {s for s, _, _ in g.triples((None, RDF.type, props))} - inverse_props
        for p in ps_all:
            if p not in bucket:
                warnings.append(f"{_local(p)}（owl:{kind}）缺少 rdfs:domain，已跳过")

    # ---- 4) SHACL 形状层：约束还原（required/长度/模式/区间/enum/uniqueKey）----
    constraints: list[dict[str, Any]] = []
    for ns, _, _ in g.triples((None, RDF.type, SH.NodeShape)):
        tgt = g.value(ns, SH.targetClass)
        if tgt is None or tgt not in obj_by_uri:
            continue
        obj = next(o for o in objects if o["id"] == obj_by_uri[tgt])
        attr_index = {a["id"]: a for a in obj["attributes"]}
        rel_index = {r["id"]: r for r in obj["relations"]}
        for ps in g.objects(ns, SH.property):
            path = g.value(ps, SH.path)
            if path is None:
                continue
            pid = _local(path)
            target = attr_index.get(pid) or rel_index.get(pid)
            if target is None:
                warnings.append(f"形状 {_local(ns)} 引用未声明属性 {_local(pid)}，已跳过")
                continue
            is_attr = pid in attr_index
            # datatype 修正（属性）
            dt = g.value(ps, SH.datatype)
            if is_attr and dt is not None:
                t = XSD_TO_TYPE.get(str(dt))
                if t and t in KNOWN_TYPES:
                    target["data_type"] = t
            # minCount → required
            mc = g.value(ps, SH.minCount)
            if mc is not None and is_attr:
                try:
                    if int(str(mc)) >= 1:
                        target["required"] = True
                except (TypeError, ValueError):
                    pass
            # 约束（仅属性）
            if is_attr:
                c = target.setdefault("constraints", {})
                ml = g.value(ps, SH.minLength)
                if ml is not None:
                    c["min_length"] = int(str(ml))
                xl = g.value(ps, SH.maxLength)
                if xl is not None:
                    c["max_length"] = int(str(xl))
                pat = g.value(ps, SH.pattern)
                if pat is not None:
                    c["pattern"] = str(pat)
                mn = g.value(ps, SH.minInclusive)
                if mn is not None:
                    c["minimum"] = float(str(mn))
                mx = g.value(ps, SH.maxInclusive)
                if mx is not None:
                    c["maximum"] = float(str(mx))
                in_node = g.value(ps, SH["in"])
                if in_node is not None:
                    vals = [_literal_value(v, target.get("data_type", "string"))
                            for v in _rdf_list_items(g, in_node)]
                    vals = [v for v in vals if v is not None]
                    if vals:
                        c["enum"] = vals
        # uniqueKey（平台扩展：sh:uniqueKey RDF list → 业务层 unique 约束）
        for uk in g.objects(ns, URIRef(str(SH) + "uniqueKey")):
            attrs = [_local(x) for x in _rdf_list_items(g, uk) if isinstance(x, URIRef)]
            if attrs and all(a in attr_index for a in attrs):
                constraints.append({
                    "id": _unique_id(f"cst_{obj['id']}_unique"),
                    "name": f"{obj['id']} 唯一性约束（TTL 导入还原）",
                    "scope": obj["id"],
                    "rule": "unique",
                    "params": {"attributes": attrs},
                })

    # 清理空约束容器（约束全空 → {}，与业务层 schema 默认一致）
    for o in objects:
        for a in o["attributes"]:
            if not a.get("constraints"):
                a["constraints"] = {}
    # 引用完整性兜底：关系 target_object 为空（range 缺失/指向未收录类）→ 警告并剔除（业务层校验会拒）
    obj_ids = {o["id"] for o in objects}
    for o in objects:
        keep = []
        for r in o["relations"]:
            if r.get("target_object") in obj_ids:
                keep.append(r)
            else:
                warnings.append(f"对象 {o['id']} 的关系 {r['id']} 缺少有效目标对象，已剔除")
        o["relations"] = keep
    return {
        "name": "",  # 调用方指定
        "description": None,
        "objects": objects,
        "constraints": constraints,
        "functions": [],
        "warnings": warnings,
    }
