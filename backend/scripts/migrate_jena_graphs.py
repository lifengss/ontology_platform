"""P3 存储加固：Jena 命名图项目隔离迁移（停写窗口执行）。

旧格式 ``urn:ontology:{oid}`` → 新格式 ``urn:ontology:{pid}:{oid}``。

用法（在停写窗口内，先停后端或暂停 rdf-sync 对账循环）::

    python scripts/migrate_jena_graphs.py                # 干跑：只报告
    python scripts/migrate_jena_graphs.py --apply        # 实际迁移（旧图保留）
    python scripts/migrate_jena_graphs.py --apply --cleanup   # 迁移并清空旧图

说明：
- 逐项目/逐本体：旧图有数据且新图为空 → 原生 SPARQL UPDATE 拷贝（INSERT..WHERE）→ 校验三元组数；
- 新图已有数据（新代码已写过）→ 跳过该本体（以新图为准）；
- 迁移完成后建议触发一次全量 rdf-sync（scripts/sync_rdf_all.py）确保新图为最新数据；
- 查询侧双读窗口：新图空时自动回退旧图（client._resolve_graph_dual_read），
  故确认全部项目迁移完成前不可清空旧图（--cleanup 慎用）。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from config import get_settings  # noqa: E402
from core.storage import JsonStore  # noqa: E402
from jena_adapter.client import graph_uri_for  # noqa: E402

_TIMEOUT = 60


def _fuseki_query(query: str) -> dict:
    settings = get_settings()
    dataset = getattr(settings, "jena_dataset", "ontology") or "ontology"
    url = f"{settings.jena_base_url.rstrip('/')}/{dataset}/query"
    data = urllib.parse.urlencode({"query": query}).encode("utf-8")
    req = urllib.request.Request(url, data=data,
                                 headers={"Accept": "application/sparql-results+json"}, method="POST")  # noqa: S310
    with urllib.request.urlopen(req, timeout=_TIMEOUT) as resp:  # noqa: S310
        return json.loads(resp.read().decode("utf-8"))


def _fuseki_update(update: str) -> None:
    settings = get_settings()
    dataset = getattr(settings, "jena_dataset", "ontology") or "ontology"
    url = f"{settings.jena_base_url.rstrip('/')}/{dataset}/update"
    req = urllib.request.Request(url, data=update.encode("utf-8"), method="POST",
                                 headers={"Content-Type": "application/sparql-update"})
    with urllib.request.urlopen(req, timeout=_TIMEOUT) as resp:  # noqa: S310
        if resp.status >= 400:
            raise RuntimeError(f"Fuseki update 失败 status={resp.status}")


def _count(uri: str) -> int:
    res = _fuseki_query(f"SELECT (COUNT(?s) AS ?c) WHERE {{ GRAPH <{uri}> {{ ?s ?p ?o . }} }}")
    try:
        return int(res["results"]["bindings"][0]["c"]["value"])
    except (KeyError, IndexError, ValueError):
        return 0


def _migrate_one(pid: str, oid: str, apply: bool, cleanup: bool) -> dict:
    new_uri = graph_uri_for(oid, pid)
    old_uri = graph_uri_for(oid)
    old_n, new_n = _count(old_uri), _count(new_uri)
    item = {"project": pid, "ontology": oid, "old": old_n, "new": new_n}
    if old_n == 0:
        item["action"] = "skip-empty-old"
        return item
    if new_n > 0:
        item["action"] = "skip-new-exists"
        if cleanup and apply:
            _fuseki_update(f"DELETE WHERE {{ GRAPH <{old_uri}> {{ ?s ?p ?o . }} }}")
            item["cleanup"] = True
        return item
    if apply:
        # 原生 SPARQL UPDATE 拷贝（同一数据集内，语义保真）
        _fuseki_update(
            f"INSERT {{ GRAPH <{new_uri}> {{ ?s ?p ?o . }} }} "
            f"WHERE {{ GRAPH <{old_uri}> {{ ?s ?p ?o . }} }}"
        )
        new_after = _count(new_uri)
        item["action"] = "migrated"
        item["verified"] = new_after >= old_n
        item["new_after"] = new_after
        if cleanup and new_after >= old_n:
            _fuseki_update(f"DELETE WHERE {{ GRAPH <{old_uri}> {{ ?s ?p ?o . }} }}")
            item["cleanup"] = True
    else:
        item["action"] = "dry-run"
    return item


def main() -> None:
    ap = argparse.ArgumentParser(description="Jena 命名图项目隔离迁移")
    ap.add_argument("--apply", action="store_true", help="实际执行（默认干跑）")
    ap.add_argument("--cleanup", action="store_true",
                    help="迁移成功（校验通过）后清空旧图——确认全部项目迁移完成后再用")
    args = ap.parse_args()
    settings = get_settings()
    projects_dir = os.path.join(settings.data_dir, "projects")
    pids = sorted(d for d in os.listdir(projects_dir)
                  if os.path.isdir(os.path.join(projects_dir, d))) \
        if os.path.isdir(projects_dir) else []
    items = []
    for pid in pids:
        for rec in JsonStore("ontologies", project_id=pid).all():
            oid = rec.get("id")
            if not oid:
                continue
            try:
                items.append(_migrate_one(pid, oid, args.apply, args.cleanup))
            except Exception as e:  # noqa: BLE001 - 逐条容错
                items.append({"project": pid, "ontology": oid, "error": str(e)})
    print(json.dumps(items, ensure_ascii=False, indent=2))
    bad = [i for i in items if i.get("error") or i.get("verified") is False]
    print(f"\n共 {len(items)} 个本体，失败/未通过 {len(bad)}（apply={args.apply} cleanup={args.cleanup}）")
    if bad:
        sys.exit(1)


if __name__ == "__main__":
    main()
