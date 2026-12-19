"""FP-A02 用户级 MCP token 服务（V3.0 A 批）。

设计基线（[[V3.0开发文档-实现-A批]] §3.1）：
- 明文仅签发时返回一次；服务端只存 sha256 摘要（sha256:<hex>），复用 mcp_server:95 模式；
- 记录含 user_id/issued_at/expires_at/revoked/scope_version/note/token_id；
- 权限不固化：scope_version 落后即视为权限已变更（调用侧每次实时重算，A02 需求）；
- 存储走 JsonStore（backend/data/auth/user_mcp_tokens.json，与现有 auth 存储同目录）；
- 恒时比较（compare_digest）与吊销语义（VA04/VA05/VA06）。
"""
from __future__ import annotations

import secrets
import time
import uuid
from typing import Any, Optional

from config import get_settings
from core.storage import JsonStore

# 用户级 token 默认 TTL（开放项①待细化；建议默认 ≤30 天，H 锚待测试大纲登记）。
# 环境变量 ONTOLOGY_MCP_USER_TOKEN_TTL_SECONDS 可覆盖；<=0 表示不过期（仅测试态）。
_DEFAULT_TTL_SECONDS = 30 * 86400

_STORE_NAME = "auth_user_mcp_tokens"


def _store() -> JsonStore:
    # JsonStore 以 project_id 分区；用户级 token 跨项目共享，用 _shared 桶
    # （core/storage.py:_project_dir 对 "_shared" 走 shared/ 目录）。
    return JsonStore(_STORE_NAME, project_id="_shared")


def _digest(token: str) -> str:
    import hashlib
    return "sha256:" + hashlib.sha256(token.encode("utf-8")).hexdigest()


def _default_ttl() -> int:
    v = _env_ttl()
    return v if v is not None else _DEFAULT_TTL_SECONDS


def _env_ttl() -> int | None:
    import os
    raw = os.getenv("ONTOLOGY_MCP_USER_TOKEN_TTL_SECONDS")
    if raw is None:
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def issue_user_token(user_id: str, *, ttl_seconds: int | None = None,
                     note: str = "") -> tuple[str, dict]:
    """签发用户级 token。返回 (明文, 服务端记录)。明文仅此次返回。"""
    if not user_id:
        raise ValueError("user_id 不能为空")
    if ttl_seconds is None:
        ttl = _default_ttl()
    else:
        ttl = ttl_seconds
    now = time.time()
    expires_at = (now + ttl) if ttl > 0 else None
    token_id = uuid.uuid4().hex
    plain = "mcp_ut_" + secrets.token_urlsafe(32)
    rec = {
        "id": token_id,
        "user_id": user_id,
        "token_hash": _digest(plain),
        "issued_at": now,
        "expires_at": expires_at,
        "revoked": False,
        "scope_version": 1,
        "note": note or "",
    }
    _store().insert(rec)
    return plain, rec


def verify_user_token(token: str) -> dict | None:
    """恒时比对；过期/吊销/不存在 → None（调用侧 401）。"""
    if not token:
        return None
    digest = _digest(token)
    for rec in _store().all():
        stored = (rec.get("token_hash") or "")
        if not secrets.compare_digest(stored, digest):
            continue
        if rec.get("revoked"):
            return None
        exp = rec.get("expires_at")
        if exp is not None and time.time() > float(exp):
            return None
        return rec
    return None


def verify_user_token_status(token: str) -> tuple[Optional[dict], Optional[str]]:
    """返回 (记录, 拒绝原因)。区分 expired/revoked 以匹配 VA04/VA06 断言。"""
    if not token:
        return None, "missing"
    digest = _digest(token)
    for rec in _store().all():
        stored = (rec.get("token_hash") or "")
        if not secrets.compare_digest(stored, digest):
            continue
        if rec.get("revoked"):
            return None, "revoked"
        exp = rec.get("expires_at")
        if exp is not None and time.time() > float(exp):
            return None, "expired"
        return rec, None
    return None, "not_found"


def revoke_user_token(token_id: str, *, actor: str = "-") -> bool:
    """吊销 token。返回是否存在并被吊销（VA04：吊销后所有调用 401）。"""
    store = _store()
    rec = store.get(token_id)
    if rec is None:
        return False
    store.update(token_id, {"revoked": True, "revoked_at": time.time(),
                            "revoked_by": actor or "-"})
    return True


def list_user_tokens(user_id: str) -> list[dict]:
    """脱敏列表（无明文回显）。"""
    out = []
    for rec in _store().all():
        if rec.get("user_id") != user_id:
            continue
        out.append({
            "token_id": rec.get("id"),
            "issued_at": rec.get("issued_at"),
            "expires_at": rec.get("expires_at"),
            "revoked": bool(rec.get("revoked")),
            "note": rec.get("note") or "",
        })
    out.sort(key=lambda r: r.get("issued_at") or 0, reverse=True)
    return out


def bump_scope_version(user_id: str) -> int:
    """权限变更时递增该用户所有未吊销 token 的 scope_version。

    设计基线=不缓存授权结论（impl-A §7.2 开放项②），scope_version 仅作留痕与
    未来缓存失效信号；当前每次调用实时重算，scope_version 值域 >0。
    返回新 scope_version（供 API 响应与测试断言）。
    """
    store = _store()
    max_v = 0
    for rec in store.all():
        if rec.get("user_id") != user_id:
            continue
        max_v = max(max_v, int(rec.get("scope_version") or 0))
    new_v = max_v + 1
    if new_v == 1:
        # 该用户尚无 token——直接返回 1 供下次签发使用
        return 1
    for rec in store.all():
        if rec.get("user_id") == user_id and not rec.get("revoked"):
            store.update(rec["id"], {"scope_version": new_v})
    return new_v


def revoke_all_user_tokens(user_id: str, *, actor: str = "-", reason: str = "") -> int:
    """用户删除级联：吊销该用户全部 token。返回吊销数量（C02 依赖）。"""
    n = 0
    store = _store()
    for rec in store.all():
        if rec.get("user_id") != user_id or rec.get("revoked"):
            continue
        store.update(rec["id"], {"revoked": True,
                                 "revoked_at": time.time(),
                                 "revoked_by": actor or "-",
                                 "revoke_reason": reason or "user_deleted"})
        n += 1
    return n


def lookup_token_rec(token_id: str) -> dict | None:
    return _store().get(token_id)
