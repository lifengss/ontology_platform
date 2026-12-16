"""P2-4 存量项目可见性迁移清单（2026-11-26，docs/多租户权限修复方案.md §P2-4）。

只读产出**迁移清单**（不进库、不批量自动生效）：
- 每个存量（未确认可见性）项目 → 建议 visibility=department（保持现状不放大）、
  owner=created_by/owner、members=[owner(project_admin)]；
- department 缺失/"默认部门"/"default" 的项目标红（red_flags），owner 未知同样标红；
- 用户 department 为空的单独列出（admin 补齐前该用户不命中任何部门级项目——
  正是 D1/D2 要求的收紧语义）；
- 已确认（visibility_confirmed）项目只进摘要，不产出行。

admin 在项目页逐个确认/调整（POST /api/projects/{id}/visibility，仅 project_admin）；
全部项目确认后一次性切换判定链并下线 tenant._effective_tenant 回退（人工步骤）。

用法：python scripts/visibility_migration_checklist.py [--out PATH]
  默认落盘 data/visibility_migration_checklist_<时间戳>.json（产物，非库内数据）
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BACKEND_DIR)

DEFAULT_DEPTS = {"", "默认部门", "default"}


def _dept_missing(v) -> bool:
    return str(v or "").strip().lower() in {d.lower() for d in DEFAULT_DEPTS}


def build_checklist() -> dict:
    from core.storage import JsonStore

    projects = JsonStore("projects").all()
    rows: list[dict] = []
    confirmed = 0
    for p in projects:
        pid = p.get("id")
        name = p.get("name") or ""
        if p.get("visibility_confirmed") and p.get("visibility"):
            confirmed += 1
            continue
        dept = p.get("department")
        owner = (p.get("owner") or p.get("created_by") or "").strip() or None
        red_flags: list[str] = []
        if _dept_missing(dept):
            red_flags.append("department 缺失/为默认值——需 admin 指定归属部门（补齐前按 private 兜底收紧）")
        if not owner:
            red_flags.append("owner 未知（created_by 未落盘）——需 admin 指定项目 owner")
        rows.append({
            "project_id": pid,
            "name": name,
            "department": dept,
            "legacy_tenant": p.get("tenant_id"),  # 仅展示，新口径不再消费
            "suggested_visibility": "department",  # 保持现状不放大（D2）
            "suggested_owner": owner,
            "suggested_members": ([{"user": owner, "role": "project_admin"}] if owner else []),
            "red_flags": red_flags,
            "status": "red" if red_flags else "ok",
        })
    # 用户 department 为空 → 需 admin 补齐
    users_no_dept: list[dict] = []
    try:
        for u in JsonStore("auth_users").all():
            if _dept_missing(u.get("department")):
                users_no_dept.append({"username": u.get("username"),
                                      "role": u.get("role"),
                                      "disabled": bool(u.get("disabled"))})
    except Exception:  # noqa: BLE001——auth 存储异常不阻断清单产出
        users_no_dept.append({"error": "auth_users 读取失败，请人工核对"})
    rows.sort(key=lambda r: (r["status"] != "red", r["name"]))
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "summary": {
            "total_projects": len(projects),
            "confirmed": confirmed,
            "pending": len(rows),
            "pending_red": sum(1 for r in rows if r["status"] == "red"),
            "users_without_department": len(users_no_dept),
        },
        "suggestions_note": ("建议 visibility=department 为保守默认（保持现状不放大）；"
                             "个别项目若实际应为 private/company，由 admin 在项目页确认时调整。"
                             "确认入口：POST /api/projects/{id}/visibility（仅 project_admin）。"),
        "projects": rows,
        "users_without_department": users_no_dept,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="P2-4 存量项目可见性迁移清单（只读）")
    ap.add_argument("--out", default=None, help="清单 JSON 输出路径（默认 data/ 下按时间戳命名）")
    args = ap.parse_args()

    data = build_checklist()
    out_path = args.out or os.path.join(
        BACKEND_DIR, "data",
        f"visibility_migration_checklist_{datetime.now().strftime('%Y%m%d-%H%M%S')}.json")
    _parent = os.path.dirname(os.path.abspath(out_path))
    os.makedirs(_parent, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)

    s = data["summary"]
    print(f"== P2-4 存量项目可见性迁移清单 ==")
    print(f"项目总数 {s['total_projects']}：已确认 {s['confirmed']}，待确认 {s['pending']}"
          f"（标红 {s['pending_red']}）；无部门用户 {s['users_without_department']}")
    print(f"{'状态':<4} {'项目':<36} {'部门':<14} {'建议owner':<14} 标红原因")
    for r in data["projects"]:
        mark = "红" if r["status"] == "red" else "ok"
        print(f"{mark:<4} {r['name'][:18]:<20} {str(r['department'] or '-')!s:<14} "
              f"{str(r['suggested_owner'] or '-')!s:<14} {';'.join(r['red_flags']) or '-'}")
    if data["users_without_department"]:
        print("\n需补齐 department 的用户（补齐前不命中任何部门级项目）：")
        for u in data["users_without_department"]:
            if "error" in u:
                print(f"  - {u['error']}")
            else:
                print(f"  - {u['username']}（{u['role']}{'，已禁用' if u['disabled'] else ''}）")
    print(f"\n清单已落盘：{out_path}")
    print("下一步：admin 在项目页逐个确认（POST /api/projects/{id}/visibility）；"
          "全部确认后下线 tenant._effective_tenant 回退并重启服务。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
