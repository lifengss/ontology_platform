"""系统 / 凭据路由：健康检查、平台元信息、凭据状态、日志查看（VS9）、系统邮箱（V3.0 后续）。

系统邮箱（SMTP）为**平台级**配置：仅 admin 可读/改（其他角色 403）。
读取永不回显密码明文（仅 password_configured 布尔）；密码经 credential_store 落盘。
"""
from __future__ import annotations

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

import audit as audit_svc
from config import get_settings
from core.responses import ApiError, success
from credential_store import list_configured, save_secret
from logging_setup import get_logger, log_event, read_recent_logs
from notification import email_sender
from tenant import bypass, current_user, is_admin

router = APIRouter(tags=["system"])
logger = get_logger("api.system")
_settings = get_settings()


@router.get("/api/system/info")
def system_info():
    return success({
        "app_name": _settings.app_name,
        "version": _settings.version,
        "modules": {
            "modeling": "ready",
            "jena_adapter": "file-mode",
            "neo4j_sync": "pending",
            "ingestion": "pending",
            "reasoning": "pending",
            "mcp_server": "pending",
            "mcp_client": "pending",
            "action_engine": "ready",
            "credential_store": "ready",
            "template": "pending",
            "viz": "ready",
        },
    })


@router.get("/api/credentials/status")
def credentials_status():
    # 仅返回引用名，绝不返回明文
    return success(list_configured())


class ClientLogPayload(BaseModel):
    level: str = Field(default="info")
    message: str
    stack: str | None = None
    url: str | None = None
    user_agent: str | None = None


@router.get("/api/logs")
def list_logs(
    days: int = Query(default=2, ge=1, le=7),
    limit: int = Query(default=2000, ge=1, le=10000),
):
    """返回最近 N 天的结构化日志，从新到旧排列。"""
    return success({"items": read_recent_logs(days=days, limit=limit), "days": days, "limit": limit})


@router.post("/api/client-logs")
def receive_client_log(payload: ClientLogPayload):
    """接收前端上报的错误/操作日志，统一落到后端日志文件。"""
    level_name = payload.level.upper()
    level = getattr(__import__("logging"), level_name, 20)
    fields = {"client": True, "url": payload.url, "user_agent": payload.user_agent}
    if payload.stack:
        fields["stack"] = payload.stack
    log_event(logger, level, payload.message, **fields)
    return success({"received": True})


# --------------------------------------------------------------------------- #
# 系统邮箱（SMTP）——平台级配置，仅 admin 可读/改（其他角色 403）
# --------------------------------------------------------------------------- #
class SmtpConfigUpdate(BaseModel):
    host: str | None = Field(default=None, max_length=256)
    port: int | None = Field(default=None, ge=1, le=65535)
    tls: bool = False
    user: str | None = Field(default=None, max_length=256)
    from_addr: str | None = Field(default=None, max_length=256)
    password: str | None = None  # 非空=更新；空串/None=保持原密码
    clear_password: bool = False  # True=清除已存密码（此后仅依赖进程 env）


def _require_admin_user(request: Request) -> dict:
    user = current_user(request)
    if user is None:
        raise ApiError("UNAUTHORIZED", "未登录", http_status=401)
    if not is_admin(user):
        raise ApiError("FORBIDDEN", "系统邮箱为平台级配置，仅管理员可操作", http_status=403)
    return user


def _smtp_view() -> dict:
    """序列化当前生效配置：系统配置 > 进程 env 合并视图；密码只回布尔，不回明文。"""
    fc = email_sender.load_file_config()
    import os
    env_host = os.getenv("ONTOLOGY_SMTP_HOST", "").strip()
    env_user = os.getenv("ONTOLOGY_SMTP_USER", "")
    host = (fc.get("host") or "").strip() or env_host
    port = fc.get("port")
    if port in (None, ""):
        port = int(os.getenv("ONTOLOGY_SMTP_PORT", "25") or 25)
    try:
        port = int(port)
    except (TypeError, ValueError):
        port = 25
    user = (fc.get("user") or "").strip() or env_user
    from_addr = (fc.get("from") or "").strip() or os.getenv("ONTOLOGY_SMTP_FROM", "") \
        or user or "ontology-platform@localhost"
    tls = fc.get("tls")
    if tls in (None, ""):
        tls = os.getenv("ONTOLOGY_SMTP_TLS", "")
    return {
        "configured": bool(host),
        "source": "system" if fc.get("host") else ("env" if env_host else "none"),
        "host": host,
        "port": port,
        "tls": str(tls).strip().lower() in ("1", "true", "yes"),
        "user": user,
        "from": from_addr,
        "password_configured": bool(email_sender.load_smtp_password()),
    }


@router.get("/api/system/smtp")
def get_smtp_config(request: Request):
    """读取系统邮箱配置（密码不回显，仅 password_configured 布尔）。仅 admin。"""
    _require_admin_user(request)
    return success(_smtp_view())


@router.put("/api/system/smtp")
def update_smtp_config(payload: SmtpConfigUpdate, request: Request):
    """保存系统邮箱配置。仅 admin；密码非空才写 credential_store。"""
    user = _require_admin_user(request)
    fc = email_sender.load_file_config()
    new_host = (payload.host or "").strip() if payload.host is not None else fc.get("host", "")
    new_user = (payload.user or "").strip() if payload.user is not None else fc.get("user", "")
    new_from = (payload.from_addr or "").strip() if payload.from_addr is not None else fc.get("from", "")
    new_port = payload.port if payload.port is not None else fc.get("port")
    if new_host and not new_port:
        raise ApiError("BAD_REQUEST", "配置 SMTP 主机时必须指定端口", http_status=400)
    if not new_host and (new_user or payload.password):
        raise ApiError("BAD_REQUEST", "未配置主机时账号/密码无效——请连同主机一起填写", http_status=400)
    if payload.password:
        save_secret(email_sender.SMTP_CONFIG_KEY, payload.password)
    elif payload.clear_password:
        email_sender.clear_smtp_password()
    email_sender.save_file_config({
        "host": new_host,
        "port": new_port or "",
        "tls": "1" if payload.tls else "",
        "user": new_user,
        "from": new_from,
    })
    audit_svc.record_from_request(
        request, "system_smtp_updated",
        target_type="system", target_id="smtp", target_name="系统邮箱",
        after={"host": new_host, "port": new_port, "tls": payload.tls,
               "user": new_user, "from": new_from,
               "password_changed": bool(payload.password)})
    return success(_smtp_view())


@router.post("/api/system/smtp/test")
def test_smtp_config(request: Request):
    """用当前生效配置发一封真实测试邮件（收件人=调用者本人邮箱）。仅 admin。"""
    user = _require_admin_user(request)
    to = (user.get("email") or "").strip()
    if not to:
        raise ApiError("BAD_REQUEST", "当前账号未登记邮箱，无法测试发送", http_status=400)
    if not email_sender.smtp_configured():
        raise ApiError("BAD_REQUEST", "SMTP 尚未配置，请先保存主机/端口等参数", http_status=400)
    from datetime import datetime, timezone
    ok = email_sender.send_email(
        to=to,
        subject="【本体平台】系统邮箱连通性测试",
        body=f"这是一封连通性测试邮件。\n收件人：{to}\n发送者：{user.get('username')}"
             f"（{datetime.now(timezone.utc).isoformat()}）",
        event_type="smtp_test",
    )
    audit_svc.record_from_request(
        request, "system_smtp_test_sent",
        target_type="system", target_id="smtp", target_name="系统邮箱",
        detail={"to": to, "ok": ok})
    return success({"sent": ok, "to": to})

