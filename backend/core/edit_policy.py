"""V3.0 FP-F01 对象级编辑权限 + FP-F02 mask_rule/留存 共享判定。

三层链路一致性（VC12）：REST 写路径 / 导入映射 / MCP 工具过滤统一走本模块判定，
避免旁路。edit_policy 默认 all=现状（存量零迁移）；字段级权限=开放项⑤不在范围。
"""
from __future__ import annotations

from typing import Any, Optional


def find_object(ont: dict | None, object_type: str | None) -> dict | None:
    for o in (ont or {}).get("objects") or []:
        if o.get("id") == object_type:
            return o
    return None


def object_editable(user: dict | None, ont: dict | None, object_type: str | None,
                    *, is_admin: bool = False) -> bool:
    """对象级编辑判定（F01）：edit_policy.mode=all 放行；restricted 时仅 editors 名单。"""
    obj = find_object(ont, object_type)
    policy = (obj or {}).get("edit_policy") or {}
    if not policy or policy.get("mode", "all") != "restricted":
        return True
    if is_admin:
        return True
    return bool(user) and user.get("username") in (policy.get("editors") or [])


def mask_rules(ont: dict | None) -> dict[str, str]:
    """FP-F02：{attr_id: mask_rule}（masked|hidden）。"""
    out: dict[str, str] = {}
    for o in (ont or {}).get("objects") or []:
        for a in o.get("attributes") or []:
            rule = a.get("mask_rule")
            if rule in ("masked", "hidden"):
                out[str(a.get("id"))] = rule
    return out


def apply_mask_rules(payload: Any, rules: dict[str, str]) -> Any:
    """MCP 出口叠加 mask_rule（masked=*** / hidden=删键）。"""
    if not rules or not isinstance(payload, dict):
        return payload

    def _on_rows(rows):
        if not isinstance(rows, list):
            return rows
        out = []
        for r in rows:
            if isinstance(r, dict):
                r = dict(r)
                inst = r.get("instance")
                srcs = []
                if isinstance(inst, dict):
                    inst = dict(inst)
                    srcs.append(inst)
                srcs.append(r)
                for src in srcs:
                    for f, rule in rules.items():
                        if f in src:
                            if rule == "hidden":
                                src.pop(f, None)
                            elif src.get(f) not in (None, ""):
                                src[f] = "***"
                if isinstance(inst, dict):
                    r["instance"] = inst
                out.append(r)
            else:
                out.append(r)
        return out

    p = dict(payload)
    for key in ("items", "records", "instances", "results"):
        if isinstance(p.get(key), list):
            p[key] = _on_rows(p[key])
    return p
