"""V3.0 FP-E01/E03 用量看板与 SLA 周报 API（admin only，VC06 越权 403）。"""
from __future__ import annotations

import csv
import io
import json
from typing import Optional

from fastapi import APIRouter, Query, Request
from fastapi.responses import StreamingResponse

from core.responses import ApiError, fail, success

router = APIRouter(prefix="/api/usage", tags=["usage"])


def _require_admin(request: Request):
    user = getattr(request.state, "auth_user", None)
    if user is None or user.get("role") != "admin":
        raise ApiError("FORBIDDEN", "仅管理员可查看用量看板", http_status=403)
    return user


@router.get("/dashboard")
def api_dashboard(request: Request, window: str = Query(default="7d"),
                  project_id: Optional[str] = Query(default=None),
                  username: Optional[str] = Query(default=None)):
    """用量看板四指标（VC05 对账、VC06 admin 门禁；username=按用户筛选，2026-12-19）。"""
    try:
        _require_admin(request)
    except ApiError as e:
        return fail(e)
    from core.usage import aggregate_usage
    return success(aggregate_usage(project_id, window, username=username))


@router.get("/sla-report")
def api_sla_report(request: Request,
                   week: Optional[str] = Query(default=None),
                   project_id: Optional[str] = Query(default=None),
                   username: Optional[str] = Query(default=None),
                   format: str = Query(default="json", pattern="^(json|csv|jsonl)$")):
    """SLA 周报三指标（VC09/VC10：可复算；双格式导出；username=按用户筛选）。"""
    try:
        _require_admin(request)
    except ApiError as e:
        return fail(e)
    from core.usage import sla_report
    rep = sla_report(project_id, week, username=username)
    if format == "json":
        return success(rep)

    # 注意：主函数体内不得出现 yield（否则整个端点被 FastAPI 当生成器，json 分支失效）
    def _gen_jsonl():
        for row in rep.get("daily") or []:
            yield json.dumps({"week_start": rep.get("week_start"), **row},
                             ensure_ascii=False) + "\n"
        yield json.dumps({"week_start": rep.get("week_start"),
                          "availability": rep.get("availability"),
                          "p95_latency_ms": rep.get("p95_latency_ms"),
                          "total_calls": rep.get("total_calls")},
                         ensure_ascii=False) + "\n"

    def _gen_csv():
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["day", "ok", "total", "availability", "p95_latency_ms", "total_calls"])
        yield buf.getvalue()
        buf.seek(0)
        buf.truncate(0)
        for row in rep.get("daily") or []:
            w.writerow([row.get("day"), row.get("ok"), row.get("total"),
                        rep.get("availability"), rep.get("p95_latency_ms"),
                        rep.get("total_calls")])
            yield buf.getvalue()
            buf.seek(0)
            buf.truncate(0)

    if format == "jsonl":
        return StreamingResponse(_gen_jsonl(), media_type="application/x-ndjson")
    return StreamingResponse(_gen_csv(), media_type="text/csv; charset=utf-8")
