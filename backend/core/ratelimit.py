"""V3.0 FP-E02 限流与配额（impl-C §3.4）。

令牌桶（per 服务账号 + per 用户双维）+ 日调用上限；挂载点=mcp_server 请求入口
（鉴权后、执行前——401 请求不消耗配额）；超限 429 + Retry-After + 审计 mcp_rate_limited。
阈值 env 可配（H08）：RATE_LIMIT_R（每秒补充）/ RATE_LIMIT_B（桶容量）/ DAILY_CAP（日上限）。
桶状态内存态（多进程一致性挂账 impl-C 口径注 3）。
"""
from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass, field

from logging_setup import get_logger

logger = get_logger("core.ratelimit")


def rate_limit_params() -> tuple[float, float, int]:
    """(R 每秒补充, B 桶容量, DAILY_CAP 日上限)。测试注入不锁死生产默认。"""
    try:
        r = float(os.getenv("RATE_LIMIT_R", "20"))
    except ValueError:
        r = 20.0
    try:
        b = float(os.getenv("RATE_LIMIT_B", "40"))
    except ValueError:
        b = 40.0
    try:
        cap = int(os.getenv("DAILY_CAP", "10000"))
    except ValueError:
        cap = 10000
    return r, b, cap


@dataclass
class _Bucket:
    tokens: float
    updated: float


@dataclass
class RateLimitState:
    buckets: dict = field(default_factory=dict)
    daily: dict = field(default_factory=dict)   # (key, ymd) -> count
    lock: threading.Lock = field(default_factory=threading.Lock)


_STATE = RateLimitState()


def _ymd(now: float | None = None) -> str:
    return time.strftime("%Y%m%d", time.gmtime(now or time.time()))


def check_rate_limit(key: str, *, cost: float = 1.0) -> tuple[bool, float, int]:
    """令牌桶 + 日上限检查。返回 (allowed, retry_after_seconds, daily_remaining)。

    key 形如 "sa:<account_id>" / "user:<user_id>"（双维分别限流）。
    """
    r, b, cap = rate_limit_params()
    now = time.time()
    with _STATE.lock:
        bk = _STATE.buckets.get(key)
        if bk is None:
            bk = _Bucket(tokens=b, updated=now)
            _STATE.buckets[key] = bk
        # 补充令牌
        bk.tokens = min(b, bk.tokens + (now - bk.updated) * r)
        bk.updated = now
        if bk.tokens < cost:
            retry_after = max(0.0, (cost - bk.tokens) / r)
            return False, round(retry_after, 2), _daily_left(key, cap, now)
        bk.tokens -= cost
        ymd = _ymd(now)
        cnt = _STATE.daily.get((key, ymd), 0) + 1
        _STATE.daily[(key, ymd)] = cnt
        if cnt > cap:
            # 日上限：退回令牌并拒绝到次日
            bk.tokens += cost
            midnight = time.mktime(time.strptime(_ymd(now + 86400), "%Y%m%d"))
            return False, round(max(1.0, midnight - now), 0), 0
        return True, 0.0, cap - cnt


def _daily_left(key: str, cap: int, now: float) -> int:
    return max(0, cap - _STATE.daily.get((key, _ymd(now)), 0))


def audit_rate_limited(key: str, project_id: str, retry_after: float) -> None:
    try:
        import auth as auth_svc
        auth_svc.audit("mcp_rate_limited", "mcp", f"project={project_id}",
                       {"key": key, "retry_after": retry_after, "ts": time.time()})
    except Exception:  # noqa: BLE001
        logger.exception("mcp_rate_limited 审计失败")
