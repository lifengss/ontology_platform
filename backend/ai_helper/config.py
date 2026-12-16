"""LLM 配置管理：.env 存 secrets，llm_config.json 存非敏感运行时配置。

双层模型（V2.0.0 后，用户级隔离）：
- **平台层**（默认）：`data/llm_config.json` + `secrets/LLM_API_KEY.json`
  由 admin 维护；所有用户未配置个人层时的回退。
- **用户层**（覆盖）：`data/shared/llm_user_configs.json`（JsonStore keyed by
  user_id）+ `secrets/LLM_API_KEY_<username>.json`。
  每个用户独立维护自己的 endpoint/model/key；个人层存在的字段覆盖平台层，
  缺失字段回退到平台层。

请求上下文感知：通过 `set_current_llm_user(user)` 在鉴权中间件里把当前
登录用户写入 contextvar，LLMConfig 属性动态解析"用户层 > 平台层"。后台/
MCP 等无请求上下文场景（contextvar 未设置）→ 回退平台层。
"""
from __future__ import annotations

import json
import os
from contextvars import ContextVar
from pathlib import Path
from typing import Any

from config import get_settings
from core.storage import JsonStore

_current_llm_user: ContextVar[dict[str, Any] | None] = ContextVar(
    "_current_llm_user", default=None
)


def set_current_llm_user(user: dict[str, Any] | None) -> None:
    """由鉴权中间件调用；把当前请求身份写入 contextvar。"""
    _current_llm_user.set(user)


def get_current_llm_user() -> dict[str, Any] | None:
    return _current_llm_user.get()


class LLMConfig:
    """LLM 运行时配置（非敏感部分）与 secrets 桥接；属性级解析用户/平台双层。"""

    def __init__(self, config_path: str | None = None) -> None:
        self._config_path = config_path or os.path.join(get_settings().data_dir, "llm_config.json")
        self._user_store_obj: JsonStore | None = None  # 惰性初始化（避免模块加载期副作用）
        self._defaults: dict[str, Any] = {
            "provider": "openai_compatible",
            "model": "default",
            "temperature": 0.2,
            "timeout": 120,
            "max_tokens": 4096,
            "prompts": {
                "ontology_generation": (
                    "你是企业业务本体建模专家。请根据以下业务描述，生成一个结构化的本体定义。\n\n"
                    "业务描述：\n{text}\n\n"
                    "请只返回如下 JSON 格式，不要返回任何解释或 markdown 代码块外的内容：\n"
                    "{...}"
                ),
                "instance_extraction": (
                    "你是知识抽取专家。请根据以下本体定义和文本，抽取实例。"
                ),
                "reverse_engineering": (
                    "你是数据建模专家。请根据以下表结构/DDL/JSON 样本，反向工程生成本体。"
                ),
                "kg_construction": (
                    "你是知识图谱构建专家。请根据以下文档提取实体与关系。"
                ),
            },
        }
        self._data = self._load()

    # ---------------- 存储 ----------------

    def _get_user_store(self) -> JsonStore:
        if self._user_store_obj is None:
            self._user_store_obj = JsonStore("llm_user_configs", project_id="_shared")
        return self._user_store_obj

    def _load(self) -> dict[str, Any]:
        path = Path(self._config_path)
        if path.exists():
            try:
                with path.open("r", encoding="utf-8") as f:
                    loaded = json.load(f)
                return {**self._defaults, **loaded}
            except Exception:  # noqa: BLE001
                return dict(self._defaults)
        return dict(self._defaults)

    def save(self, data: dict[str, Any] | None = None) -> None:
        """保存**平台层**（admin 操作）。"""
        if data is not None:
            self._data = {**self._defaults, **data}
        path = Path(self._config_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8") as f:
            json.dump(self._data, f, ensure_ascii=False, indent=2)

    # ---------------- 用户层存取 ----------------

    def _current_username(self) -> str | None:
        user = get_current_llm_user()
        if not user:
            return None
        return user.get("username") or None

    def user_override(self, username: str | None = None) -> dict[str, Any]:
        """读取用户层的非敏感覆盖（key 不在这里）。无记录返回空 dict。"""
        name = username or self._current_username()
        if not name:
            return {}
        recs = self._get_user_store().find(lambda r: r.get("username") == name)
        return dict(recs[0].get("config") or {}) if recs else {}

    def save_user_override(self, username: str, config: dict[str, Any]) -> None:
        """保存/更新用户层非敏感覆盖。config 只含用户层支持的字段。"""
        store = self._get_user_store()
        existing = store.find(lambda r: r.get("username") == username)
        existing = existing[0] if existing else None
        if existing:
            store.update(existing["id"], {"config": config})
        else:
            store.insert({"id": f"llm_user_{username}", "username": username, "config": config})

    def delete_user_override(self, username: str) -> None:
        recs = self._get_user_store().find(lambda r: r.get("username") == username)
        rec = recs[0] if recs else None
        if rec:
            self._get_user_store().delete(rec["id"])

    # ---------------- 双层解析（核心） ----------------

    def _effective_data(self, username: str | None = None) -> dict[str, Any]:
        """用户层覆盖平台层：仅用户层存在且非空的字段生效。"""
        base = self._data
        ov = self.user_override(username) if username else (
            self.user_override(self._current_username()) if self._current_username() else {}
        )
        merged = dict(base)
        for k, v in ov.items():
            if v is None:
                continue
            if k == "prompts" and isinstance(v, dict):
                prompts = dict(base.get("prompts") or {})
                prompts.update(v)
                merged["prompts"] = prompts
            else:
                merged[k] = v
        return merged

    def platform_data(self) -> dict[str, Any]:
        """平台层（admin 视角，不受当前用户影响）。"""
        return self._data

    def raw_for(self, username: str | None = None) -> dict[str, Any]:
        """按用户名取有效配置；username=None → 用当前请求上下文。"""
        return self._effective_data(username)

    @property
    def raw(self) -> dict[str, Any]:
        return self._effective_data()

    @property
    def provider(self) -> str:
        return str(self._effective_data().get("provider", self._defaults["provider"]))

    @property
    def model(self) -> str:
        eff = self._effective_data()
        return str(eff.get("model") or os.getenv("LLM_MODEL", self._defaults["model"]))

    @property
    def temperature(self) -> float:
        return float(self._effective_data().get("temperature", self._defaults["temperature"]))

    @property
    def timeout(self) -> int:
        return int(self._effective_data().get("timeout", self._defaults["timeout"]))

    @property
    def max_tokens(self) -> int:
        return int(self._effective_data().get("max_tokens", self._defaults["max_tokens"]))

    @property
    def prompts(self) -> dict[str, str]:
        return self._effective_data().get("prompts", self._defaults["prompts"])

    def get_prompt(self, name: str) -> str:
        return self.prompts.get(name, self._defaults["prompts"].get(name, ""))

    def base_url(self, override: str | None = None) -> str:
        """当前用户生效 base_url：用户层 > 平台层 > env > 默认。

        用户层/平台层是运行期设置（设置页保存），优先级高于部署期 env，
        保证「每个人独立设置自己的 endpoint」真正生效。
        """
        if override:
            return override.rstrip("/")
        eff = self._effective_data()
        if eff.get("base_url"):
            return str(eff["base_url"]).rstrip("/")
        env_val = os.getenv("LLM_BASE_URL") or os.getenv("LLM_ENDPOINT")
        if env_val:
            return env_val.rstrip("/")
        return "http://localhost:11434/v1"

    def _user_key(self, username: str | None) -> str | None:
        """用户层 API key：secrets/LLM_API_KEY_<username>.json。"""
        if not username:
            return None
        from credential_store import load_secret
        return load_secret(f"LLM_API_KEY_{username}")

    def api_key(self, username: str | None = None) -> str | None:
        """用户层 key > env LLM_API_KEY > 平台文件 LLM_API_KEY > env OPENAI_API_KEY > 平台文件 OPENAI_API_KEY。

        username=None 时按当前请求上下文解析；显式传入则按该用户（admin 视角）。
        """
        from credential_store import load_secret
        name = username if username is not None else self._current_username()
        if name:
            ukey = self._user_key(name)
            if ukey:
                return ukey
        key = os.getenv("LLM_API_KEY")
        if key:
            return key
        key = load_secret("LLM_API_KEY")
        if key:
            return key
        key = os.getenv("OPENAI_API_KEY")
        if key:
            return key
        key = load_secret("OPENAI_API_KEY")
        return key or None

    def api_key_source(self, username: str | None = None) -> str:
        """描述 key 生效来源：user / env / file / openai_env / openai_file / none。"""
        from credential_store import load_secret
        name = username if username is not None else self._current_username()
        if name and self._user_key(name):
            return "user"
        if os.getenv("LLM_API_KEY"):
            return "env"
        if load_secret("LLM_API_KEY"):
            return "file"
        if os.getenv("OPENAI_API_KEY"):
            return "openai_env"
        if load_secret("OPENAI_API_KEY"):
            return "openai_file"
        return "none"

    # ---------------- 平台层 key 专用接口（admin 视角，不走用户上下文） ----------------

    def platform_api_key(self) -> str | None:
        """平台默认 key（env LLM_API_KEY > 平台文件 > env OPENAI_API_KEY > OPENAI 文件）。"""
        from credential_store import load_secret
        key = os.getenv("LLM_API_KEY")
        if key:
            return key
        key = load_secret("LLM_API_KEY")
        if key:
            return key
        key = os.getenv("OPENAI_API_KEY")
        if key:
            return key
        key = load_secret("OPENAI_API_KEY")
        return key or None

    def platform_api_key_configured(self) -> bool:
        return self.platform_api_key() is not None

    def user_api_key(self, username: str) -> str | None:
        """某用户的个人 key（不含回退）。"""
        return self._user_key(username)

    def headers(self) -> dict[str, str]:
        h: dict[str, str] = {"Content-Type": "application/json", "Accept": "application/json"}
        key = self.api_key()
        if key:
            h["Authorization"] = f"Bearer {key}"
        return h


_llm_config: LLMConfig | None = None


def get_llm_config() -> LLMConfig:
    global _llm_config
    if _llm_config is None:
        _llm_config = LLMConfig()
    return _llm_config


def reload_llm_config() -> LLMConfig:
    global _llm_config
    _llm_config = LLMConfig()
    return _llm_config
