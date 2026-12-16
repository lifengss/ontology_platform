"""RDF 同步：把本体全量图（schema + 实例）重建并写入 RDF 存储。

- Fuseki 可达：每个本体写入独立命名图 urn:ontology:{ontology_id}（先清空再载入，等效原子替换）；
- 不可达：降级本地文件 data/projects/<pid>/ontology_<oid>.ttl（同样包含实例三元组，
  与远端语义一致，sparql_query 的文件降级分支可直接查到实例）。

查询侧配套：client._sparql_remote 用 _wrap_graph_filter 把查询限定到对应命名图。
触发点：本体创建/更新/对象编辑/LLM 补全（router_ontologies）、实例审批/修改/删除
（router_ingest）、**导入审批落库（ingestion.approve，GAP-15 自动触发）**、
手动回填 POST /api/graph/{id}/rdf-sync、全量回填 scripts/sync_rdf_all.py、
**后台定期对账 consistency_loop（GAP-15：TTL 落后自动重建同步＋告警）**。
"""
from __future__ import annotations

import os
import urllib.request
from datetime import datetime

from rdflib import Graph, Literal, RDF, RDFS, URIRef

from config import get_settings
from core.instance_store import JsonlInstanceStore
from core.storage import JsonStore
from jena_adapter.client import FILE_MODE, REMOTE_MODE, _is_reachable, local_ttl_path, write_local_ttl
from logging_setup import get_logger
from modeling_translator import attr_uri, class_uri, rel_uri, translate_to_turtle, typed_literal

logger = get_logger("jena_adapter.rdf_sync")

_TIMEOUT = 30  # 秒

# 实例记录里非业务属性的字段（不作为三元组）
_RESERVED_KEYS = {"id", "_source"}


def graph_uri_for(ontology_id: str, project_id: str | None = None) -> str:
    """本体在 Fuseki 中的命名图标识（与 client.graph_uri_for 同步维护）。

    P3：项目隔离 ``urn:ontology:{pid}:{oid}``；不传 project_id → 旧格式（迁移回退）。
    """
    if project_id:
        return f"urn:ontology:{project_id}:{ontology_id}"
    return f"urn:ontology:{ontology_id}"


def build_instance_triples(ontology: dict, instances: list[dict]) -> Graph:
    """实例记录 → ABox 三元组图（稳定 URI，供 SPARQL 持久查询）。

    - 主体：http://ontology.local/inst_{记录id}
    - 类型：与 schema 一致的类 URI
    - 属性：与 schema 一致的属性 URI → 带类型字面量
    - 关系：目标值能解析到目标对象实例的 stable_key 时指向其实例主体，否则字面量
    """
    g = Graph()
    objects = {o["id"]: o for o in ontology.get("objects", []) if isinstance(o, dict) and o.get("id")}

    def subj_of(rec: dict) -> URIRef:
        return URIRef(f"http://ontology.local/inst_{rec['id']}")

    # (对象类型, stable_key 值) → 实例主体，用于关系值解析
    key_index: dict[tuple, URIRef] = {}
    for rec in instances:
        obj = objects.get(rec.get("object_type"))
        sk = obj.get("stable_key") if obj else None
        val = (rec.get("instance") or {}).get(sk) if sk else None
        if val is not None:
            key_index[(rec["object_type"], str(val))] = subj_of(rec)

    for rec in instances:
        obj = objects.get(rec.get("object_type"))
        if not obj or not rec.get("id"):
            continue
        inst = rec.get("instance") or {}
        s = subj_of(rec)
        g.add((s, RDF.type, URIRef(class_uri(obj["id"]))))
        sk_val = inst.get(obj["stable_key"]) if obj.get("stable_key") else None
        if sk_val is not None:
            g.add((s, RDFS.label, Literal(str(sk_val))))

        attr_ids = {a["id"]: a for a in obj.get("attributes", []) if isinstance(a, dict) and a.get("id")}
        rel_ids = {r["id"]: r for r in obj.get("relations", []) if isinstance(r, dict) and r.get("id")}
        for k, v in inst.items():
            if k in _RESERVED_KEYS or v is None:
                continue
            if k in attr_ids:
                g.add((s, URIRef(attr_uri(k)), typed_literal(v, attr_ids[k].get("data_type", "string"))))
            elif k in rel_ids:
                target_obj = rel_ids[k].get("target_object")
                resolved = key_index.get((target_obj, str(v))) if target_obj else None
                g.add((s, URIRef(rel_uri(k)), resolved if resolved else Literal(str(v))))
    return g


def build_full_graph(ontology: dict, instances: list[dict]) -> Graph:
    """schema 图 + 实例图（与 translate_to_turtle 同一 URI 命名空间约定）。"""
    g = Graph()
    g.parse(data=translate_to_turtle(ontology).encode("utf-8"), format="turtle")
    g += build_instance_triples(ontology, instances)
    return g


def _replace_named_graph(graph_uri: str, nt_triples: str) -> None:
    """替换指定命名图内容：清空 → INSERT DATA（N-Triples 无前缀，数据块内必然合法）。"""
    settings = get_settings()
    dataset = settings.jena_dataset
    url = f"{settings.jena_base_url.rstrip('/')}/{dataset}/update"
    # 注意：必须用 `DELETE WHERE { ... }` 标准形式。
    # Jena 5.1.0 下 `DELETE { ... } WHERE {}`（空 WHERE）不产生任何删除（no-op），
    # 会导致每次重同步只增不删、图内累积重复三元组（已实测复现）。
    update = (
        f"DELETE WHERE {{ GRAPH <{graph_uri}> {{ ?s ?p ?o . }} }} ;\n"
        f"INSERT DATA {{ GRAPH <{graph_uri}> {{\n{nt_triples.strip()}\n}} }}"
    )
    req = urllib.request.Request(
        url, data=update.encode("utf-8"), method="POST",
        headers={"Content-Type": "application/sparql-update"},
    )
    with urllib.request.urlopen(req, timeout=_TIMEOUT) as resp:
        if resp.status >= 400:
            raise RuntimeError(f"Fuseki update 失败 status={resp.status}")


def sync_ontology(project_id: str, ontology_id: str) -> dict:
    """重建本体全量图并写入 RDF 存储。返回同步摘要。

    GAP-03/GAP-15 双写：本地 TTL 文件**始终**写入（本地快路径＝默认查询/推理数据源，
    不再出现「Fuseki 在跑时本地无图、图谱滞后需手动 rdf-sync」）；Fuseki 可达时
    同步远端命名图。mode：dual（双写）/ file（仅本地，Fuseki 不可达）。
    """
    store = JsonStore("ontologies", project_id=project_id)
    rec = store.get(ontology_id)
    if not rec:
        raise ValueError(f"本体不存在: {ontology_id}")
    instances = JsonlInstanceStore(project_id=project_id).find(
        filters={"ontology_id": ontology_id}, limit=100000)
    g = build_full_graph(rec, instances)

    # 本地 TTL 始终写入（GAP-03 双写）
    local_path = write_local_ttl(ontology_id, g.serialize(format="turtle"),
                                 project_id=project_id)
    if _is_reachable():
        # P3：写入项目隔离命名图（带 pid）
        _replace_named_graph(graph_uri_for(ontology_id, project_id), g.serialize(format="nt"))
        result: dict = {"mode": "dual", "dataset": get_settings().jena_dataset,
                        "graph": graph_uri_for(ontology_id, project_id), "local_path": local_path}
        logger.info("rdf_sync dual ontology_id=%s project_id=%s triples=%d instances=%d",
                    ontology_id, project_id, len(g), len(instances))
    else:
        result = {"mode": FILE_MODE, "path": local_path}
        logger.info("rdf_sync file ontology_id=%s project_id=%s triples=%d instances=%d path=%s",
                    ontology_id, project_id, len(g), len(instances), local_path)

    result.update({
        "triples": len(g),
        "instances": len(instances),
        "objects": len([o for o in rec.get("objects", []) if isinstance(o, dict) and o.get("id")]),
    })
    return result


def sync_instance(project_id: str, ontology_id: str, instance_id: str,
                  deleted: bool = False) -> dict:
    """HF-02：单实例增量 RDF 同步（按稳定 subject URI 删除后重插）。

    - Fuseki 可达：只更新该实例的三元组，避免 2297 实例全量重建（实测 6~7s/次）。
    - 文件降级：Turtle 单文件无法按 subject 局部改写，回退到该本体的全量重写，
      保证正确性优先；调用方可用 defer_rdf_sync 在批次末尾做一次全量同步。
    """
    store = JsonStore("ontologies", project_id=project_id)
    rec = store.get(ontology_id)
    if not rec:
        raise ValueError(f"本体不存在: {ontology_id}")
    subject = f"http://ontology.local/inst_{instance_id}"
    graph_uri = graph_uri_for(ontology_id, project_id)  # P3：项目隔离命名图

    if not _is_reachable():
        result = sync_ontology(project_id, ontology_id)
        result.update({"incremental": False, "fallback": "file_mode_full_rewrite",
                       "instance_id": instance_id})
        return result

    delete = f"DELETE WHERE {{ GRAPH <{graph_uri}> {{ <{subject}> ?p ?o . }} }}"
    insert = ""
    if not deleted:
        inst_rec = JsonlInstanceStore(project_id=project_id).get(instance_id)
        if inst_rec:
            triples = build_instance_triples(rec, [inst_rec]).serialize(format="nt").strip()
            if triples:
                insert = f" ;\nINSERT DATA {{ GRAPH <{graph_uri}> {{\n{triples}\n}} }}"
    update = delete + insert
    settings = get_settings()
    url = f"{settings.jena_base_url.rstrip('/')}/{settings.jena_dataset}/update"
    req = urllib.request.Request(
        url, data=update.encode("utf-8"), method="POST",
        headers={"Content-Type": "application/sparql-update"},
    )
    with urllib.request.urlopen(req, timeout=_TIMEOUT) as resp:
        if resp.status >= 400:
            raise RuntimeError(f"Fuseki 增量更新失败 status={resp.status}")
    logger.info("rdf_sync incremental ontology_id=%s instance_id=%s deleted=%s",
                ontology_id, instance_id, deleted)
    return {
        "mode": REMOTE_MODE, "graph": graph_uri, "instance_id": instance_id,
        "incremental": True, "deleted": deleted,
    }


def delete_ontology(project_id: str, ontology_id: str) -> dict:
    """删除本体在 RDF 存储中的全量图（本体删除时调用，防止残留幽灵三元组）。

    - Fuseki 可达：清空对应命名图；
    - 不可达：删除本地 data/projects/<pid>/ontology_<oid>.ttl。
    """
    if _is_reachable():
        # P3：新（带 pid）＋旧（迁移期残留）两个命名图都清空，防止幽灵三元组
        settings = get_settings()
        url = f"{settings.jena_base_url.rstrip('/')}/{settings.jena_dataset}/update"
        new_uri = graph_uri_for(ontology_id, project_id)
        old_uri = graph_uri_for(ontology_id)
        update = (f"DELETE WHERE {{ GRAPH <{new_uri}> {{ ?s ?p ?o . }} }} ;\n"
                  f"DELETE WHERE {{ GRAPH <{old_uri}> {{ ?s ?p ?o . }} }}")
        req = urllib.request.Request(
            url, data=update.encode("utf-8"), method="POST",
            headers={"Content-Type": "application/sparql-update"},
        )
        with urllib.request.urlopen(req, timeout=_TIMEOUT) as resp:
            if resp.status >= 400:
                raise RuntimeError(f"Fuseki update 失败 status={resp.status}")
        result: dict = {"mode": REMOTE_MODE, "graph": new_uri}
    else:
        settings = get_settings()
        base = os.path.join(settings.data_dir, "projects", project_id) if project_id else settings.data_dir
        path = os.path.join(base, f"ontology_{ontology_id}.ttl")
        removed = False
        if os.path.exists(path):
            os.remove(path)
            removed = True
        result = {"mode": FILE_MODE, "path": path, "removed": removed}
    logger.info("rdf_sync delete ontology_id=%s project_id=%s mode=%s",
                ontology_id, project_id, result.get("mode"))
    return result


def sync_all_projects(project_id: str | None = None) -> list[dict]:
    """全量回填：指定（或全部）项目下所有本体重建并写入。单条失败不中断。"""
    settings = get_settings()
    projects_dir = os.path.join(settings.data_dir, "projects")
    if project_id:
        pids = [project_id]
    elif os.path.isdir(projects_dir):
        pids = sorted(d for d in os.listdir(projects_dir)
                      if os.path.isdir(os.path.join(projects_dir, d)))
    else:
        pids = []

    results = []
    for pid in pids:
        for rec in JsonStore("ontologies", project_id=pid).all():
            item = {"project_id": pid, "ontology_id": rec.get("id"), "name": rec.get("name")}
            try:
                item.update(sync_ontology(pid, rec["id"]))
            except Exception as e:  # noqa: BLE001 - 回填需逐条容错
                item["error"] = str(e)
                logger.warning("rdf_sync 回填失败 project_id=%s ontology_id=%s: %s",
                               pid, rec.get("id"), e)
            results.append(item)
    return results


# ---- GAP-15：一致性对账（本地 TTL 落后于模型/实例数据 → 自动重建同步＋告警） ----

def _parse_iso_ts(value: str | None) -> float:
    """ISO 时间串 → unix 时间戳；解析失败返回 0（不参与漂移判定）。"""
    if not value:
        return 0.0
    try:
        return datetime.fromisoformat(value).timestamp()
    except (ValueError, TypeError):
        return 0.0


def check_consistency(project_id: str, ontology_id: str) -> dict:
    """本地 TTL 与模型/实例数据的轻量对账（mtime 对比，无图查询，O(对象数)）。

    - data_mtime = max(本体 updated_at, 本体各对象实例文件 mtime)；
    - stale = TTL 落后于数据超过 1s 容差（同秒内连续写入判稳）。
    stale=True 时应触发 sync_ontology 重建（后台对账循环自动执行）。
    """
    rec = JsonStore("ontologies", project_id=project_id).get(ontology_id)
    if not rec:
        raise ValueError(f"本体不存在: {ontology_id}")
    ttl = local_ttl_path(ontology_id, project_id)
    ttl_mtime = os.path.getmtime(ttl) if os.path.exists(ttl) else 0.0
    data_mtime = max(_parse_iso_ts(rec.get("updated_at")), ttl_mtime)
    obj_ids = [o.get("id") for o in rec.get("objects", []) if isinstance(o, dict) and o.get("id")]
    inst_dir = os.path.join(get_settings().data_dir, "projects", project_id, "instances")
    for oid in obj_ids:
        p = os.path.join(inst_dir, f"{oid}.jsonl")
        if os.path.exists(p):
            try:
                data_mtime = max(data_mtime, os.path.getmtime(p))
            except OSError:
                pass
    _TOL = 1.0
    stale = ttl_mtime + _TOL < data_mtime
    return {
        "ontology_id": ontology_id,
        "project_id": project_id,
        "ttl_path": ttl,
        "ttl_exists": ttl_mtime > 0,
        "data_mtime": data_mtime,
        "stale": stale,
        "drift_seconds": round(max(0.0, data_mtime - ttl_mtime), 3),
    }


def _reconcile_once() -> list[dict]:
    """对账一轮：全部 active 项目 × 本体，漂移即自动 sync（告警日志）。单条失败不中断。"""
    from core.project_store import ProjectStore

    results: list[dict] = []
    try:
        projects = ProjectStore().list()
    except Exception as e:  # noqa: BLE001
        logger.warning("RDF 对账读取项目列表失败: %s", e)
        return results
    for proj in projects:
        pid = proj.get("id")
        if not pid or (proj.get("status") or "active") == "archived":
            continue
        try:
            records = JsonStore("ontologies", project_id=pid).all()
        except Exception as e:  # noqa: BLE001
            logger.warning("RDF 对账读取本体失败 project=%s: %s", pid, e)
            continue
        for rec in records:
            oid = rec.get("id")
            if not oid:
                continue
            try:
                info = check_consistency(pid, oid)
                if info.get("stale"):
                    logger.warning("RDF 一致性漂移，自动重建同步 ontology_id=%s project=%s drift=%.1fs",
                                   oid, pid, info["drift_seconds"])
                    sync_ontology(pid, oid)
                    info["repaired"] = True
                results.append(info)
            except Exception as e:  # noqa: BLE001
                logger.warning("RDF 对账失败 ontology_id=%s project=%s: %s", oid, pid, e)
    return results


def consistency_loop(interval: int = 300) -> None:
    """GAP-15 后台对账循环（daemon 线程，interval<=0 时调用方不应启动）。"""
    import time

    while True:
        time.sleep(max(1, interval))
        try:
            _reconcile_once()
        except Exception as e:  # noqa: BLE001
            logger.warning("RDF 对账循环异常: %s", e)
