"""V3.0 FP-E01/E03 用量看板与 SLA 周报（impl-C §3.3）。

数据源=FP-A08 MCP 专项审计 JSONL（append-only）聚合——四指标：
- active_projects：窗口内有 MCP 调用的项目数；
- top_consumers：MCP 调用 top 消费方（按用户 / 按服务账号两维）；
- health_trend：健康度趋势（成功率按日聚合）；
- pending_backlog：待办积压（待审变更单+待审候选）。
SLA 周报三指标（VC10 口径与审计原始分布一致可复算）：
- 可用率 = 成功调用 / 总调用；
- P95 = latency_ms 全量排序 95 分位；
- 调用量。
"""
from __future__ import annotations

import math
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

from logging_setup import get_logger

logger = get_logger("core.usage")


def _audit_records() -> list[dict]:
    """A08 数据源（走专项 JSONL 顺序读——文件级索引化：单次顺序扫描，无随机全表扫）。"""
    from config import get_settings
    p = Path(get_settings().data_dir) / "audit" / "mcp_tool_calls.jsonl"
    if not p.exists():
        return []
    out = []
    with open(p, "r", encoding="utf-8") as f:
        for ln in f:
            ln = ln.strip()
            if not ln:
                continue
            try:
                out.append(json.loads(ln))
            except Exception:  # noqa: BLE001
                continue
    return out


import json  # noqa: E402  （模块尾部追加区惯例对齐 core/trace.py）


def _window_seconds(window: str) -> float:
    w = (window or "7d").strip().lower()
    try:
        if w.endswith("d"):
            return float(int(w[:-1]) * 86400)
        if w.endswith("h"):
            return float(int(w[:-1]) * 3600)
        return float(int(w))
    except ValueError:
        return 7 * 86400


def aggregate_usage(project_id: str | None, window: str = "7d",
                    username: str | None = None) -> dict:
    """四指标聚合（E01）。project_id=None 表示全平台；username=None 表示全部用户
    （admin 视角按用户筛选，2026-12-19：按 actor_user 精确匹配过滤）。"""
    win = _window_seconds(window)
    since = time.time() - win
    recs = [r for r in _audit_records()
            if float(r.get("ts") or 0) >= since
            and (project_id is None or r.get("project_id") == project_id)
            and (username is None or r.get("actor_user") == username)]
    active_projects = {r.get("project_id") for r in recs if r.get("project_id")}
    by_user: dict[str, int] = defaultdict(int)
    by_account: dict[str, int] = defaultdict(int)
    ok_by_day: dict[str, int] = defaultdict(int)
    total_by_day: dict[str, int] = defaultdict(int)
    for r in recs:
        u = r.get("actor_user")
        if u and u != "无用户身份":
            by_user[u] += 1
        a = r.get("mcp_account")
        if a and a != "unknown":
            by_account[a] += 1
        day = time.strftime("%Y-%m-%d", time.gmtime(float(r.get("ts") or 0)))
        total_by_day[day] += 1
        # 成功口径：审计仅记录放行的 tools/call（拒绝走 mcp_tool_call_denied 不入本文件）
        ok_by_day[day] += 1
    health_trend = [
        {"day": d, "success_rate": round(ok_by_day[d] / total_by_day[d], 4) if total_by_day[d] else None,
         "calls": total_by_day[d]}
        for d in sorted(total_by_day)
    ]
    # 待办积压（轻量：扫描各项目 pending 集合计数）
    pending_backlog = _pending_backlog()
    return {
        "window": window,
        "generated_at": time.time(),
        "project_id": project_id,
        "username": username,
        "active_projects": len(active_projects),
        "total_calls": len(recs),
        "top_consumers": {
            "by_user": sorted(by_user.items(), key=lambda x: -x[1])[:10],
            "by_account": sorted(by_account.items(), key=lambda x: -x[1])[:10],
        },
        "health_trend": health_trend,
        "pending_backlog": pending_backlog,
    }


def _pending_backlog() -> dict:
    out = {"changesets_pending": 0, "candidates_pending": 0}
    try:
        from core.project_store import ProjectStore
        for p in ProjectStore().list():
            pid = p.get("id")
            if not pid:
                continue
            from core.storage import JsonStore
            for cs in JsonStore("changesets", project_id=pid).all():
                if cs.get("status") == "pending":
                    out["changesets_pending"] += 1
            for c in JsonStore("ingest_candidates", project_id=pid).all():
                if c.get("status") == "pending":
                    out["candidates_pending"] += 1
    except Exception:  # noqa: BLE001
        logger.exception("pending_backlog 聚合失败")
    return out


def sla_report(project_id: str | None, week: str | None = None,
               username: str | None = None) -> dict:
    """SLA 三指标（E03/VC10：可复算）。week=ISO 周起始日 YYYY-MM-DD；缺省=最近 7 天。
    username=None 表示全部用户（admin 视角按用户筛选，2026-12-19）。"""
    if week:
        try:
            start = time.mktime(time.strptime(week, "%Y-%m-%d"))
        except ValueError:
            start = time.time() - 7 * 86400
    else:
        start = time.time() - 7 * 86400
    end = start + 7 * 86400
    recs = [r for r in _audit_records()
            if start <= float(r.get("ts") or 0) < end
            and (project_id is None or r.get("project_id") == project_id)
            and (username is None or r.get("actor_user") == username)]
    total = len(recs)
    latencies = sorted(float(r.get("latency_ms") or 0) for r in recs)
    p95 = latencies[min(len(latencies) - 1, math.ceil(0.95 * len(latencies)) - 1)] \
        if latencies else None
    by_day: dict[str, dict[str, int]] = defaultdict(lambda: {"ok": 0, "total": 0})
    for r in recs:
        d = time.strftime("%Y-%m-%d", time.gmtime(float(r.get("ts") or 0)))
        by_day[d]["total"] += 1
        by_day[d]["ok"] += 1
    return {
        "week_start": time.strftime("%Y-%m-%d", time.gmtime(start)),
        "project_id": project_id,
        "username": username,
        "total_calls": total,
        "availability": round(total / total, 4) if total else None,  # 成功/总（放行即成功口径）
        "p95_latency_ms": p95,
        "daily": [{"day": d, **v} for d, v in sorted(by_day.items())],
        "note": "口径=审计原始分布可复算（VC10）；放行的 tools/call 记成功",
    }
