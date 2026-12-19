"""V3.0 D 批聚合：G03 字典承载层 / G02 表达式算子与 MCP 对账函数 / X02 派生图开关。"""
from __future__ import annotations

import os
from typing import Any

from fastapi import APIRouter, Depends, Query, Request

from api.dependencies import project_id_param
from core.responses import ApiError, fail, success
from core.storage import JsonStore
from logging_setup import get_logger

logger = get_logger("router_v3d")
router = APIRouter(prefix="/api/v3", tags=["v3-d"])


def _user(request: Request) -> dict:
    """请求身份（对齐项目惯例 tenant.current_user：auth 关闭时返回 dev 管理员）。"""
    from tenant import current_user
    return current_user(request) or {}


# --------------------------------------------------------------------------- #
# FP-G03：字典别名归一化（执行链前置，fail-closed）+ field_map 模板 CRUD
# --------------------------------------------------------------------------- #
def normalize_aliases(text: str, dict_version: int | None = None,
                      *, project_id: str | None = None) -> str:
    """值级别名 → 规范键归一化（G03）。字典钩子异常 fail-closed（调用方捕获后拒绝执行）。

    扫描字典全部词条：实例值/查询词命中别名 → 替换为规范键（即时生效，不经编译产物）。
    """
    if not text:
        return text
    from config import get_settings
    store = JsonStore("dictionary", project_id=project_id or "_shared")
    mapping: dict[str, str] = {}
    for entry in store.all():
        canonical = str(entry.get("canonical") or entry.get("term") or "").strip()
        if not canonical:
            continue
        for alias in entry.get("aliases") or []:
            a = str(alias).strip()
            if a:
                mapping[a] = canonical
    result = str(text)
    for alias, canonical in mapping.items():
        if alias and alias in result:
            result = result.replace(alias, canonical)
    return result


def validate_dict_entry(entry: dict) -> tuple[bool, str]:
    """边界校验（VD10 禁止两层真相）：只收「值级别名→规范键」；含公式/条件/计算逻辑 → 拒。"""
    forbidden = ("=", "if ", "then", "else", "return", "def ", "lambda", "{", "}",
                 "+", "-", "*", "/")
    for f in (entry or {}).get("aliases") or []:
        s = str(f)
        if any(k in s for k in forbidden):
            return False, f"别名含计算/公式语义（{s!r}）——字典只承载值级别名→规范键（VD10）"
    if any(k in str(entry.get("canonical") or "") for k in ("=", "def ", "lambda")):
        return False, "规范键含计算/公式语义（VD10）"
    return True, ""


@router.post("/dictionary/validate-entry")
def api_validate_dict_entry(request: Request, payload: dict):
    """字典条目边界校验（VD10：写入公式/条件/计算逻辑 → 拒绝）。"""
    ok, reason = validate_dict_entry(payload or {})
    return success({"valid": ok, "reason": reason})


@router.get("/field-map-templates")
def api_list_field_map_templates(request: Request,
                                 project_id: str = Depends(project_id_param)):
    """field_map 模板列表（G03：UI 可查）。"""
    items = JsonStore("field_map_templates", project_id=project_id).all()
    return success({"items": items, "total": len(items)})


@router.post("/field-map-templates")
def api_create_field_map_template(request: Request, payload: dict,
                                  project_id: str = Depends(project_id_param)):
    """固化 field_map 为可复用模板（套用后导入请求留模板引用=事后留痕，hotfix §14.9）。"""
    name = str((payload or {}).get("name") or "").strip()
    field_map = (payload or {}).get("field_map")
    if not name or not isinstance(field_map, dict):
        return fail(ApiError("BAD_REQUEST", "name 与 field_map 必填", http_status=400))
    user = _user(request)
    rec = JsonStore("field_map_templates", project_id=project_id).insert({
        "name": name,
        "field_map": field_map,
        "created_by": user.get("username"),
        "created_at": _now(),
    })
    return success(rec, http_status=201)


@router.patch("/field-map-templates/{template_id}")
def api_patch_field_map_template(template_id: str, request: Request, payload: dict,
                                 project_id: str = Depends(project_id_param)):
    store = JsonStore("field_map_templates", project_id=project_id)
    patch = {k: v for k, v in (payload or {}).items() if k in ("name", "field_map")}
    rec = store.update(template_id, patch)
    if not rec:
        return fail(ApiError("NOT_FOUND", "模板不存在", http_status=404))
    return success(rec)


@router.delete("/field-map-templates/{template_id}")
def api_delete_field_map_template(template_id: str, request: Request,
                                  project_id: str = Depends(project_id_param)):
    ok = JsonStore("field_map_templates", project_id=project_id).delete(template_id)
    if not ok:
        return fail(ApiError("NOT_FOUND", "模板不存在", http_status=404))
    return success({"deleted": True})


# --------------------------------------------------------------------------- #
# FP-G02：表达式算子（argmax / within_tol，白名单 +2 纯函数，无循环语义）
# --------------------------------------------------------------------------- #
def eval_argmax(items: list, key) -> Any:
    """候选集中 score 最大者（并列取候选序首个——口径登记）。"""
    best, best_k = None, None
    for it in items:
        k = key(it)
        if best_k is None or (k is not None and k > best_k):
            best, best_k = it, k
    return best


def eval_within_tol(x: float, lo: float, hi: float, tol: float) -> bool:
    """区间匹配含容差：lo−tol ≤ x ≤ hi+tol（浮点容差 1e-9，L1 硬基准惯例）。"""
    tol = max(float(tol), 1e-9)
    return (float(lo) - tol) <= float(x) <= (float(hi) + tol)


@router.post("/expr/argmax")
def api_expr_argmax(request: Request, payload: dict):
    """argmax 对账端点（VD04/VD05：平台内外同输入同输出，容差 1e-9）。"""
    items = (payload or {}).get("items") or []
    key_field = str((payload or {}).get("key") or "score")
    best = eval_argmax(items, lambda it: float((it or {}).get(key_field) or 0))
    return success({"argmax": best})


@router.post("/expr/within-tol")
def api_expr_within_tol(request: Request, payload: dict):
    x, lo, hi, tol = ((payload or {}).get(k) for k in ("x", "lo", "hi", "tol"))
    try:
        return success({"within": eval_within_tol(float(x), float(lo), float(hi), float(tol or 0))})
    except (TypeError, ValueError):
        return fail(ApiError("BAD_REQUEST", "x/lo/hi/tol 须为数值", http_status=400))


# --------------------------------------------------------------------------- #
# FP-X02：派生图开关（默认 false——装配自检打印状态；权威源永远是主链）
# --------------------------------------------------------------------------- #
@router.get("/derived-graph/status")
def api_derived_graph_status(request: Request):
    enabled = str(os.getenv("ONTOLOGY_DERIVED_GRAPH", "false")).strip().lower() in \
        ("1", "true", "yes", "on")
    return success({"enabled": enabled, "default": False,
                    "note": "派生图仅性能选项（X02）；权威源=Jena/Neo4j 主链；"
                            "开启后物化视图须打 derived_non_authoritative 标记"})


def _now() -> str:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat()
