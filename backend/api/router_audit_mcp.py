"""V3.0 FP-A08 MCP 审计查询与导出（admin only）。

数据源：backend/data/audit/mcp_tool_calls.jsonl（append-only，mcp_server._audit_mcp_call 双写）。
与 V2-09 完整审计（router_audit.py，/api/audit 与 /api/audit/export）并存不冲突：
本路由仅挂 /api/audit/mcp* 子路径。
- GET /api/audit/mcp                六维过滤 + 分页（VA22）
- GET /api/audit/mcp/export         双格式导出 csv|jsonl（VA23）
- GET /api/audit/mcp/legacy-projects 仍有 legacy 调用的项目清单（VA18/A06③）
留存：AUDIT_RETENTION_DAYS ≥90（H03）；append-only（VA24/VL04：只追加不改写）。
"""
from __future__ import annotations

import csv
import io
import json
import os
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Query, Request
from fastapi.responses import StreamingResponse

from core.responses import ApiError, fail, success
from logging_setup import get_logger

logger = get_logger("router_audit_mcp")

router = APIRouter(prefix="/api/audit", tags=["audit-mcp"])

# 审计留存期下限（H03：≥90 天；env ONTOLOGY_AUDIT_RETENTION_DAYS 可配）
DEFAULT_RETENTION_DAYS = 90


def audit_retention_days() -> int:
    try:
        return max(1, int(os.getenv("ONTOLOGY_AUDIT_RETENTION_DAYS", str(DEFAULT_RETENTION_DAYS))))
    except ValueError:
        return DEFAULT_RETENTION_DAYS


def _audit_jsonl_path() -> Path:
    from config import get_settings
    return Path(get_settings().data_dir) / "audit" / "mcp_tool_calls.jsonl"


def _require_admin(request: Request) -> dict[str, Any]:
    user = getattr(request.state, "auth_user", None)
    if user is None or user.get("role") != "admin":
        raise ApiError("FORBIDDEN", "仅管理员可查询 MCP 审计", http_status=403)
    return user


def _load_records() -> list[dict[str, Any]]:
    """读取 MCP 专项审计（append-only JSONL，逐行解析，坏行跳过不修复）。"""
    p = _audit_jsonl_path()
    if not p.exists():
        return []
    out: list[dict[str, Any]] = []
    with open(p, "r", encoding="utf-8") as f:
        for ln in f:
            ln = ln.strip()
            if not ln:
                continue
            try:
                out.append(json.loads(ln))
            except Exception:  # noqa: BLE001——坏行跳过（append-only 不改写历史）
                continue
    return out


def _filter_records(records: list[dict], *, username: str | None, mcp_account: str | None,
                    tool: str | None, ontology_id: str | None, channel: str | None,
                    frm: float | None, to: float | None,
                    sensitive_only: bool) -> list[dict]:
    """六维过滤（VA22：username+tool+时间范围+敏感标记组合，无漏无串）。"""
    out = []
    for r in records:
        if username and (r.get("actor_user") or "") != username:
            continue
        if mcp_account and (r.get("mcp_account") or "") != mcp_account:
            continue
        if tool and (r.get("tool") or "") != tool:
            continue
        if ontology_id and (r.get("ontology_id") or "") != ontology_id:
            continue
        if channel and (r.get("channel") or "") != channel:
            continue
        ts = r.get("ts")
        try:
            ts = float(ts) if ts is not None else None
        except (TypeError, ValueError):
            ts = None
        if frm is not None and (ts is None or ts < frm):
            continue
        if to is not None and (ts is None or ts > to):
            continue
        if sensitive_only and not (r.get("result_digest") or {}).get("sensitive_hit_count"):
            continue
        out.append(r)
    return out


@router.get("/mcp")
def api_audit_mcp(request: Request,
                  username: str | None = Query(default=None),
                  mcp_account: str | None = Query(default=None),
                  tool: str | None = Query(default=None),
                  ontology_id: str | None = Query(default=None),
                  channel: str | None = Query(default=None),
                  sensitive: bool = Query(default=False),
                  frm: float | None = Query(default=None, alias="from"),
                  to: float | None = Query(default=None, alias="to"),
                  page: int = Query(default=1, ge=1),
                  page_size: int = Query(default=50, ge=1, le=500)):
    """MCP 工具调用审计查询（六维过滤 + 分页；admin only，VA22）。"""
    try:
        _require_admin(request)
    except ApiError as e:
        return fail(e)
    records = _filter_records(
        _load_records(), username=username, mcp_account=mcp_account, tool=tool,
        ontology_id=ontology_id, channel=channel, frm=frm, to=to,
        sensitive_only=sensitive)
    records.sort(key=lambda r: r.get("ts") or 0, reverse=True)
    total = len(records)
    page_items = records[(page - 1) * page_size: page * page_size]
    return success({"items": page_items, "total": total, "page": page,
                    "page_size": page_size,
                    "retention_days": audit_retention_days()})


@router.get("/mcp/export")
def api_audit_mcp_export(request: Request,
                         format: str = Query(default="csv", pattern="^(csv|jsonl)$"),
                         username: str | None = Query(default=None),
                         mcp_account: str | None = Query(default=None),
                         tool: str | None = Query(default=None),
                         ontology_id: str | None = Query(default=None),
                         channel: str | None = Query(default=None),
                         sensitive: bool = Query(default=False),
                         frm: float | None = Query(default=None, alias="from"),
                         to: float | None = Query(default=None, alias="to")):
    """审计导出（VA23：CSV 与 JSONL 双格式，同一过滤条件行数一致）。"""
    try:
        _require_admin(request)
    except ApiError as e:
        return fail(e)
    records = _filter_records(
        _load_records(), username=username, mcp_account=mcp_account, tool=tool,
        ontology_id=ontology_id, channel=channel, frm=frm, to=to,
        sensitive_only=sensitive)
    records.sort(key=lambda r: r.get("ts") or 0)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    if format == "jsonl":
        def _gen_jsonl():
            for r in records:
                yield json.dumps(r, ensure_ascii=False, default=str) + "\n"
        return StreamingResponse(_gen_jsonl(), media_type="application/x-ndjson",
                                 headers={"Content-Disposition":
                                          f'attachment; filename="mcp-audit-{stamp}.jsonl"'})
    fields = ["ts", "actor_user", "user_dept", "mcp_account", "role", "tool",
              "arguments", "effective_actions", "ontology_id", "result_digest",
              "latency_ms", "trace_id", "channel"]

    def _gen_csv():
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(fields)
        yield buf.getvalue()
        buf.seek(0)
        buf.truncate(0)
        for r in records:
            row = []
            for k in fields:
                v = r.get(k)
                row.append(json.dumps(v, ensure_ascii=False, default=str)
                           if isinstance(v, (dict, list)) else ("" if v is None else v))
            w.writerow(row)
            yield buf.getvalue()
            buf.seek(0)
            buf.truncate(0)
    return StreamingResponse(_gen_csv(), media_type="text/csv; charset=utf-8",
                             headers={"Content-Disposition":
                                      f'attachment; filename="mcp-audit-{stamp}.csv"'})


@router.get("/mcp/legacy-projects")
def api_audit_legacy_projects(request: Request):
    """仍有 legacy 调用的项目清单（VA18/A06 需求③：推动迁移可见性）。"""
    try:
        _require_admin(request)
    except ApiError as e:
        return fail(e)
    agg: dict[str, dict[str, Any]] = {}
    for r in _load_records():
        if (r.get("channel") or "") != "legacy":
            continue
        pid = r.get("project_id") or "-"
        a = agg.setdefault(pid, {"project_id": pid, "calls": 0, "last_call_ts": 0})
        a["calls"] += 1
        try:
            a["last_call_ts"] = max(a["last_call_ts"], float(r.get("ts") or 0))
        except (TypeError, ValueError):
            pass
    items = sorted(agg.values(), key=lambda x: x["last_call_ts"], reverse=True)
    return success({"items": items, "total": len(items),
                    "retention_days": audit_retention_days()})
