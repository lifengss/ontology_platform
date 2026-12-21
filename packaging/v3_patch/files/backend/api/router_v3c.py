"""V3.0 C 批聚合路由：D03 改名建议 / D04 跨项目依赖 / F03 口径登记模板。"""
from __future__ import annotations

import os
import time
from typing import Optional

from fastapi import APIRouter, Depends, Query, Request

import auth as auth_svc
from api.dependencies import project_id_param
from core.responses import ApiError, fail, success
from core.storage import JsonStore
from logging_setup import get_logger

logger = get_logger("router_v3c")
router = APIRouter(prefix="/api/v3", tags=["v3-c"])


def _user(request: Request) -> dict:
    """请求身份（对齐项目惯例 tenant.current_user：auth 关闭时返回 dev 管理员）。"""
    from tenant import current_user
    return current_user(request) or {}


# --------------------------------------------------------------------------- #
# FP-D03：对齐阈值标注与改名建议（阈值 ALIGN_CONF_THRESHOLD 可配，默认 0.6=H07 示例值）
# --------------------------------------------------------------------------- #
def align_conf_threshold() -> float:
    try:
        return float(os.getenv("ALIGN_CONF_THRESHOLD", "0.6"))
    except ValueError:
        return 0.6


@router.get("/alignment/threshold")
def api_align_threshold(request: Request):
    """当前对齐置信阈值（D03 标注口径）。"""
    return success({"threshold": align_conf_threshold()})


@router.post("/alignment/rename")
def api_align_rename(request: Request, payload: dict,
                     project_id: str = Depends(project_id_param)):
    """改名建议执行（D03）：仅 confirm=true 执行（VC02 未确认零写入）；建议态不落库。"""
    user = _user(request)
    if not payload.get("confirm"):
        return success({"executed": False,
                        "suggestion": payload.get("suggested_name"),
                        "note": "未确认——建议态，零写入（VC02）"})
    cand_id = str(payload.get("candidate_id") or "")
    new_name = str(payload.get("suggested_name") or "").strip()
    if not cand_id or not new_name:
        return fail(ApiError("BAD_REQUEST", "candidate_id 与 suggested_name 必填", http_status=400))
    store = JsonStore("alignment_candidates", project_id=project_id)
    rec = store.get(cand_id)
    if not rec:
        return fail(ApiError("NOT_FOUND", "对齐候选不存在", http_status=404))
    store.update(cand_id, {"renamed_to": new_name, "renamed_by": user.get("username"),
                           "renamed_at": _now()})
    audit_svc_record(request, "alignment_rename", project_id, user,
                     target_id=cand_id, detail={"new_name": new_name})
    return success({"executed": True, "candidate_id": cand_id, "renamed_to": new_name})


# --------------------------------------------------------------------------- #
# FP-D04：跨项目依赖（被引用视图；VC03/VC04 四要素追溯）
# --------------------------------------------------------------------------- #
@router.get("/ontologies/{ontology_id}/referenced-by")
def api_referenced_by(ontology_id: str, request: Request,
                      project_id: str = Depends(project_id_param)):
    """被引用视图：引用项目/消费方/融合记录（含 source_trace 四要素；legacy 无 trace 标 legacy_untraced）。"""
    from core.project_store import ProjectStore
    fusion_records, projects = [], []
    for p in ProjectStore().list():
        pid = p.get("id")
        if not pid:
            continue
        for rec in JsonStore("ontologies", project_id=pid).all():
            for f in rec.get("fusions") or []:
                if str(f.get("source_ontology_id") or f.get("ontology_id") or "") != ontology_id:
                    continue
                trace = f.get("source_trace")
                fusion_records.append({
                    "project_id": pid, "ontology_id": rec.get("id"),
                    "ontology_name": rec.get("name"),
                    "source_trace": trace,
                    "trace_status": "traced" if trace else "legacy_untraced",
                })
                if pid != project_id:
                    projects.append({"project_id": pid, "name": p.get("name")})
    from mcp_server import get_mcp_server
    server = get_mcp_server()
    consumers = []
    for acct in JsonStore("mcp_service_accounts", project_id=project_id).all():
        scopes = {str(x).strip() for x in (acct.get("scopes") or [])}
        if (not scopes) or ontology_id in scopes:
            consumers.append({"account": acct.get("name"), "role": acct.get("role"),
                              "scope_hit": ontology_id in scopes})
    return success({"projects": projects, "fusion_records": fusion_records,
                    "consumers": consumers,
                    "mcp_published": ontology_id in (server._published_ontologies.get(project_id) or [])})


# --------------------------------------------------------------------------- #
# FP-F03：口径登记模板（零新表——预置模板本体 obj_metric 四属性）
# --------------------------------------------------------------------------- #
METRIC_TEMPLATE = {
    "name": "口径登记",
    "business_definition": "指标口径登记（F03）：定义部门即权威，变更走变更单留痕",
    "objects": [{
        "id": "obj_metric", "name": "指标口径", "stable_key": "metric_name",
        "business_definition": "业务指标口径登记（metric_name/metric_definition/owner_dept/decision_ref）",
        "attributes": [
            {"id": "metric_name", "name": "指标名", "data_type": "string", "required": True, "constraints": {}},
            {"id": "metric_definition", "name": "口径定义", "data_type": "string", "required": True, "constraints": {"min_length": 5}},
            {"id": "owner_dept", "name": "责任部门", "data_type": "string", "required": True, "constraints": {}},
            {"id": "decision_ref", "name": "决策记录引用", "data_type": "string", "required": False, "constraints": {}},
        ],
        "relations": [],
    }],
    "constraints": [],
}


@router.post("/metric-template")
def api_create_metric_template(request: Request, project_id: str = Depends(project_id_param)):
    """创建口径登记模板本体（幂等：同名存在则返回既有）。"""
    user = _user(request)
    store = JsonStore("ontologies", project_id=project_id)
    for rec in store.all():
        if str(rec.get("name") or "").startswith(METRIC_TEMPLATE["name"]):
            return success({"created": False, "ontology_id": rec.get("id"),
                            "note": "模板本体已存在（幂等）"})
    from api.router_ontologies import _store_for  # 复用创建路径校验
    from schemas.ontology import Ontology
    payload = dict(METRIC_TEMPLATE)
    payload["name"] = f"{METRIC_TEMPLATE['name']}-{int(time.time())}"  # 防重名
    try:
        body = Ontology(**{**payload, "name": METRIC_TEMPLATE["name"] + f"-{int(time.time())}"})
    except Exception as e:  # noqa: BLE001
        return fail(ApiError("VALIDATION_ERROR", str(e), http_status=422))
    rec = body.model_dump()
    rec["id"] = __import__("uuid").uuid4().hex
    rec["status"] = "draft"
    rec["created_by"] = user.get("username")
    rec["created_at"] = _now()
    rec["updated_at"] = rec["created_at"]
    store.insert(rec)
    audit_svc_record(request, "metric_template_created", project_id, user,
                     target_id=rec["id"], detail={"name": METRIC_TEMPLATE["name"]})
    return success({"created": True, "ontology_id": rec["id"],
                    "objects": ["obj_metric"],
                    "attributes": ["metric_name", "metric_definition", "owner_dept", "decision_ref"]})


def _now() -> str:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat()


def audit_svc_record(request: Request, action: str, project_id: str, user: dict,
                     *, target_id: str = "", detail: dict | None = None) -> None:
    try:
        import audit as audit_svc
        audit_svc.record_from_request(request, action, project_id=project_id,
                                      target_type="v3c", target_id=target_id,
                                      detail=detail or {})
    except Exception:  # noqa: BLE001
        logger.exception("v3c 审计失败 action=%s", action)


# --------------------------------------------------------------------------- #
# V3.0 FP-X01：编排 MCP 反向暴露——确认回调（awaiting_confirmation → resume_run）
# 不无人值守跳步：确认须显式调用（Action 受控回写红线继承，VD12）
# --------------------------------------------------------------------------- #
@router.post("/orchestration/runs/{run_id}/confirm")
def api_confirm_orchestration_run(run_id: str, request: Request,
                                  project_id: str = Depends(project_id_param)):
    """确认编排运行的人工确认节点，继续执行剩余链路（X01 确认回调）。"""
    from tenant import ensure_project_access
    ensure_project_access(request, project_id)
    from orchestration import orchestrator
    run = orchestrator.get_run(project_id, run_id)
    if (run or {}).get("status") != "awaiting_confirmation":
        return fail(ApiError("BAD_REQUEST",
                             f"运行状态为 {((run or {}).get('status') or '未知')}，仅待确认态可确认",
                             http_status=400))
    user = _user(request)
    result = orchestrator.resume_run(project_id, run_id, actor=user or {"username": "api"})
    audit_svc_record(request, "workflow_run_confirmed_via_mcp_callback", project_id, user,
                     target_id=run_id, detail={"previous": "awaiting_confirmation",
                                               "after": (result or {}).get("status")})
    return success(result)
