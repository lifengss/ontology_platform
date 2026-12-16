"""LLM 设置与连通性测试路由（用户级双层：我的 LLM / 平台默认）。

权限模型（2026-12-16 用户级隔离修复）：
- GET /settings        → 任何登录用户；返回本人有效配置（我的层 > 平台层），
  admin 额外返回 platform 段。
- GET /settings/reveal → scope=user（缺省）仅返回**本人**的 key；
  scope=platform 仅 admin，返回平台默认 key。他人/平台 key 一律不泄露。
- PUT /settings        → scope=user（缺省）：任何有写权限用户改自己的覆盖；
  scope=platform：仅 admin。
- POST /test           → 请求体显式参数优先（前端把当前表单值传上来），
  缺省用本人有效配置。
"""
from __future__ import annotations

import os
from typing import Any

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from ai_helper import reload_llm_config, test_connection
from ai_helper.config import get_llm_config
from core.responses import ApiError, success
from credential_store import delete_secret, save_secret
from logging_setup import get_logger
from tenant import current_user, is_admin

router = APIRouter(prefix="/api/llm", tags=["llm"])
logger = get_logger("api.llm")

_USER_FIELDS = ("provider", "model", "base_url", "temperature", "timeout", "max_tokens")


class LLMSettingsUpdate(BaseModel):
    scope: str | None = None  # user（缺省）/ platform
    provider: str | None = None
    model: str | None = None
    base_url: str | None = None
    temperature: float | None = Field(default=None, ge=0.0, le=2.0)
    timeout: int | None = Field(default=None, ge=1, le=600)
    max_tokens: int | None = Field(default=None, ge=1, le=65536)
    api_key: str | None = None  # 非空=更新；null/空串=不修改
    clear_api_key: bool = False  # True=清除该作用域的 key
    prompts: dict[str, str] | None = None


class LLMTestRequest(BaseModel):
    base_url: str | None = None
    model: str | None = None
    api_key: str | None = None
    timeout: int | None = 30
    scope: str | None = None  # user（缺省）/ platform：未显式传参时按该作用域生效配置


def _view(data: dict[str, Any], cfg, username: str | None, with_key_meta: bool) -> dict[str, Any]:
    """把一层配置数据序列化为前端视图。"""
    view: dict[str, Any] = {k: data.get(k) for k in _USER_FIELDS}
    if with_key_meta:
        view["api_key_configured"] = cfg.api_key_source(username) != "none"
        view["api_key_source"] = cfg.api_key_source(username)
    return view


@router.get("/settings")
def get_llm_settings(request: Request):
    """本人有效配置（我的层覆盖平台层）；admin 额外拿到 platform 段。"""
    user = current_user(request) or {}
    username = user.get("username")
    cfg = get_llm_config()
    admin = is_admin(user)
    effective = cfg.raw_for(username)
    out: dict[str, Any] = {
        "effective": _view(effective, cfg, username, with_key_meta=True),
        "mine": cfg.user_override(username) or None,
        "prompts": effective.get("prompts") or {},
        "is_admin": admin,
        "platform": None,
    }
    if admin:
        plat = cfg.platform_data()
        out["platform"] = {
            "view": _view(plat, cfg, None, with_key_meta=False),
            "api_key_configured": cfg.platform_api_key_configured(),
            "prompts": plat.get("prompts") or {},
        }
    return success(out)


@router.get("/settings/reveal")
def reveal_llm_api_key(request: Request,
                       scope: str = Query(default="user")):
    """返回 key 明文（供设置页回显）。

    scope=user：仅返回**本人**的 key（未配置本人 key 时返回空串+提示用平台默认）；
    scope=platform：仅 admin，返回平台默认 key。
    key 明文严禁写入日志。
    """
    user = current_user(request) or {}
    cfg = get_llm_config()
    if scope == "platform":
        if not is_admin(user):
            raise ApiError("FORBIDDEN", "查看平台默认 API key 需要管理员权限", http_status=403)
        key = cfg.platform_api_key() or ""
        return success({"scope": "platform", "api_key": key})
    username = user.get("username")
    if not username or username == "dev":
        # 鉴权关闭的 dev 单用户模式：平台 key 即本人 key
        return success({"scope": "user", "api_key": cfg.api_key("dev") or "",
                        "using_platform_default": False})
    own = cfg.user_api_key(username) or ""
    return success({"scope": "user", "api_key": own,
                    "using_platform_default": not bool(own)})


@router.put("/settings")
def update_llm_settings(payload: LLMSettingsUpdate, request: Request):
    """更新 LLM 配置。scope=user（缺省）改本人覆盖；scope=platform 仅 admin。"""
    user = current_user(request) or {}
    username = user.get("username") or "dev"
    cfg = get_llm_config()
    scope = (payload.scope or "user").lower()

    if scope == "platform":
        if not is_admin(user):
            raise ApiError("FORBIDDEN", "修改平台默认 LLM 配置需要管理员权限", http_status=403)
        data = dict(cfg.platform_data())
        for key in _USER_FIELDS:
            value = getattr(payload, key)
            if value is not None:
                data[key] = value
        if payload.prompts is not None:
            data.setdefault("prompts", {})
            data["prompts"].update(payload.prompts)
        cfg.save(data)
        if payload.api_key is not None and payload.api_key.strip():
            save_secret("LLM_API_KEY", payload.api_key.strip())
        elif payload.clear_api_key:
            delete_secret("LLM_API_KEY")
    else:
        if scope not in ("", "user"):
            raise ApiError("VALIDATION_ERROR", "scope 只能是 user 或 platform", http_status=422)
        mine = dict(cfg.user_override(username))
        for key in _USER_FIELDS:
            value = getattr(payload, key)
            if value is not None:
                mine[key] = value
        if payload.prompts is not None:
            prompts = dict(mine.get("prompts") or {})
            prompts.update(payload.prompts)
            mine["prompts"] = prompts
        cfg.save_user_override(username, mine)
        key_name = f"LLM_API_KEY_{username}"
        if payload.api_key is not None and payload.api_key.strip():
            save_secret(key_name, payload.api_key.strip())
        elif payload.clear_api_key:
            delete_secret(key_name)

    reload_llm_config()
    logger.info("LLM settings updated scope=%s by=%s", scope or "user", username)
    return success({"saved": True, "scope": scope or "user"})


@router.post("/test")
def test_llm_connection(payload: LLMTestRequest | None = None, request: Request = None):
    """测试 LLM 连通性。优先使用请求体中的参数，否则按 scope 作用域的生效配置。

    request 由 FastAPI 注入（非 body 字段）；保留默认 None 以便直接函数调用。
    """
    req = payload or LLMTestRequest()
    cfg = get_llm_config()
    user = current_user(request) or {} if request else {}
    scope = (req.scope or "user").lower()
    if scope == "platform" and is_admin(user):
        plat = cfg.platform_data()
        default_key = cfg.platform_api_key()
        default_url = os.getenv("LLM_BASE_URL") or os.getenv("LLM_ENDPOINT") or str(plat.get("base_url") or "http://localhost:11434/v1")
        default_model = str(plat.get("model") or os.getenv("LLM_MODEL") or "default")
    else:
        default_key = cfg.api_key()  # 当前用户生效（个人 > 平台）
        default_url = cfg.base_url()
        default_model = cfg.model
    result = test_connection(
        base_url=req.base_url or default_url,
        model=req.model or default_model,
        api_key=req.api_key or default_key,
        timeout=req.timeout or cfg.timeout,
    )
    return success(result)


@router.get("/env-hints")
def get_env_hints():
    """返回当前 .env 中读取到的非敏感 LLM 配置（用于前端回显 base_url 与 model，不返回 key）。"""
    return success({
        "LLM_BASE_URL": os.getenv("LLM_BASE_URL", ""),
        "LLM_ENDPOINT": os.getenv("LLM_ENDPOINT", ""),
        "LLM_MODEL": os.getenv("LLM_MODEL", ""),
        "LLM_API_KEY": bool(os.getenv("LLM_API_KEY") or os.getenv("OPENAI_API_KEY")),
    })
