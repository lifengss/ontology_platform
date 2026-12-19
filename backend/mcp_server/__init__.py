"""mcp_server：由本体 Schema 按项目自动生成工具，双传输挂载 /mcp/{project_id}（VS6）。

工具契约（对外 Agent 可读）：
- ontology_query: 读本体 TBox，无副作用
- inference_trace: 读推理链路，无副作用
- instance_get: 读实例 ABox，无副作用（limit 默认 50 / 上限 200，offset 翻页，fields 投影）
- term_lookup: 数据字典联邦查询（词条解析→多外部系统并行查询→语义归一合并），无副作用；
  歧义/成本确认以结构化 JSON 返回（status=needs_disambiguation / cost_confirmation_required），
  词条不存在或全部系统失败 raise ToolError（TERM_NOT_FOUND / FEDERATED_QUERY_FAILED）
- action_invoke: 写外部系统，需确认令牌，有副作用

MCP 接入层修复（2026-10-28，docs/平台修改建议-MCP接入层修复.md）：
- P0-1 双传输：Streamable HTTP（2025-03-26/2025-06-18，推荐）+ SSE（2024-11-05 兼容）。
  Streamable 走原始 ASGI（McpStreamableMiddleware 拦截 POST/DELETE /mcp/{pid}、
  GET /mcp/{pid} 带 Mcp-Session-Id）；SSE 兼容路径 GET（Accept: text/event-stream 且无
  session 头）+ POST /mcp/{pid}/messages/ 保留。
- P0-2 连接即注册修复：只有"已发布"项目可连接，未发布 404 NOT_PUBLISHED（不再凭空注册）；
  Bearer token 或 ?token= 鉴权，缺失/无效 401 UNAUTHORIZED；内存驻留项目上限
  MCP_MAX_PROJECTS + 30 分钟空闲回收；Streamable 会话内置 30 分钟空闲超时（SDK 内建，
  过期后旧 session id 404，客户端重走 initialize）。
- P0-3 发布态持久化：JsonStore("mcp_published", project_id) 落盘，启动自动恢复，
  重启后发布态不丢；工具层校验发布态——未发布的 ontology_id 返回 isError NOT_PUBLISHED。
- P1-5 错误语义：业务错误一律 raise ToolError → MCP result isError=true，
  文本 "CODE: message"（NOT_FOUND/NOT_PUBLISHED/AMBIGUOUS/UNAUTHORIZED/INVALID_ARGUMENT/TOO_LARGE）。

依赖 mcp>=2（MCPServer，即原 FastMCP；低层 Server 属性 _lowlevel_server）。
"""
from __future__ import annotations

import asyncio
import contextvars
import hashlib
import json
import logging
import os
import re
import secrets
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from collections import deque
from typing import Any
from urllib.parse import parse_qs

from action_engine import ActionEngine
from config import get_settings
from core.storage import JsonStore
from core.trace import (  # V2-22 过程链 trace（M4-J）
    make_instance_get_steps,
    make_instance_upsert_steps,
    make_capability_steps,
    make_action_steps,
    record_trace,
    build_result_digest,  # V3.0 FP-A05 出口摘要
)
from fastapi.responses import JSONResponse
from lineage import build_instance_lineage  # V2-08 细粒度血缘（M3-B）
from logging_setup import get_logger

logger = get_logger("mcp_server")

# ---- 接入层参数（P0-2 / P1-4） ----
MCP_MAX_PROJECTS = 100              # 内存驻留项目端点上限（超限淘汰最久空闲）
MCP_IDLE_TIMEOUT = 30 * 60          # 项目端点空闲回收（秒）；发布态在磁盘，随时可再建
MCP_SESSION_IDLE_TIMEOUT = 30 * 60  # Streamable 会话空闲超时（SDK 内建，过期 404）
MCP_MAX_SESSIONS = 100              # 单项目 Streamable 并发会话上限
MAX_SSE_SESSIONS = 200              # SSE 兼容路径全局会话引用上限（超了丢最旧引用）
INSTANCE_DEFAULT_LIMIT = 50         # instance_get 默认条数（P1-4）
INSTANCE_MAX_LIMIT = 200            # instance_get 单页上限（P1-4）
INSTANCE_UPSERT_MAX_ITEMS = 500     # instance_upsert 单批行数上限（防超大请求/上下文）

# ---- 错误码（P1-5）：工具错误文本统一 "CODE: message" ----
ERR_NOT_FOUND = "NOT_FOUND"
ERR_NOT_PUBLISHED = "NOT_PUBLISHED"
ERR_AMBIGUOUS = "AMBIGUOUS"
ERR_UNAUTHORIZED = "UNAUTHORIZED"
ERR_INVALID_ARGUMENT = "INVALID_ARGUMENT"
ERR_TOO_LARGE = "TOO_LARGE"
ERR_TERM_NOT_FOUND = "TERM_NOT_FOUND"            # term_lookup：数据字典无匹配词条（不猜测）
ERR_FEDERATED_FAILED = "FEDERATED_QUERY_FAILED"  # term_lookup：全部覆盖系统查询失败
ERR_CAPABILITY_FAILED = "CAPABILITY_FAILED"      # capability_call：能力执行/定义业务失败
ERR_NO_STABLE_KEY = "NO_STABLE_KEY"              # instance_upsert：对象无业务主键（stable_key），无法按键定位

SESSION_ID_HEADER = "mcp-session-id"

# ---- V3.0 A 批（FP-A01/A02/A09）：用户级 token + 权限交集收敛 ----
# 主凭证 = 用户级 token（Authorization: Bearer mcp_ut_*，证明"人"的身份，A01/A02）；
# 载体 = 服务账号 token（可选，X-MCP-Service 头，提供 role/scopes 上界）。
# 红线①：机器身份（裸服务账号 token）单独一律 401；
# 红线②：最终权限 = 用户有效动作 ∩ 载体 role/scopes ∩ 项目可见性（四层交集）；
# 红线③：X-User-* header 永不采信（自报身份不进授权/审计主体）。
MCP_SERVICE_CARRIER_HEADER = "x-mcp-service"
MCP_REQUEST_CTX: contextvars.ContextVar = contextvars.ContextVar("mcp_request_ctx", default=None)

# ---- P1 MCP 服务账号（2026-11-26，docs/多租户权限修复方案.md §P1） ----
# 写侧工具（有副作用）：仅 role=execute 服务账号可调用；role=read 只暴露查询类。
WRITE_TOOLS = {"action_invoke", "capability_call", "instance_upsert"}
SERVICE_ACCOUNT_ROLES = ("read", "execute")
# 服务账号存储名（JsonStore，按 project 分区）
SERVICE_ACCOUNT_STORE = "mcp_service_accounts"
# legacy 静态 token 迁移窗口截止（默认 2027-01-25，env ONTOLOGY_MCP_LEGACY_TOKEN_CUTOFF 可覆盖，YYYY-MM-DD）
DEFAULT_LEGACY_TOKEN_CUTOFF = "2027-01-25"


def sha256_hex(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


class UserCtx:
    """V3.0 FP-A09：每次调用实时重算的用户授权上下文（不缓存授权结论）。

    - user：登录用户记录（auth.get_user 实时读取，含 role/grants）；
    - acct：载体服务账号（可空——仅用户级 token 无载体时，工具层上界=全部启用工具）；
    - actions：有效动作集 = 用户 effective_project_actions ∩ 载体角色允许动作；
    - project_ok：tenant.can_access_project 判定；
    - visible_ontologies：tenant.schema_visible 收敛后的可见本体集合（scopes 上界）。
    """

    __slots__ = ("user", "acct", "actions", "project_ok", "visible_ontologies", "token_rec")

    def __init__(self, user: dict | None, acct: dict | None, actions: list[str],
                 project_ok: bool, visible_ontologies: set[str],
                 token_rec: dict | None = None) -> None:
        self.user = user
        self.acct = acct
        self.actions = actions or []
        self.project_ok = bool(project_ok)
        self.visible_ontologies = visible_ontologies or set()
        self.token_rec = token_rec

    @property
    def user_id(self) -> str | None:
        return (self.user or {}).get("id")

    @property
    def username(self) -> str | None:
        return (self.user or {}).get("username")

    @property
    def dept(self) -> str:
        return str((self.user or {}).get("department") or "")

    @property
    def role(self) -> str:
        return str((self.user or {}).get("role") or "")

    def can_write_tools(self) -> bool:
        """工具层①：写类工具要求用户有效动作含 write/review（红线②）。"""
        return bool({"write", "review"} & set(self.actions))


def _parse_iso(ts) -> datetime | None:
    """宽松解析 ISO 时间（容忍 Z 后缀 / 无时区→按 UTC）。失败返回 None。"""
    if not ts:
        return None
    try:
        s = str(ts).strip().replace("Z", "+00:00")
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except Exception:  # noqa: BLE001
        return None


def legacy_token_cutoff() -> datetime:
    """legacy 静态 token 迁移窗口截止时间（UTC）。过期后 legacy 一律 401。"""
    raw = (os.environ.get("ONTOLOGY_MCP_LEGACY_TOKEN_CUTOFF")
           or DEFAULT_LEGACY_TOKEN_CUTOFF).strip()
    dt = _parse_iso(raw)
    if dt is None:
        dt = _parse_iso(DEFAULT_LEGACY_TOKEN_CUTOFF)
    return dt or datetime(2027, 1, 25, tzinfo=timezone.utc)


def is_expired(ts) -> bool:
    dt = _parse_iso(ts)
    return dt is not None and dt < datetime.now(timezone.utc)


def generate_service_token() -> str:
    """服务账号 token 明文（仅创建/换发时返回一次，存储只留 sha256）。"""
    return "mcp_sa_" + secrets.token_urlsafe(32)


# 带 ontology_id 参数的工具（scopes 过滤时参数必须落在允许集内）
ONTOLOGY_ID_TOOLS = {"ontology_query", "inference_trace", "instance_get", "quality_health",
                      "instance_upsert", "reverse_lookup", "knapsack_solve"}  # V3.0 G02 +2
# 双本体对工具（ontology_a/ontology_b 各自须落在 scopes 内；scopes 下禁止空参枚举）
CANDIDATE_PAIR_TOOLS = {"alignment_candidates"}


def _filter_tools_in_jsonrpc(data, allowed: set) -> bool:
    """就地过滤 JSON-RPC 响应（单对象或 batch 数组）中 result.tools 至 allowed 集内。"""
    changed = False

    def _filter_result(res):
        nonlocal changed
        if isinstance(res, dict) and isinstance(res.get("tools"), list):
            kept = [t for t in res["tools"] if isinstance(t, dict) and t.get("name") in allowed]
            if kept != res["tools"]:
                changed = True
            res["tools"] = kept

    if isinstance(data, dict) and "result" in data:
        _filter_result(data["result"])
    elif isinstance(data, list):
        for d in data:
            if isinstance(d, dict) and "result" in d:
                _filter_result(d["result"])
    return changed


def _replay_receive(body: bytes, original_receive):
    """构造可重放的 ASGI receive：首次调用回放已缓冲的请求体，之后**委托原始 receive**。

    body 之后的委托保持真实 ASGI 契约：阻塞直到客户端真正断开才回 http.disconnect。
    （若此处直接伪造 http.disconnect，SDK 会认为客户端已断开，SSE 响应流被提前终止→空 body。）
    """
    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return await original_receive()

    return receive


async def _send_json_rpc_response(send, payload) -> None:
    """以 application/json 发送 JSON-RPC 响应（单对象或 batch 数组）。"""
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    await send({"type": "http.response.start", "status": 200,
                "headers": [(b"content-type", b"application/json"),
                            (b"content-length", str(len(body)).encode())]})
    await send({"type": "http.response.body", "body": body, "more_body": False})


class _ScopedSend:
    """P1：服务账号 send 包装——tools/list 响应过滤到 allowed 工具集。

    - application/json：有限响应整体缓冲后重写；超 2MB 或解析失败放行（fail-open，
      发布态/项目级校验在工具层兜底）；
    - text/event-stream：Streamable 长连接流不能缓冲到流尾（会卡死），改为按完整
      SSE 事件（\\n\\n 收尾）逐个处理：仅首个携带 result.tools 的响应被过滤，
      之后原样透传（含服务端后续推送的 notification）。
    """

    _MAX_BUFFER = 2_000_000

    def __init__(self, send, allowed: set):
        self._send = send
        self._allowed = allowed
        self._buffer = b""
        self._content_type = ""
        self._sse_filtered = False
        self._disabled = False  # 超大 body 放行后关闭重写

    async def __call__(self, message):
        mtype = message.get("type")
        if mtype == "http.response.start":
            headers = {k.decode("latin-1").lower(): v.decode("latin-1")
                       for k, v in message.get("headers", [])}
            self._content_type = headers.get("content-type", "")
            await self._send(message)
            return
        if mtype != "http.response.body" or self._disabled:
            await self._send(message)
            return
        chunk = message.get("body", b"")
        more = message.get("more_body", False)
        if self._content_type.startswith("application/json"):
            self._buffer += chunk
            if len(self._buffer) > self._MAX_BUFFER:
                # 超缓冲上限：原样放行并关闭重写
                await self._send({"type": "http.response.body", "body": self._buffer,
                                  "more_body": True})
                self._buffer = b""
                self._disabled = True
                if not more:
                    await self._send({"type": "http.response.body", "body": b"", "more_body": False})
                return
            if more:
                return
            body = self._rewrite_json(self._buffer)
            self._buffer = b""
            await self._send({"type": "http.response.body", "body": body, "more_body": False})
            return
        # SSE / 其它：事件级流式过滤。
        # 注意：SDK（sse-starlette）事件以 CRLF（\r\n\r\n）收尾，须双分隔符识别，
        # 否则 find(b"\n\n") 恒 -1 → 过滤静默失效（tools/list 越权泄露）。
        self._buffer += chunk
        out = b""
        while True:
            idx_lf = self._buffer.find(b"\n\n")
            idx_crlf = self._buffer.find(b"\r\n\r\n")
            cands = [i for i in (idx_lf, idx_crlf) if i >= 0]
            if not cands:
                break
            idx = min(cands)
            sep_len = 4 if self._buffer[idx:idx + 2] == b"\r\n" else 2
            event, self._buffer = self._buffer[:idx + sep_len], self._buffer[idx + sep_len:]
            out += self._filter_sse_event(event)
        if out:
            await self._send({"type": "http.response.body", "body": out, "more_body": True})
        if not more:
            if self._buffer:
                await self._send({"type": "http.response.body", "body": self._buffer,
                                  "more_body": False})
                self._buffer = b""
            else:
                await self._send({"type": "http.response.body", "body": b"", "more_body": False})

    def _rewrite_json(self, body: bytes) -> bytes:
        try:
            data = json.loads(body)
        except Exception:  # noqa: BLE001
            return body
        if _filter_tools_in_jsonrpc(data, self._allowed):
            return json.dumps(data, ensure_ascii=False).encode("utf-8")
        return body

    def _filter_sse_event(self, event: bytes) -> bytes:
        if self._sse_filtered or b"\"tools\"" not in event:
            return event
        # 按事件实际行分隔符切分/重组（CRLF 事件不能按 LF 重组，会破坏 SSE 帧结构）
        sep = b"\r\n" if b"\r\n" in event else b"\n"
        out_lines = []
        for ln in event.split(sep):
            if ln.startswith(b"data:"):
                try:
                    data = json.loads(ln[5:].strip())
                except Exception:  # noqa: BLE001
                    data = None
                if data is not None and _filter_tools_in_jsonrpc(data, self._allowed):
                    out_lines.append(b"data: " + json.dumps(data, ensure_ascii=False).encode())
                    self._sse_filtered = True
                    continue
            out_lines.append(ln)
        return sep.join(out_lines)


class _UserScopedSend(_ScopedSend):
    """V3.0 A 批：用户级 token 请求的响应侧包装（在 _ScopedSend 之上扩展）。

    - tools/list 过滤（继承）；
    - tools/call 响应：出口摘要 result_digest（FP-A05）+ 低权用户敏感字段掩码
      （FP-A07/VA21）+ 敏感命中/超阈告警（VA19/VA20）+ 13 字段审计落盘
      （FP-A04/VA10——审计在响应完成后写，digest/latency 完整）。
    """

    def __init__(self, send, allowed: set, *, server: "McpServer", project_id: str,
                 ctx: "UserCtx", calls: dict, t0: float) -> None:
        super().__init__(send, allowed)
        self._server = server
        self._project_id = project_id
        self._ctx = ctx
        self._calls = calls          # jsonrpc id -> (tool, args)
        self._t0 = t0

    def _on_tool_response(self, data: dict) -> None:
        """tools/call 完整响应钩子：摘要 → 告警 → 脱敏 → 审计。返回是否修改了响应数据。

        顺序刻意先算 digest 再掩码：result_digest 保留真实敏感命中计数（VA14/VA22），
        掩码只作用于回传给客户端的数据（VA21，低权不见敏感值）。
        """
        try:
            call_id = data.get("id")
            tool, args = self._calls.get(call_id, ("", {}))
            if not tool:
                return False
            result = data.get("result")
            content = (result or {}).get("content") if isinstance(result, dict) else None
            payload: Any = result
            if isinstance(content, list) and content:
                first = content[0]
                if isinstance(first, dict) and "text" in first:
                    try:
                        payload = json.loads(first["text"])
                    except Exception:  # noqa: BLE001
                        payload = first.get("text")
            ontology_id = (args or {}).get("ontology_id") or (args or {}).get("ontology_a")
            sensitive = self._server._sensitive_fields(self._project_id, ontology_id) \
                if ontology_id else set()
            # V3.0 FP-F02：mask_rule 叠加（masked=***/hidden=删键，MCP 出口生效）
            from core.edit_policy import apply_mask_rules, mask_rules
            try:
                _ont = self._server._ontologies(self._project_id).get(
                    _resolve_ontology_id(self._server, self._project_id, ontology_id)
                    if ontology_id else "") or {}
                _rules = mask_rules(_ont)
            except Exception:  # noqa: BLE001
                _rules = {}
            if _rules and not self._ctx.can_write_tools() and isinstance(payload, dict):
                payload = apply_mask_rules(payload, _rules)
                if isinstance(content, list) and content and isinstance(content[0], dict) \
                        and "text" in content[0]:
                    try:
                        content[0]["text"] = json.dumps(payload, ensure_ascii=False)
                    except Exception:  # noqa: BLE001
                        pass
            digest = build_result_digest(payload, ontology_id=ontology_id,
                                         sensitive_fields=sensitive)
            # 敏感命中/超阈告警（VA19/VA20）
            hit_fields = [k for k, v in (digest.get("sensitive_fields") or {}).items() if v]
            if hit_fields:
                try:
                    from notification.alerts import maybe_emit_sensitive_alert
                    maybe_emit_sensitive_alert(
                        who=self._ctx.username or "-", what=tool, which=str(ontology_id or ""),
                        hit_fields=hit_fields,
                        row_count=int(digest.get("row_count") or 0),
                        project_id=self._project_id)
                except Exception:  # noqa: BLE001
                    logger.exception("sensitive alert 发送失败")
            changed = False
            # 低权用户敏感字段掩码（VA21：viewer 不见敏感值——响应内数据置掩码）
            if sensitive and not self._ctx.can_write_tools():
                masked = _mask_sensitive_payload(payload, sensitive)
                if masked is not payload or isinstance(payload, (dict, list)):
                    payload = masked
                    changed = True
                if isinstance(content, list) and content and isinstance(content[0], dict) \
                        and "text" in content[0]:
                    try:
                        content[0]["text"] = json.dumps(payload, ensure_ascii=False)
                    except Exception:  # noqa: BLE001
                        pass
                # structuredContent 内的文本副本同样掩码（VA21 双保险，防旁路泄露）
                sc = (result or {}).get("structuredContent") if isinstance(result, dict) else None
                if isinstance(sc, dict) and isinstance(sc.get("result"), str):
                    try:
                        sc_payload = json.loads(sc["result"])
                        sc["result"] = json.dumps(
                            _mask_sensitive_payload(sc_payload, sensitive),
                            ensure_ascii=False)
                    except Exception:  # noqa: BLE001
                        pass
            latency_ms = int((time.monotonic() - self._t0) * 1000)
            self._server._audit_mcp_call(
                self._ctx.acct, self._project_id, tool, args, ctx=self._ctx,
                result_digest=digest, latency_ms=latency_ms, channel="streamable-http")
            return changed
        except Exception:  # noqa: BLE001——审计/摘要失败不阻断响应
            logger.exception("mcp tools/call 响应钩子失败 project_id=%s", self._project_id)
            return False

    def _rewrite_json(self, body: bytes) -> bytes:
        try:
            data = json.loads(body)
        except Exception:  # noqa: BLE001
            return body
        if isinstance(data, dict) and data.get("result") is not None \
                and isinstance(self._calls, dict) and data.get("id") in self._calls:
            changed = self._on_tool_response(data)
            if changed:
                # 掩码发生：整体重组响应体（VA21，防明文旁路）
                return json.dumps(data, ensure_ascii=False).encode("utf-8")
        if _filter_tools_in_jsonrpc(data, self._allowed):
            return json.dumps(data, ensure_ascii=False).encode("utf-8")
        return body

    def _filter_sse_event(self, event: bytes) -> bytes:
        if b'"result"' in event and b'"tools"' not in event and self._calls:
            sep = b"\r\n" if b"\r\n" in event else b"\n"
            changed = False
            out_lines = []
            for ln in event.split(sep):
                if ln.startswith(b"data:"):
                    try:
                        data = json.loads(ln[5:].strip())
                    except Exception:  # noqa: BLE001
                        data = None
                    if isinstance(data, dict) and isinstance(data.get("result"), dict) \
                            and data.get("id") in self._calls:
                        if self._on_tool_response(data):
                            changed = True
                        out_lines.append(b"data: " + json.dumps(data, ensure_ascii=False).encode())
                        continue
                out_lines.append(ln)
            if changed:
                # 掩码发生：重组事件流（VA21，防明文旁路）
                return sep.join(out_lines)
        return super()._filter_sse_event(event)


def _mask_sensitive_payload(payload: Any, sensitive: set[str]) -> Any:
    """低权用户响应敏感字段掩码（VA21）：命中字段值置 "***"（保留键，隐值不隐键）。"""
    if not sensitive or not isinstance(payload, dict):
        return payload

    def _mask_rows(rows: Any) -> Any:
        if not isinstance(rows, list):
            return rows
        out = []
        for r in rows:
            if isinstance(r, dict):
                r = dict(r)
                inst = r.get("instance")
                if isinstance(inst, dict):
                    inst = dict(inst)
                    for f in sensitive:
                        if f in inst and inst.get(f) not in (None, ""):
                            inst[f] = "***"
                    r["instance"] = inst
                for f in sensitive:
                    if f in r and r.get(f) not in (None, ""):
                        r[f] = "***"
                out.append(r)
            else:
                out.append(r)
        return out

    p = dict(payload)
    for key in ("items", "records", "instances", "results"):
        if isinstance(p.get(key), list):
            p[key] = _mask_rows(p[key])
    return p


# P-02 借鉴补丁：对外工具契约元数据（外部 Agent 可静态判断读写/副作用）
TOOLS_CONTRACT = {
    "ontology_query": {
        "reads": ["本体TBox", "实例ABox"], "writes": [],
        "preconditions": ["本体已加载且非空", "本体已发布"],
        "postconditions": ["仅返回被授权命名图内的结果"], "side_effect": False,
    },
    "inference_trace": {
        "reads": ["推理结论", "推导路径"], "writes": [],
        "preconditions": ["已执行过推理快照", "本体已发布"],
        "postconditions": ["返回可追溯的推导链"], "side_effect": False,
    },
    "instance_get": {
        "reads": ["实例ABox"], "writes": [],
        "preconditions": ["本体已发布"],
        "postconditions": ["返回实例及其溯源标记（含外部MCP来源着色）",
                           "V2-22 include_trace=true 时返回 process_trace（统一过程链，steps），过程链恒落库（append-only）"],
        "side_effect": False,
    },
    "instance_upsert": {
        "reads": ["实例ABox", "本体TBox（stable_key/属性定义/校验）"],
        "writes": ["实例ABox（按 stable_key 合并更新或新增）", "实例变更审计", "能力结果 stale 标记"],
        "preconditions": ["本体已发布", "对象已定义 stable_key（业务主键）", "items 非空且 ≤500 条",
                          "仅适用于上传型实例（源连接型实例被跳过）"],
        "postconditions": ["逐行 op=update/create/skipped 摘要＋变更字段（不返回全量实例，防上下文溢出）",
                           "dry_run=true 仅试算不落库",
                           "写入后命中的能力结果标记 stale（可用 capability_call 重算）",
                           "V2-22 include_trace=true 时返回 process_trace（统一过程链），过程链恒落库（append-only）"],
        "side_effect": True,
    },
    "action_invoke": {
        "reads": ["Action定义", "目标外部系统"], "writes": ["外部系统", "本地执行日志"],
        "preconditions": ["Action 已定义",
                          "V2-13 风险分级：low 映射门禁通过自动回写 / medium AI 三条件评估通过自动回写（否则升级人工确认）/ high 需 confirmation_token 人工确认"],
        "postconditions": ["幂等键已写入（已生效回写防重）", "执行结果+评估报告/签核标识已留痕（可重放失败场景）",
                           "V2-22 include_trace=true 时返回 process_trace（统一过程链），过程链恒落库（append-only，trace_id 关联 log_id）"],
        "side_effect": True,
    },
    "term_lookup": {
        "reads": ["数据字典", "外部系统（经已配置 MCP 连接并行只读查询）"], "writes": [],
        "preconditions": ["数据字典存在可用词条（或同义词）"],
        "postconditions": ["查询审计已留痕（term_lookup_audit）"], "side_effect": False,
    },
    "capability_call": {
        "reads": ["能力注册表", "实例ABox", "联邦读临时输入 inputs（仅本次计算，不落库）"],
        "writes": ["实例ABox（output_attribute + __capability__ 元数据，dry_run 时不写；inputs 不写入）"],
        "preconditions": ["能力已发布(active)；实例存在且对象类型与能力目标一致"],
        "postconditions": ["返回四要素溯源（能力版本+输入实例+lookup命中原始值+计算值）",
                           "inputs 覆盖值/数据缺口显式标注（input_overrides/data_gaps/inputs_persisted=false）",
                           "V2-22 include_trace=true 时返回 process_trace（统一过程链），过程链恒落库（append-only）"],
        "side_effect": True,
    },
    "alignment_candidates": {
        "reads": ["等价声明", "实例ABox（stable_key/来源信号，采样截断）"], "writes": [],
        "preconditions": ["本体已发布（MCP 通道访问边界=发布态，仅已发布本体参与候选检测）"],
        "postconditions": ["仅返回双方均已发布的本体对候选（四类信号+证据+置信度；被拒对不重提）"],
        "side_effect": False,
    },
    "alignment_declarations": {
        "reads": ["等价声明（含属性冲突与会签进度）"], "writes": [],
        "preconditions": ["本体已发布（MCP 通道访问边界=发布态）"],
        "postconditions": ["仅返回双方本体均已发布的声明；会签/冲突决策等写操作走 REST /api/alignment 通道"],
        "side_effect": False,
    },
    "fusion_requests": {
        "reads": ["融合申请（等价映射＋会签进度＋目标融合本体）"], "writes": [],
        "preconditions": ["源本体已发布（MCP 通道访问边界=发布态）"],
        "postconditions": ["仅返回源本体全部已发布的申请；发起/会签/执行等写操作走 REST /api/fusion 通道"],
        "side_effect": False,
    },
    "fusion_query": {
        "reads": ["源本体实例（按渠道取数：源连接=联邦读、上传=本地快照）"], "writes": [],
        "preconditions": ["融合申请已生效且已执行（存在融合本体）；源本体已发布"],
        "postconditions": [
            "虚拟融合查询：等价映射 join＋键对齐合并＋分渠道取数，同键一条（双来源标记）、异键多条",
            "冲突双值并存或按权威源取值（其他值保留可查），不静默覆盖",
            "纯只读：不写实例、不写快照、不改源本体",
            "version 可固定引用融合本体任一历史版本（缺省当前版本）",
        ],
        "side_effect": False,
    },
    "lineage_get": {
        "reads": ["实例ABox（实例血缘：来源系统/源字段/导入批次/fetched_at/转换规则/上游实例）"], "writes": [],
        "preconditions": ["实例已落库（instance_id 存在）", "实例所属本体已发布"],
        "postconditions": ["返回六要素血缘（垂直链）；联邦读内容不持久化故不出现血缘；与 REST /api/lineage/instances/{id} 及前端实例详情同一装配"],
        "side_effect": False,
    },
    "quality_health": {
        "reads": ["四维数据健康（完整性/唯一性/合规性/新鲜度）", "质量趋势快照序列"], "writes": [],
        "preconditions": ["本体已发布；old 版本口径变化标注为 caliber_changed"],
        "postconditions": ["返回 health（无快照则即时计算不落快照）＋trend（旧→新，附 caliber_changed/scale_changed/is_baseline）；观测性指标不阻断"],
        "side_effect": False,
    },
    "reverse_lookup": {
        "reads": ["实例ABox（枚举候选 + within_tol 过滤 + argmax 排序）"], "writes": [],
        "preconditions": ["本体已发布", "match 数值字段存在"],
        "postconditions": ["确定性输出：同输入同结果（并列取候选序首个，口径登记）"], "side_effect": False,
    },
    "knapsack_solve": {
        "reads": ["实例ABox（组合枚举 + 背包取最优，条目 ≤15）"], "writes": [],
        "preconditions": ["本体已发布", "value_attr/cost_attr 为数值字段"],
        "postconditions": ["确定性输出：同输入同结果（排序后枚举，并列口径登记）"], "side_effect": False,
    },
    "connection_health": {
        "reads": ["外部连接调用统计（read/cdc/federation 成功率时延最近成功）", "CDC 状态", "最近 schema 检查"], "writes": [],
        "preconditions": ["连接已配置；AI 判定数据新鲜度依赖该视图"],
        "postconditions": ["返回三类调用统计＋CDC 状态（running/not_supported/disabled/stopped_drift/circuit_open）＋最近 schema 检查；与 REST /api/mcp/connections/{id}/health 同口径"],
        "side_effect": False,
    },
}


def _err(code: str, message: str):
    """构造 ToolError（mcp SDK 捕获后转 CallToolResult(isError=true)，文本 "CODE: message"）。"""
    from mcp.server.mcpserver.exceptions import ToolError
    return ToolError(f"{code}: {message}")


# 审计 arguments 脱敏：值截断 + 敏感键名掩码（FP-A04：arguments(脱敏)）
_AUDIT_ARG_SENSITIVE_KEYS = {"password", "token", "secret", "key", "api_key", "credential"}
_AUDIT_ARG_VALUE_MAX = 200


def _sanitize_audit_args(args: dict) -> dict:
    """审计 arguments 脱敏（A04）：敏感键掩码、长值截断、items 仅记行数（不落业务明文）。"""
    out: dict = {}
    for k, v in (args or {}).items():
        kl = str(k).lower()
        if any(s in kl for s in _AUDIT_ARG_SENSITIVE_KEYS):
            out[k] = "***"
            continue
        if k == "items":
            try:
                out[k] = {"count": len(v)}
            except Exception:  # noqa: BLE001
                out[k] = {"count": None}
            continue
        s = json.dumps(v, ensure_ascii=False, default=str) if not isinstance(v, str) else v
        if len(s) > _AUDIT_ARG_VALUE_MAX:
            s = s[:_AUDIT_ARG_VALUE_MAX] + "…(truncated)"
        out[k] = s
    return out


def _asgi_send(request):
    """从 Starlette Request 取原始 ASGI send 可调用对象（供 mcp SDK 传输层使用）。

    uvicorn/hypercorn 将 send 放在 scope["asgi"]["send"]；
    部分 ASGI 栈（如 TestClient）改挂在 Request._send 上，做兜底。
    """
    asgi = request.scope.get("asgi") or {}
    send = asgi.get("send")
    if send is None:
        send = getattr(request, "_send", None)
    if send is None:
        raise RuntimeError("无法获取 ASGI send（SSE 传输不可用）")
    return send


def _scope_headers(scope: dict) -> dict[str, str]:
    return {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}


async def _asgi_json(scope, send, status: int, payload: dict,
                     extra_headers: list | None = None) -> None:
    """原始 ASGI 直接回一个 JSON 响应（鉴权/未发布等 4xx，P0-2）。"""
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = [(b"content-type", b"application/json; charset=utf-8"),
               (b"content-length", str(len(body)).encode())] + (extra_headers or [])
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


class _McpEndpoint:
    """单项目的 MCP 端点：MCPServer 实例 + Streamable HTTP manager（常驻任务，P0-1）。"""

    def __init__(self, owner: "McpServer", project_id: str) -> None:
        from mcp.server.mcpserver import MCPServer
        from mcp.server.streamable_http_manager import StreamableHTTPSessionManager

        self.owner = owner
        self.project_id = project_id
        self.last_seen = time.monotonic()
        self.mcp = MCPServer(
            f"EnterpriseOntologyMCP_{project_id}",
            instructions=f"企业业务本体平台 MCP Server（项目 {project_id}）：可查询本体/实例/推理链路，或在确认后调用 Action 回写外部系统。",
        )
        self.manager = StreamableHTTPSessionManager(
            app=self.mcp._lowlevel_server,
            stateless=False,
            session_idle_timeout=MCP_SESSION_IDLE_TIMEOUT,
            max_sessions=MCP_MAX_SESSIONS,
        )
        self._register_tools(self.mcp)
        self._apply_tool_config()
        self._task: asyncio.Task | None = None
        self.started = False

    def _register_tools(self, m) -> None:
        _register_tools(self.owner, self.project_id, m)

    def _apply_tool_config(self) -> None:
        """M4-K（P1）：按项目工具暴露开关过滤注册的工具。

        注册全部 14 个工具后，对停用的工具执行 self.mcp.remove_tool(name)——
        SDK 会从 tools/list 移除、tools/call 对停用工具返回 "tool not found"
        （标准 MCP 语义，等价于该工具未注册）。仅影响本项目 /mcp/{pid} 端点，
        不影响 TOOLS_CONTRACT 静态契约与其他项目。
        """
        disabled = self.owner._disabled_tools(self.project_id)
        if not disabled:
            return
        for name in disabled:
            try:
                self.mcp.remove_tool(name)
            except Exception as e:  # noqa: BLE001——SDK 对未注册工具移除可能抛错，忽略
                logger.warning("remove_tool 跳过 project_id=%s tool=%s: %s", self.project_id, name, e)

    def start(self) -> None:
        async def _run() -> None:
            try:
                async with self.manager.run():
                    self.started = True
                    await asyncio.Event().wait()  # 常驻直至 stop()
            except asyncio.CancelledError:
                self.started = False
                raise
            except Exception:  # noqa: BLE001
                self.started = False
                logger.exception("MCP streamable manager 启动失败 project_id=%s", self.project_id)
        self._task = asyncio.create_task(_run(), name=f"mcp-streamable-{self.project_id}")

    async def stop(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        self._task = None
        self.started = False


class McpStreamableMiddleware:
    """原始 ASGI 中间件（P0-1）：把 Streamable HTTP 流量分流到对应项目的 manager。

    拦截规则（其余全部透传给 FastAPI）：
    - POST /mcp/{pid}、DELETE /mcp/{pid} → Streamable（旧 SSE 客户端只 POST /mcp/{pid}/messages/，不冲突）
    - GET /mcp/{pid} 且带 Mcp-Session-Id 头 → Streamable 会话 SSE 流
    - GET /mcp/{pid} 无 session 头 → 透传（FastAPI 走 SSE 兼容路径或 405）
    """

    _PATH = re.compile(r"^/mcp/([^/]+)/?$")
    _MSG_PATH = re.compile(r"^/mcp/([^/]+)/messages/?$")

    def __init__(self, app, mcp_server: "McpServer") -> None:
        self.app = app
        self.mcp_server = mcp_server

    async def __call__(self, scope, receive, send) -> None:
        if scope.get("type") == "http":
            path = scope.get("path", "")
            method = scope.get("method", "")
            # legacy SSE 的 POST 消息端点：SDK 自行通过原始 send 回 202/4xx，
            # 必须在本层直通，避免 FastAPI 函数路由再补发一次隐式响应。
            mm = self._MSG_PATH.match(path)
            if mm and method == "POST":
                await self.mcp_server.handle_messages_asgi(mm.group(1), scope, receive, send)
                return
            m = self._PATH.match(path)
            if m:
                headers = _scope_headers(scope)
                streamable = method in ("POST", "DELETE") or (
                    method == "GET" and SESSION_ID_HEADER in headers)
                if streamable:
                    await self.mcp_server.handle_streamable_request(m.group(1), scope, receive, send)
                    return
                # legacy SSE GET：长连接响应由 SDK 直接发，绕开 FastAPI/BaseHTTPMiddleware
                if method == "GET" and "text/event-stream" in headers.get("accept", ""):
                    await self.mcp_server.handle_sse_asgi(m.group(1), scope, receive, send)
                    return
        await self.app(scope, receive, send)


class McpServer:
    """按项目维护独立端点（惰性创建），发布态持久化（P0-3），token 鉴权（P0-2）。

    发布态以磁盘 JsonStore("mcp_published") 为准；_endpoints 只是内存缓存，
    30 分钟空闲即回收（sweeper），下次连接按需重建。
    """

    def __init__(self) -> None:
        settings = get_settings()
        self._published_ontologies: dict[str, list[str]] = {}  # project_id -> [ontology_id, ...]
        self._endpoints: dict[str, _McpEndpoint] = {}
        self._sse_sessions: deque = deque()  # (project_id, SseServerTransport)，有界引用
        self._action_engine = ActionEngine()
        self._sweep_task: asyncio.Task | None = None
        self._data_dir = Path(settings.data_dir) / "projects"
        self._load_published()

    # ---------- 发布态持久化（P0-3） ----------

    def _published_store(self, project_id: str) -> JsonStore:
        return JsonStore("mcp_published", project_id=project_id)

    def _load_published(self) -> None:
        """启动时从 data/projects/*/mcp_published.json 恢复发布态（重启不丢）。"""
        if not self._data_dir.exists():
            return
        for pdir in sorted(self._data_dir.iterdir()):
            if not pdir.is_dir():
                continue
            try:
                recs = [r for r in JsonStore("mcp_published", project_id=pdir.name).all() if r.get("ontology_id")]
            except Exception as e:  # noqa: BLE001
                logger.warning("恢复 MCP 发布态失败 project=%s: %s", pdir.name, e)
                continue
            if recs:
                self._published_ontologies[pdir.name] = [r["ontology_id"] for r in recs]
                logger.info("恢复 MCP 发布态 project=%s ontologies=%d", pdir.name, len(recs))

    def _persist_published(self, project_id: str) -> None:
        store = self._published_store(project_id)
        for rec in store.all():
            store.delete(rec["id"])
        for oid in self._published_ontologies.get(project_id, []):
            orec = self._ontologies(project_id).get(oid) or {}
            store.insert({"id": oid, "ontology_id": oid, "name": orec.get("name") or oid,
                          "published_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})

    # ---------- token 鉴权（P0-2） ----------

    def _token_store(self, project_id: str) -> JsonStore:
        return JsonStore("mcp_tokens", project_id=project_id)

    def _token_record(self, project_id: str) -> dict | None:
        return self._token_store(project_id).get("default")

    # ---------- 按项目工具暴露开关（M4-K P1） ----------

    def _tool_config_store(self, project_id: str) -> JsonStore:
        return JsonStore("mcp_tool_config", project_id=project_id)

    def _disabled_tools(self, project_id: str) -> set[str]:
        """该项目被停用的工具集（缺省/未配置=全开）。"""
        rec = self._tool_config_store(project_id).get("default") or {}
        disabled = rec.get("disabled") or []
        # 只认契约内已知工具名，避免脏数据把未知字符当工具名传入 remove_tool
        return {name for name in disabled if name in TOOLS_CONTRACT}

    def tool_config(self, project_id: str) -> dict:
        """读取项目工具暴露开关：enabled（可调用）/ disabled（被停用）两组。默认全开。"""
        disabled = sorted(self._disabled_tools(project_id))
        enabled = [name for name in TOOLS_CONTRACT if name not in disabled]
        return {
            "project_id": project_id,
            "enabled": enabled,
            "disabled": disabled,
            "all_tools": list(TOOLS_CONTRACT.keys()),
            "default": "all_enabled",  # 未配置即全开（向后兼容，无历史配置）
        }

    def set_tool_config(self, project_id: str, enabled: list[str] | None = None,
                        disabled: list[str] | None = None, actor: str = "-") -> dict:
        """保存项目工具暴露开关（P1）：enabled/disabled 二选一提交，落盘并即时生效。

        - enabled 提交：仅启用该集合内的工具，其余全部停用（显式清单，便于"白名单式"精确控制）；
        - disabled 提交：仅停用该集合内的工具，其余保持启用（"黑名单式"增量停用）；
        - 均不传：视为重置为全部启用。
        立即对已存在的端点 _evict，下次连接按新配置重建（tools/list 与 tools/call 均生效）。
        """
        known = list(TOOLS_CONTRACT.keys())
        if disabled is not None:
            disabled = [name for name in disabled if name in known]
        elif enabled is not None:
            enabled = [name for name in enabled if name in known]
            disabled = [name for name in known if name not in enabled]
        else:
            disabled = []
        store = self._tool_config_store(project_id)
        rec = {"id": "default", "disabled": disabled,
               "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
               "updated_by": actor}
        if store.get("default"):
            store.update("default", rec)
        else:
            store.insert(rec)
        # 即时生效：重建端点，使被停用工具从 tools/list 移除、调用返回 not found
        self._evict(project_id)
        logger.info("set_mcp_tool_config project_id=%s disabled=%s actor=%s", project_id, disabled, actor)
        return self.tool_config(project_id)

    def generate_token(self, project_id: str) -> dict:
        """生成/轮换项目 MCP 接入 token（旧 token 立即失效）。"""
        token = secrets.token_urlsafe(32)
        rec = {"id": "default", "token": token, "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        if self._token_store(project_id).get("default"):
            self._token_store(project_id).update("default", rec)
        else:
            self._token_store(project_id).insert(rec)
        logger.info("generate MCP token project_id=%s", project_id)
        return rec

    def revoke_token(self, project_id: str) -> dict:
        deleted = self._token_store(project_id).delete("default")
        logger.info("revoke MCP token project_id=%s deleted=%s", project_id, deleted)
        return {"revoked": deleted}

    def token_status(self, project_id: str) -> dict:
        """P0-1（2026-11-26 安全修复）：查询端只返回**脱敏 token**（前 8 位 + 掩码）。

        完整 token 仅在 POST /api/mcp/server/token 生成/轮换响应中一次性返回（调用方须当场
        保存）；GET 查询不再泄露全值——此前任何持有 API 凭据者可经 GET /api/mcp/server/token
        直接复制项目 MCP 接入 token 的完整值。
        """
        rec = self._token_record(project_id)
        if not rec:
            return {"configured": False, "token": None, "token_prefix": None,
                    "created_at": None,
                    "note": "未生成 token。POST /api/mcp/server/token 生成（完整值仅当时返回一次）。"}
        t = rec.get("token", "")
        return {"configured": True,
                "token": (t[:8] + "••••••••"),
                "token_prefix": t[:8],
                "created_at": rec.get("created_at"),
                "note": "token 已脱敏（仅显示前 8 位）。完整值只在生成/轮换时返回一次；遗失请轮换。"}

    def _extract_token(self, headers: dict[str, str], query_string: bytes) -> str | None:
        candidate = None
        auth = headers.get("authorization", "")
        if auth.lower().startswith("bearer "):
            candidate = auth[7:].strip()
        if not candidate and query_string:
            q = parse_qs(query_string.decode("utf-8", "replace"))
            if q.get("token"):
                candidate = q["token"][0]
        return candidate or None

    def _service_account_store(self, project_id: str) -> JsonStore:
        return JsonStore(SERVICE_ACCOUNT_STORE, project_id=project_id)

    def list_service_accounts(self, project_id: str) -> list[dict]:
        """服务账号列表（脱敏：只含 token 数量/前缀元信息，无任何 token 值）。"""
        out = []
        for acct in self._service_account_store(project_id).all():
            toks = acct.get("tokens") or []
            out.append({
                "id": acct.get("id"), "name": acct.get("name"),
                "role": acct.get("role"), "scopes": acct.get("scopes") or [],
                "disabled": bool(acct.get("disabled")),
                "expires_at": acct.get("expires_at"),
                "created_by": acct.get("created_by"), "created_at": acct.get("created_at"),
                # V3.0 FP-C05：运行期归属（VA38 最近使用者/时间可查）
                "last_used_by": acct.get("last_used_by") or [],
                "last_used_at": acct.get("last_used_at"),
                "token_count": len(toks),
                "token_prefixes": [
                    {"id": t.get("id"), "revoked": bool(t.get("revoked")),
                     "created_at": t.get("created_at")} for t in toks
                ],
            })
        return out

    @staticmethod
    def _account_usable(acct: dict, tok: dict) -> bool:
        """账号级 + token 级有效期校验（过期/吊销/禁用均不可用）。"""
        if acct.get("disabled"):
            return False
        if is_expired(acct.get("expires_at")):
            return False
        if tok.get("revoked"):
            return False
        if is_expired(tok.get("expires_at")):
            return False
        return True

    def _find_service_account(self, project_id: str, token: str) -> tuple[dict, dict] | None:
        """按 token_hash 匹配服务账号（compare_digest 恒时比较）。返回 (账号, token 记录)。"""
        digest = sha256_hex(token)
        for acct in self._service_account_store(project_id).all():
            for tok in acct.get("tokens") or []:
                stored = (tok.get("token_hash") or "").removeprefix("sha256:").lower()
                if stored and secrets.compare_digest(stored, digest):
                    return acct, tok
        return None

    def _token_identity(self, project_id: str, headers: dict[str, str],
                        query_string: bytes) -> tuple[str, dict | None] | None:
        """V3.0 A 批（FP-A01/A02，红线①②③）身份判定：

        1) 用户级 token（Authorization Bearer 匹配 mcp_user_token 存储，恒时比较）
           → ("user", {"user":…, "token_rec":…, "acct":载体服务账号|None})——主身份；
           载体服务账号经 X-MCP-Service 头可选携带（role/scopes 上界，A09）；
        2) 服务账号 token 作为主凭证 → **红线①一律 401**（机器身份单独不放行）；
           审计 mcp_service_only_denied 留痕；
        3) legacy 静态 token → 迁移窗口内 ("legacy", None)（A06 过渡期审计+截止 401），
           cutoff 后 401；
        4) 其余/匿名 → None（401）。

        X-User-* header 永不采信（红线③）。
        """
        token = self._extract_token(headers, query_string)
        if not token:
            return None
        # ---- 分支 0：用户级 token（V3.0 主身份）----
        import mcp_user_token as ut_svc
        rec, reason = ut_svc.verify_user_token_status(token)
        if rec is not None:
            import auth as auth_svc
            user = auth_svc.get_user(rec.get("user_id") or "")
            if user is None or user.get("disabled"):
                return None
            acct = None
            carrier = str(headers.get(MCP_SERVICE_CARRIER_HEADER) or "").strip()
            if carrier:
                hit = self._find_service_account(project_id, carrier)
                if hit is not None:
                    a, t = hit
                    if self._account_usable(a, t):
                        acct = a
                    else:
                        # 显式携带的载体已吊销/禁用/过期 → fail-closed 401
                        #（防止带无效载体绕过 role/scopes 上界）
                        return None
                else:
                    return None
            return ("user", {"user": user, "token_rec": rec, "acct": acct, "token": token})
        # ---- 分支 1：服务账号作为主凭证 → 红线① 拒绝 ----
        hit = self._find_service_account(project_id, token)
        if hit is not None:
            acct, tok = hit
            if self._account_usable(acct, tok):
                try:
                    import auth as auth_svc
                    auth_svc.audit("mcp_service_only_denied", "mcp", f"project={project_id}",
                                   {"reason": "machine_identity_alone", "acct": acct.get("name")})
                except Exception:  # noqa: BLE001
                    logger.exception("mcp service-only audit failed project_id=%s", project_id)
                return None
            return None
        # ---- 分支 2：legacy 静态 token（迁移窗口）----
        rec2 = self._token_record(project_id)
        expected = (rec2 or {}).get("token", "")
        if expected and secrets.compare_digest(expected.encode("utf-8"), token.encode("utf-8")):
            try:
                import auth as auth_svc
                auth_svc.audit("mcp_legacy_token_used", "mcp:legacy",
                               f"project={project_id}",
                               {"expired": time.time() > legacy_token_cutoff().timestamp()})
            except Exception:  # noqa: BLE001
                logger.exception("mcp legacy token audit failed project_id=%s", project_id)
            if time.time() > legacy_token_cutoff().timestamp():
                return None
            return ("legacy", None)
        return None

    def _resolve_user_ctx(self, project_id: str, identity: dict) -> UserCtx:
        """V3.0 FP-A09：用户授权上下文实时重算（每次调用，不缓存——开放项②基线）。

        复用现有权限模型五函数（auth:607 / tenant:139/231/349），零新造：
        - 用户动作 = tenant.effective_project_actions（grant > 项目角色 > 全局角色）；
        - 载体上界 = 服务账号 role（execute→全部；read→只读）∩ scopes；
        - 项目可见性 = tenant.can_access_project；
        - 可见本体 = tenant.schema_visible 收敛 ∩ 发布集 ∩ scopes（scopes 非空时）。
        """
        import auth as auth_svc
        import tenant as tenant_svc
        user = identity.get("user") or {}
        acct = identity.get("acct")
        token_rec = identity.get("token_rec")
        project = None
        try:
            from core.project_store import ProjectStore
            project = ProjectStore().get(project_id)
        except Exception:  # noqa: BLE001
            project = None
        project_ok = tenant_svc.can_access_project(user, project) if project is not None else False
        # 用户有效动作（grant/角色链）
        user_actions = set(tenant_svc.effective_project_actions(user, project, project_id, None))
        # 载体角色上界
        if acct is not None and (acct.get("role") or "read") != "execute":
            user_actions &= {"read"}
        actions = sorted(user_actions)
        # 可见本体：逐发布本体 schema_visible（owner/共享等级）。
        # 注意：scopes 是载体上界，在 _call_denied_user 单独判定（消息口径不同：
        # 不可见→"不存在"同构；scope 外→"scope"文案），此处不预过滤。
        visible: set[str] = set()
        published = set(self._published_ontologies.get(project_id, []) or [])
        for ont in self._ontologies(project_id).all():
            oid = ont.get("id")
            if not oid or oid not in published:
                continue
            try:
                if tenant_svc.schema_visible(user, project, ont):
                    visible.add(oid)
            except Exception:  # noqa: BLE001——单本体判定失败不放大可见性
                continue
        return UserCtx(user=user, acct=acct, actions=actions, project_ok=project_ok,
                       visible_ontologies=visible, token_rec=token_rec)

    def _token_ok(self, project_id: str, headers: dict[str, str], query_string: bytes) -> bool:
        """兼容包装：401 判定口径与 P1 身份链一致（含 legacy 迁移窗口）。"""
        return self._token_identity(project_id, headers, query_string) is not None

    # ---------- P1 服务账号：工具授权与拦截（docs/多租户权限修复方案.md §P1） ----------

    def _scope_set(self, acct: dict) -> set[str]:
        return {str(s).strip() for s in (acct.get("scopes") or []) if str(s).strip()}

    def _allowed_tools(self, project_id: str, acct: dict | None) -> set[str]:
        """服务账号可调用工具集 = role 基础集 ∩ 项目启用工具。

        - role=read → 启用工具去掉 WRITE_TOOLS（仅查询类）；
        - role=execute → 全部启用工具（含写类，每次 tools/call 强制审计）；
        - acct is None（legacy 静态 token）→ 全部启用工具（迁移窗口内行为不变）。
        """
        base = set(TOOLS_CONTRACT.keys()) - self._disabled_tools(project_id)
        if acct is None or acct.get("role") == "execute":
            return base
        return base - WRITE_TOOLS

    # ---------- V3.0 A 批：用户态工具授权（FP-A09 四层交集，红线②） ----------

    def _filter_tools_for_user(self, project_id: str, ctx: "UserCtx") -> set[str]:
        """tools/list 按用户动作过滤（VA26：写类工具不暴露=列表不返回+调用拒绝双保险）。

        基础集 = 全部契约工具 - 项目停用工具；
        用户动作不含 write/review（红线②）→ 再去掉全部写类工具；
        载体 role=read（上界收窄）→ 同样去掉写类工具。
        """
        base = set(TOOLS_CONTRACT.keys()) - self._disabled_tools(project_id)
        if not ctx.can_write_tools():
            return base - WRITE_TOOLS
        if ctx.acct is not None and (ctx.acct.get("role") or "read") != "execute":
            return base - WRITE_TOOLS
        return base

    def _call_denied_user(self, project_id: str, ctx: "UserCtx", tool: str,
                          args: dict, allowed: set[str]) -> str | None:
        """V3.0 FP-A09：tools/call 四层交集判定（用户维为主）。返回拒绝理由（None=放行）。

        ①工具层：写类工具要求用户有效动作含 write/review（红线②：viewer∩execute 必拒）；
        ②本体/项目层：can_access_project + schema_visible 收敛，载体 scopes 只是上界；
          ONTOLOGY_ID_TOOLS/CANDIDATE_PAIR_TOOLS 沿用 scope 收窄与空参枚举禁止口径，
          且叠加用户可见本体集合（VA28：枚举不泄露 scope 外/不可见本体）；
        ③数据层：返回 ctx（MCP_REQUEST_CTX）供字段过滤与联邦读委托；
        ④动作层：capability_call/action_invoke 按用户有效动作（write）判定。
        拒绝文案与「本体不存在」同构（D3 不泄露存在性，VA27/VA28）。
        """
        # ① 工具层
        if tool not in allowed:
            if tool in WRITE_TOOLS and not ctx.can_write_tools():
                return (f"当前用户（{ctx.username or '未知'}）有效动作不含写权限，"
                        f"写类工具（{tool}）不可用。")
            return f"工具 {tool} 对当前用户不可用。"
        if ctx.acct is not None and tool in WRITE_TOOLS \
                and (ctx.acct.get("role") or "read") != "execute":
            return (f"载体服务账号 role={ctx.acct.get('role')} 无写类工具（{tool}）权限，"
                    "写类工具仅 role=execute 的载体可用。")
        # ② 本体/项目层
        if not ctx.project_ok:
            # 与「本体不存在」同构（不泄露存在性，VA27）
            return "本体不存在或不可访问。"
        # V3.0 FP-F01（第③层）：对象级 edit_policy——写类工具按对象判定（VC12 三层一致）
        if tool in WRITE_TOOLS:
            import auth as _auth
            from core.edit_policy import object_editable
            _oid = str((args or {}).get("ontology_id") or "")
            _obj = str((args or {}).get("object_type") or "")
            if _oid and _obj:
                try:
                    _ont = self._ontologies(project_id).get(_resolve_ontology_id(self, project_id, _oid) or _oid)
                    if _ont and not object_editable(ctx.user, _ont, _obj,
                                                    is_admin=(ctx.role == "admin")):
                        return (f"对象 {_obj} 为受限编辑（edit_policy=restricted），"
                                "当前用户不在编辑名单内。")
                except Exception:  # noqa: BLE001——判定失败不放大限制
                    pass
        scopes = self._scope_set(ctx.acct) if ctx.acct is not None else set()
        args = args or {}
        if tool in ONTOLOGY_ID_TOOLS:
            raw = str(args.get("ontology_id") or "").strip()
            if not raw:
                if scopes:
                    return "该账号受 scope 限制，请指定 scope 内的 ontology_id（禁止空参枚举已发布本体）。"
                return None  # 空参枚举在工具层返回发布清单（由 _UserScopedSend 二次收窄）
            try:
                oid = _resolve_ontology_id(self, project_id, raw)
            except Exception:  # noqa: BLE001——本体不存在由工具层回 NOT_FOUND
                oid = None
            if oid is not None and oid not in ctx.visible_ontologies:
                return "本体不存在或不可访问。"
            if scopes and oid not in scopes:
                return f"本体 {raw} 不在该服务账号的 scope 内。"
        elif tool in CANDIDATE_PAIR_TOOLS:
            a, b = str(args.get("ontology_a") or "").strip(), str(args.get("ontology_b") or "").strip()
            if not (a and b):
                return "请指定 scope 内的本体对 ontology_a/ontology_b（禁止空参全量扫描）。"
            try:
                oa, ob = _resolve_ontology_id(self, project_id, a), _resolve_ontology_id(self, project_id, b)
            except Exception:  # noqa: BLE001
                oa = ob = None
            if (oa is not None and oa not in ctx.visible_ontologies) or \
                    (ob is not None and ob not in ctx.visible_ontologies):
                return "指定的本体对不可访问。"
            if scopes and not ({oa, ob} or {None}) <= scopes:
                return "指定的本体对未全部落在该服务账号的 scope 内。"
        return None

    def _call_denied(self, project_id: str, acct: dict, tool: str, args: dict,
                     allowed: set[str]) -> str | None:
        """P1：tools/call 授权判定。返回拒绝理由（None=放行）。

        - 工具不在账号允许集：role=read 调写类工具给针对性文案，其余（如项目开关停用）
          统一"不可用"（D3：不泄露具体原因）；
        - scopes 非空时进一步收窄：ONTOLOGY_ID_TOOLS 的 ontology_id 解析后须落在
          scope 内（空参枚举已发布本体禁止，避免泄露 scope 外本体存在性）；
          CANDIDATE_PAIR_TOOLS 的 ontology_a/b 各自须落在 scope 内（空参全量扫描禁止）。
        """
        if tool not in allowed:
            if tool in WRITE_TOOLS and (acct.get("role") or "read") != "execute":
                return (f"服务账号 role={acct.get('role')} 无写类工具（{tool}）权限，"
                        "写类工具仅 role=execute 的服务账号可用。")
            return f"工具 {tool} 对该服务账号不可用。"
        scopes = self._scope_set(acct)
        if not scopes:
            return None
        args = args or {}
        if tool in ONTOLOGY_ID_TOOLS:
            raw = str(args.get("ontology_id") or "").strip()
            if not raw:
                return "该服务账号受 scope 限制，请指定 scope 内的 ontology_id（禁止空参枚举已发布本体）。"
            try:
                oid = _resolve_ontology_id(self, project_id, raw)
            except Exception:  # noqa: BLE001——本体不存在由工具层回 NOT_FOUND，此处只判授权
                oid = None
            if oid not in scopes:
                return f"本体 {raw} 不在该服务账号的 scope 内。"
        elif tool in CANDIDATE_PAIR_TOOLS:
            a, b = str(args.get("ontology_a") or "").strip(), str(args.get("ontology_b") or "").strip()
            if not (a and b):
                return "该服务账号受 scope 限制，请指定 scope 内的本体对 ontology_a/ontology_b（禁止空参全量扫描）。"
            try:
                oa, ob = _resolve_ontology_id(self, project_id, a), _resolve_ontology_id(self, project_id, b)
            except Exception:  # noqa: BLE001
                oa = ob = None
            if oa not in scopes or ob not in scopes:
                return "指定的本体对未全部落在该服务账号的 scope 内。"
        return None

    def _audit_mcp_call(self, acct: dict, project_id: str, tool: str, args: dict,
                        ctx: "UserCtx | None" = None, result_digest: dict | None = None,
                        latency_ms: int | None = None, trace_id: str | None = None,
                        channel: str = "streamable-http") -> None:
        """V3.0 FP-A04：tools/call 审计 13 字段（append-only，人身份为主、机器身份并存）。

        13 字段（impl-A §3.3）：actor_user / user_dept / mcp_account / role / tool /
        arguments(脱敏) / effective_actions / ontology_id / result_digest / latency_ms /
        trace_id / channel / ts。双写：auth_audit（平台统一检索）+ MCP 专项 JSONL
        （data/audit/mcp_tool_calls.jsonl，A08 查询导出数据源，append-only，留存 ≥90 天）。
        审计失败不阻断调用（沿用 :844-845 口径）但 logger.exception 留痕。
        """
        try:
            import auth as auth_svc
            args = args or {}
            name = (acct or {}).get("name") or (acct or {}).get("id") or "unknown"
            actor = "-"
            dept = ""
            if ctx is not None and ctx.user:
                actor = ctx.username or ctx.user_id or "-"
                dept = ctx.dept
            elif acct is None:
                actor = "无用户身份"  # legacy 过渡期（VA16：user 字段=「无用户身份」标记）
            eff_actions = list(ctx.actions) if ctx is not None else []
            detail = {
                "actor_user": actor,
                "user_dept": dept,
                "mcp_account": name,
                "role": (acct or {}).get("role") or ("" if ctx is not None else "legacy"),
                "tool": tool,
                "arguments": _sanitize_audit_args(args),
                "effective_actions": eff_actions,
                "ontology_id": args.get("ontology_id"),
                "result_digest": result_digest or {},
                "latency_ms": latency_ms,
                "trace_id": trace_id,
                "channel": channel,
                "ts": time.time(),
            }
            auth_svc.audit("mcp_tool_call", f"mcp:{name}", f"project={project_id}", detail)
            self._append_mcp_audit_jsonl(project_id, detail)
        except Exception:  # noqa: BLE001——审计失败不阻断调用
            logger.exception("mcp_tool_call 审计失败 project_id=%s tool=%s", project_id, tool)

    # MCP 专项审计 JSONL（FP-A08：append-only；留存 AUDIT_RETENTION_DAYS ≥90 天，H03）
    AUDIT_JSONL_DIR = "audit"
    AUDIT_JSONL_NAME = "mcp_tool_calls.jsonl"

    def _audit_jsonl_path(self) -> Path:
        d = Path(get_settings().data_dir) / self.AUDIT_JSONL_DIR
        d.mkdir(parents=True, exist_ok=True)
        return d / self.AUDIT_JSONL_NAME

    def _append_mcp_audit_jsonl(self, project_id: str, detail: dict) -> None:
        """append-only 追加一行（VA24：历史不可变——只追加，从不改写/删除）。"""
        rec = {"project_id": project_id, **detail}
        line = json.dumps(rec, ensure_ascii=False, default=str)
        with open(self._audit_jsonl_path(), "a", encoding="utf-8") as f:
            f.write(line + "\n")

    def _sensitive_fields(self, project_id: str, ontology_id: str | None) -> set[str]:
        """FP-A07：本体敏感字段集合（ObjectAttribute.sensitive=True 的属性 id）。"""
        if not ontology_id:
            return set()
        try:
            rec = self._ontologies(project_id).get(ontology_id) or {}
        except Exception:  # noqa: BLE001
            return set()
        out: set[str] = set()
        for obj in rec.get("objects") or []:
            for attr in obj.get("attributes") or []:
                if attr.get("sensitive"):
                    out.add(str(attr.get("id")))
        return out

    async def _read_request_body(self, receive) -> bytes:
        """完整缓冲 HTTP 请求体（manager 侧改经 _replay_receive 重放，原 receive 只能消费一次）。"""
        chunks: list[bytes] = []
        while True:
            msg = await receive()
            mtype = msg.get("type")
            if mtype == "http.request":
                chunks.append(msg.get("body", b""))
                if not msg.get("more_body", False):
                    break
            elif mtype == "http.disconnect":
                break
        return b"".join(chunks)

    async def _intercept_service_account(self, project_id: str, acct: dict, scope, receive, send):
        """P1：服务账号 Streamable 请求拦截。返回 (receive, handled, out_send)。

        - POST：先整体缓冲 body——tools/call 违反 role/scopes → 直接回 JSON-RPC 错误
          （-32003 PERMISSION_DENIED）且 handled=True；batch 含任一禁调项整批拒绝；
          放行的 tools/call 逐条审计 actor=mcp:<name>；随后 body 经重放 receive 交给
          manager（原 receive 已被消费）。
        - GET/DELETE：无 body，原样透传 receive。
        - out_send 恒为 _ScopedSend：tools/list 响应收窄到允许集（防枚举绕过授权）。
        """
        allowed = self._allowed_tools(project_id, acct)
        out_send = _ScopedSend(send, allowed)
        if scope.get("method") != "POST":
            return receive, False, out_send
        body = await self._read_request_body(receive)
        if body.strip():
            try:
                data = json.loads(body)
            except Exception:  # noqa: BLE001——非法 JSON 由 manager 回标准 JSON-RPC parse error
                data = None
            calls: list[dict] = []
            if isinstance(data, dict) and data.get("method") == "tools/call":
                calls = [data]
            elif isinstance(data, list):
                calls = [d for d in data if isinstance(d, dict) and d.get("method") == "tools/call"]
            for call in calls:
                params = call.get("params") or {}
                tool = str(params.get("name") or "")
                args = params.get("arguments") or {}
                reason = self._call_denied(project_id, acct, tool, args, allowed)
                if reason:
                    err = {"id": call.get("id"), "error": {"code": -32003,
                                                            "message": f"PERMISSION_DENIED: {reason}"}}
                    payload = err if isinstance(data, dict) else [err]
                    await _send_json_rpc_response(out_send, payload)
                    return _replay_receive(b"", receive), True, out_send
                self._audit_mcp_call(acct, project_id, tool, args)
        return _replay_receive(body, receive), False, out_send

    # ---------- V3.0 A 批：用户态请求拦截（FP-A01/A04/A09） ----------

    async def _intercept_user_request(self, project_id: str, ctx: "UserCtx",
                                      scope, receive, send):
        """用户级 token 请求拦截（V3.0 主链路）。返回 (receive, handled, out_send)。

        - tools/list：响应经 _UserScopedSend 收窄到 _filter_tools_for_user 集合（VA26 双保险）；
        - tools/call：_call_denied_user 四层交集判定 → 拒绝回 -32003；
          放行则 _UserScopedSend 在响应完成后写 13 字段审计（含 result_digest/latency）
          + 敏感脱敏/告警（A05/A07）；MCP_REQUEST_CTX 挂 ctx（联邦读取真实 user_id，VA30）；
        - GET/DELETE：原样透传（out_send 仍过滤 tools/list）。
        """
        allowed = self._filter_tools_for_user(project_id, ctx)
        t0 = time.monotonic()
        calls: dict = {}
        if scope.get("method") != "POST":
            MCP_REQUEST_CTX.set(ctx)
            return receive, False, _UserScopedSend(send, allowed, server=self,
                                                   project_id=project_id, ctx=ctx,
                                                   calls=calls, t0=t0)
        body = await self._read_request_body(receive)
        if body.strip():
            try:
                data = json.loads(body)
            except Exception:  # noqa: BLE001——非法 JSON 由 manager 回标准 JSON-RPC parse error
                data = None
            calls_list: list[dict] = []
            if isinstance(data, dict) and data.get("method") == "tools/call":
                calls_list = [data]
            elif isinstance(data, list):
                calls_list = [d for d in data if isinstance(d, dict) and d.get("method") == "tools/call"]
            for call in calls_list:
                params = call.get("params") or {}
                tool = str(params.get("name") or "")
                args = params.get("arguments") or {}
                reason = self._call_denied_user(project_id, ctx, tool, args, allowed)
                if reason:
                    try:
                        import auth as auth_svc
                        auth_svc.audit("mcp_tool_call_denied",
                                       f"mcp:{(ctx.acct or {}).get('name') or 'user'}",
                                       f"project={project_id}",
                                       {"actor_user": ctx.username, "tool": tool,
                                        "reason_code": "PERMISSION_DENIED",
                                        "effective_actions": list(ctx.actions),
                                        "channel": "streamable-http", "ts": time.time()})
                    except Exception:  # noqa: BLE001
                        logger.exception("mcp_tool_call_denied 审计失败")
                    err = {"id": call.get("id"), "error": {"code": -32003,
                                                            "message": f"PERMISSION_DENIED: {reason}"}}
                    payload = err if isinstance(data, dict) else [err]
                    out_send = _UserScopedSend(send, allowed, server=self,
                                               project_id=project_id, ctx=ctx,
                                               calls={}, t0=t0)
                    await _send_json_rpc_response(out_send, payload)
                    return _replay_receive(b"", receive), True, out_send
                if isinstance(call.get("id"), (str, int)):
                    calls[call.get("id")] = (tool, args)
            # C05：最近使用者（VA38/VA39）
            if calls:
                self._touch_account_usage(project_id, ctx)
        MCP_REQUEST_CTX.set(ctx)
        out_send = _UserScopedSend(send, allowed, server=self, project_id=project_id,
                                   ctx=ctx, calls=calls, t0=t0)
        return _replay_receive(body, receive), False, out_send

    async def _intercept_legacy_request(self, project_id: str, scope, receive, send):
        """FP-A06：legacy 静态 token 请求拦截（迁移窗口内）。返回 (receive, handled, out_send)。

        行为不收窄（迁移期口径），但每次 tools/call 补齐工具级审计
        （VA16：13 字段、user 字段=「无用户身份」标记、channel=legacy——
        迁移清单 API（router_audit /api/audit/mcp/legacy-projects）的数据源）。
        """
        t0 = time.monotonic()
        calls: dict = {}
        if scope.get("method") == "POST":
            body = await self._read_request_body(receive)
            try:
                data = json.loads(body) if body.strip() else None
            except Exception:  # noqa: BLE001
                data = None
            calls_list: list[dict] = []
            if isinstance(data, dict) and data.get("method") == "tools/call":
                calls_list = [data]
            elif isinstance(data, list):
                calls_list = [d for d in data if isinstance(d, dict) and d.get("method") == "tools/call"]
            for call in calls_list:
                params = call.get("params") or {}
                tool = str(params.get("name") or "")
                args = params.get("arguments") or {}
                if isinstance(call.get("id"), (str, int)):
                    calls[call.get("id")] = (tool, args)
            for tool, args in calls.values():
                self._audit_mcp_call(None, project_id, tool, args, ctx=None,
                                     latency_ms=int((time.monotonic() - t0) * 1000),
                                     channel="legacy")
            return _replay_receive(body, receive), False, send
        return receive, False, send

    def _touch_account_usage(self, project_id: str, ctx: "UserCtx") -> None:
        """FP-C05：服务账号记录 last_used_by/last_used_at + 共享 token 告警（VA38/VA39）。"""
        acct = ctx.acct
        if acct is None:
            return
        try:
            store = self._service_account_store(project_id)
            rec = store.get(acct.get("id") or "")
            if rec is None:
                return
            username = ctx.username or "-"
            used_by = list(rec.get("last_used_by") or [])
            now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            if username not in used_by:
                used_by.append(username)
            store.update(rec["id"], {"last_used_by": used_by[-10:], "last_used_at": now_iso})
            # 共享 token 告警：同一账号被 ≥2 个 user_id 使用
            if len(used_by) >= 2 and username != used_by[-2]:
                try:
                    import auth as auth_svc
                    auth_svc.audit("mcp_shared_token_alert", "mcp", f"project={project_id}",
                                   {"account": acct.get("name"), "users": used_by,
                                    "severity": "warning", "ts": time.time()})
                except Exception:  # noqa: BLE001
                    logger.exception("mcp_shared_token_alert 审计失败")
        except Exception:  # noqa: BLE001
            logger.exception("mcp account usage 更新失败 project_id=%s", project_id)

    # ---------- P1 服务账号管理（§P1 接口，供 /api/mcp/service-accounts 路由调用） ----------

    def create_service_account(self, project_id: str, *, name: str, role: str,
                               scopes: list[str] | None = None,
                               expires_at: str | None = None,
                               created_by: str = "-") -> tuple[dict, str]:
        """创建服务账号 + 首枚 token。返回 (账号记录, 明文 token)——明文只在响应出现一次。"""
        if role not in SERVICE_ACCOUNT_ROLES:
            raise ValueError(f"role 必须是 {list(SERVICE_ACCOUNT_ROLES)} 之一")
        if not (name or "").strip():
            raise ValueError("name 不能为空")
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        plain = generate_service_token()
        acct = {
            "id": uuid.uuid4().hex,
            "name": name.strip(),
            "role": role,
            "scopes": [str(s).strip() for s in (scopes or []) if str(s).strip()],
            "expires_at": expires_at,
            "created_by": created_by,
            "created_at": now,
            "disabled": False,
            "tokens": [{
                "id": uuid.uuid4().hex,
                "token_hash": "sha256:" + sha256_hex(plain),
                "created_at": now,
                "expires_at": None,
                "revoked": False,
            }],
        }
        self._service_account_store(project_id).insert(acct)
        logger.info("create MCP service account project_id=%s id=%s name=%s role=%s scopes=%d actor=%s",
                    project_id, acct["id"], acct["name"], role, len(acct["scopes"]), created_by)
        return acct, plain

    def get_service_account(self, project_id: str, account_id: str) -> dict | None:
        return self._service_account_store(project_id).get(account_id)

    def patch_service_account(self, project_id: str, account_id: str, *, role: str | None = None,
                              scopes: list[str] | None = None,
                              disabled: bool | None = None,
                              expires_at: str | None = ...) -> dict | None:
        """改 role / scopes / disabled / expires_at（传了才改；expires_at 传空串=清除过期时间）。
        返回更新后的账号；不存在返回 None。"""
        store = self._service_account_store(project_id)
        acct = store.get(account_id)
        if not acct:
            return None
        patch: dict[str, Any] = {}
        if role is not None:
            if role not in SERVICE_ACCOUNT_ROLES:
                raise ValueError(f"role 必须是 {list(SERVICE_ACCOUNT_ROLES)} 之一")
            patch["role"] = role
        if scopes is not None:
            patch["scopes"] = [str(s).strip() for s in scopes if str(s).strip()]
        if disabled is not None:
            patch["disabled"] = bool(disabled)
        if expires_at is not ...:
            # 显式传入（含 None/空串）= 清除；不传（... 哨兵）= 保持不变
            patch["expires_at"] = (expires_at.strip()
                                   if isinstance(expires_at, str) and expires_at.strip() else None)
        if patch:
            acct = store.update(account_id, patch)
        return acct

    def delete_service_account(self, project_id: str, account_id: str) -> bool:
        """删除账号（其全部 token 立即失效）。"""
        deleted = self._service_account_store(project_id).delete(account_id)
        if deleted:
            logger.info("delete MCP service account project_id=%s id=%s", project_id, account_id)
        return deleted

    def add_account_token(self, project_id: str, account_id: str,
                          expires_at: str | None = None) -> tuple[dict, str] | None:
        """新增（轮换）一枚 token，旧 token 不自动失效（单独吊销走 DELETE /tokens/{tid}）。
        返回 (token 记录, 明文)；账号不存在返回 None。"""
        store = self._service_account_store(project_id)
        acct = store.get(account_id)
        if not acct:
            return None
        plain = generate_service_token()
        tok = {"id": uuid.uuid4().hex, "token_hash": "sha256:" + sha256_hex(plain),
               "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
               "expires_at": expires_at, "revoked": False}
        tokens = list(acct.get("tokens") or [])
        tokens.append(tok)
        store.update(account_id, {"tokens": tokens})
        logger.info("add MCP service account token project_id=%s account_id=%s token_id=%s",
                    project_id, account_id, tok["id"])
        return tok, plain

    def revoke_account_token(self, project_id: str, account_id: str, token_id: str) -> bool:
        store = self._service_account_store(project_id)
        acct = store.get(account_id)
        if not acct:
            return False
        tokens = acct.get("tokens") or []
        changed = False
        for t in tokens:
            if t.get("id") == token_id and not t.get("revoked"):
                t["revoked"] = True
                t["revoked_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                changed = True
        if changed:
            store.update(account_id, {"tokens": tokens})
            logger.info("revoke MCP service account token project_id=%s account_id=%s token_id=%s",
                        project_id, account_id, token_id)
        return changed

    def _service_transport_denied(self) -> JSONResponse:
        return JSONResponse({"error": "UNSUPPORTED_TRANSPORT",
                             "detail": "服务账号仅支持 Streamable HTTP 传输（POST/GET /mcp/{project_id}），"
                                       "SSE 兼容传输只开放给 legacy 静态 token（迁移窗口内）"},
                            status_code=403)

    # ---------- 端点生命周期（P0-1/P0-2） ----------

    def _ensure_endpoint(self, project_id: str) -> _McpEndpoint:
        ep = self._endpoints.get(project_id)
        if ep is not None:
            ep.last_seen = time.monotonic()
            return ep
        # 超限淘汰最久空闲（发布态在磁盘，淘汰无副作用）
        if len(self._endpoints) >= MCP_MAX_PROJECTS:
            oldest = min(self._endpoints.values(), key=lambda e: e.last_seen)
            if oldest is not ep:
                self._evict(oldest.project_id)
        ep = _McpEndpoint(self, project_id)
        ep.start()
        self._endpoints[project_id] = ep
        return ep

    def _evict(self, project_id: str) -> None:
        ep = self._endpoints.pop(project_id, None)
        if ep is not None:
            logger.info("evict MCP endpoint project_id=%s", project_id)
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                # 同步上下文（同步路由 handler 跑在线程池，无运行中事件循环）：
                # task.cancel() 线程安全、取消在其所属循环上生效，
                # 避免 create_task 抛 "no running event loop"、stop 协程永不 await。
                task, ep._task = ep._task, None
                if task is not None and not task.done():
                    task.cancel()
                ep.started = False
                return
            asyncio.create_task(ep.stop())

    def start_sweeper(self) -> None:
        """启动空闲回收后台任务（main.py startup 调用）。"""
        if self._sweep_task and not self._sweep_task.done():
            return
        self._sweep_task = asyncio.create_task(self._sweep_loop(), name="mcp-idle-sweeper")

    async def _sweep_loop(self) -> None:
        while True:
            await asyncio.sleep(60)
            now = time.monotonic()
            for pid, ep in list(self._endpoints.items()):
                if now - ep.last_seen > MCP_IDLE_TIMEOUT:
                    self._evict(pid)

    # ---------- 连接处理（P0-1/P0-2） ----------

    def _ontologies(self, project_id: str) -> JsonStore:
        return JsonStore("ontologies", project_id=project_id)

    def _actions(self, project_id: str) -> JsonStore:
        return JsonStore("actions", project_id=project_id)

    def _not_published(self) -> JSONResponse:
        return JSONResponse({"error": ERR_NOT_PUBLISHED,
                             "detail": "项目未发布。请先在 MCP 接入页发布本体"}, status_code=404)

    def _unauthorized(self) -> JSONResponse:
        return JSONResponse({"error": ERR_UNAUTHORIZED,
                             "detail": "缺少或无效的 MCP 接入 token（Authorization: Bearer <token> 或 ?token=）"},
                            status_code=401)

    async def handle_sse(self, request):
        """SSE 兼容路径（2024-11-05）：FastAPI 路由入口（保留兼容，正常流量由中间件直通）。"""
        await self._run_sse(request.path_params["project_id"], request.scope,
                            request.receive, _asgi_send(request))

    async def handle_sse_asgi(self, project_id: str, scope, receive, send) -> None:
        """SSE GET 原始 ASGI 单响应入口：SDK connect_sse 自行发响应，框架不补发。"""
        await self._run_sse(project_id, scope, receive, send)

    async def _run_sse(self, project_id: str, scope, receive, send) -> None:
        """P0-2：不再"连接即注册"——未发布 404 NOT_PUBLISHED，未鉴权 401 UNAUTHORIZED。

        P1：SSE 兼容传输不对服务账号开放（403 指向 Streamable 路径）——服务账号的
        role/scopes 过滤依赖 Streamable 拦截层，SSE 长流缓冲到流尾会卡死，不为它开特例。
        """
        identity = self._token_identity(project_id, _scope_headers(scope), scope.get("query_string", b""))
        if identity is None:
            await self._unauthorized()(scope, receive, send)
            return
        if identity[0] in ("service", "user"):  # P1/V3.0：SSE 兼容传输仅开放给 legacy 静态 token
            who = "服务账号" if identity[0] == "service" else "用户级 token"
            await _asgi_json(scope, send, 403, {"error": "UNSUPPORTED_TRANSPORT",
                                                "detail": f"{who}仅支持 Streamable HTTP 传输（POST/GET /mcp/{{project_id}}）"})
            return
        if project_id not in self._published_ontologies:
            await self._not_published()(scope, receive, send)
            return
        self._ensure_endpoint(project_id)
        from mcp.server.sse import SseServerTransport
        transport = SseServerTransport(f"/mcp/{project_id}/messages/")
        # 有界引用：超限丢最旧（连接本身在客户端断开时由 SDK 自行收尾）
        self._sse_sessions.append((project_id, transport))
        while len(self._sse_sessions) > MAX_SSE_SESSIONS:
            self._sse_sessions.popleft()
        ep = self._endpoints[project_id]
        async with transport.connect_sse(scope, receive, send) as streams:
            await ep.mcp._lowlevel_server.run(
                streams[0], streams[1],
                ep.mcp._lowlevel_server.create_initialization_options(),
            )

    async def handle_messages(self, request):
        """SSE 兼容路径：POST /mcp/{project_id}/messages/（P0-2 同样先鉴权+发布校验）。"""
        project_id = request.path_params["project_id"]
        headers = {k.lower(): v for k, v in request.headers.items()}
        identity = self._token_identity(project_id, headers, request.url.query.encode())
        if identity is None:
            return self._unauthorized()
        if identity[0] in ("service", "user"):  # P1/V3.0：SSE 兼容传输仅开放给 legacy 静态 token
            return self._service_transport_denied()
        if project_id not in self._published_ontologies:
            return self._not_published()
        self._ensure_endpoint(project_id)
        # SSE 消息路由到对应 session：遍历该项目仍存活的 transport（session 由 SDK 按
        # session_id query 参数路由；旧 transport 引用已丢的会自然 404，客户端重连即可）
        from mcp.server.sse import SseServerTransport  # noqa: F401  (类型语义)
        candidates = [t for (pid, t) in self._sse_sessions if pid == project_id]
        if not candidates:
            return self._not_published()
        for transport in reversed(candidates):
            try:
                await transport.handle_post_message(request.scope, request.receive, _asgi_send(request))
                return
            except Exception:  # noqa: BLE001  (session 不匹配/已关闭 → 试下一个)
                continue
        return JSONResponse({"error": ERR_NOT_FOUND, "detail": "SSE 会话不存在或已过期，请重新连接"}, status_code=404)

    async def handle_messages_asgi(self, project_id: str, scope, receive, send) -> None:
        """SSE 兼容 POST 消息端点（原始 ASGI 单响应路径）。

        SDK ``handle_post_message`` 会自行经 ``send`` 发 202/4xx；若再落到 FastAPI
        函数路由，框架会补发一次隐式响应 → ASGI 双响应（BaseHTTPMiddleware
        "Response content longer than Content-Length" / body_stream AssertionError）。
        本方法由最外层 McpStreamableMiddleware 直通调用，响应仅一份。
        """
        query = scope.get("query_string", b"")
        identity = self._token_identity(project_id, _scope_headers(scope), query)
        if identity is None:
            await _asgi_json(scope, send, 401, {"error": ERR_UNAUTHORIZED,
                                                "detail": "缺少或无效的 MCP 接入 token"})
            return
        if identity[0] in ("service", "user"):  # P1/V3.0：SSE 兼容传输仅开放给 legacy 静态 token
            await _asgi_json(scope, send, 403, {"error": "UNSUPPORTED_TRANSPORT",
                                                "detail": "服务账号/用户级 token 仅支持 Streamable HTTP 传输（POST/GET /mcp/{project_id}）"})
            return
        if project_id not in self._published_ontologies:
            await _asgi_json(scope, send, 404, {"error": ERR_NOT_PUBLISHED,
                                                "detail": "项目未发布。请先在 MCP 接入页发布本体"})
            return
        self._ensure_endpoint(project_id)
        candidates = [t for (pid, t) in self._sse_sessions if pid == project_id]
        if not candidates:
            await _asgi_json(scope, send, 404, {"error": ERR_NOT_FOUND,
                                                "detail": "SSE 会话不存在或已过期，请重新连接"})
            return
        # SDK 按 query 中的 session_id 自行路由；响应由 SDK 发出，本层不再补发。
        try:
            await candidates[-1].handle_post_message(scope, receive, send)
        except Exception:  # noqa: BLE001
            # 多数异常发生在 SDK 已发响应之后，再发一次会构成双响应，仅记录日志。
            logger.exception("SSE messages 端点处理失败 project_id=%s", project_id)

    async def handle_streamable_request(self, project_id: str, scope, receive, send) -> None:
        """Streamable HTTP 分发（P0-1 + P1 服务账号 + V3.0 用户级 token）。

        V3.0 A 批身份分流（FP-A01/A02/A09）：
        - "user"：用户级 token 主身份 → _resolve_user_ctx 实时重算 → _intercept_user_request
          （四层交集 + tools/list 收窄 + 13 字段审计 + 请求上下文挂载）；
        - "service"：裸机器身份在 _token_identity 已拒绝（红线① 401），不达此处；
        - "legacy"：迁移窗口内直通（out_send=send，A06 过渡期口径）。
        """
        headers = _scope_headers(scope)
        identity = self._token_identity(project_id, headers, scope.get("query_string", b""))
        if identity is None:
            await _asgi_json(scope, send, 401, {"error": ERR_UNAUTHORIZED,
                                                "detail": "缺少或无效的 MCP 接入 token（V3.0 需用户级 token，机器身份单独不放行）"})
            return
        kind, payload = identity
        if project_id not in self._published_ontologies:
            await _asgi_json(scope, send, 404, {"error": ERR_NOT_PUBLISHED,
                                                "detail": "项目未发布。请先在 MCP 接入页发布本体"})
            return
        ep = self._ensure_endpoint(project_id)
        if not ep.started:
            # GAP-18：端点刚创建时 manager.run() 任务尚未被事件循环调度（started 滞后一拍），
            # 首调 503 属假故障。改为短轮询等待就绪（5s 上限），就绪即正常处理；
            # 超时仍未就绪（真启动失败）才回 503。
            for _ in range(100):
                if ep.started:
                    break
                await asyncio.sleep(0.05)
            if not ep.started:
                await _asgi_json(scope, send, 503, {"error": "MCP 端点启动中，请稍后重试"})
                return
        if kind == "user":
            ctx = self._resolve_user_ctx(project_id, payload)
            # V3.0 FP-E02：限流（鉴权后、执行前——401 不消耗配额；双维：用户+载体账号）
            from core.ratelimit import check_rate_limit, audit_rate_limited
            _uid = ctx.user_id or "anon"
            _allowed, _retry, _left = check_rate_limit(f"user:{_uid}")
            if ctx.acct is not None and ctx.acct.get("id"):
                _ok2, _retry2, _l2 = check_rate_limit(f"sa:{ctx.acct['id']}")
                _allowed = _allowed and _ok2
                _retry = max(_retry, _retry2)
            if not _allowed:
                audit_rate_limited(f"user:{_uid}", project_id, _retry)
                await _asgi_json(scope, send, 429,
                                 {"error": "RATE_LIMITED",
                                  "detail": f"调用过于频繁或超出日配额，请 {_retry:g}s 后重试",
                                  "retry_after": _retry},
                                 extra_headers=[(b"retry-after", str(int(max(1, _retry))).encode())])
                return
            receive, handled, out_send = await self._intercept_user_request(
                project_id, ctx, scope, receive, send)
            if handled:
                return
        elif kind == "service":
            receive, handled, out_send = await self._intercept_service_account(
                project_id, payload, scope, receive, send)
            if handled:
                return
        elif kind == "legacy":
            # FP-A06：迁移窗口内直通 + tools/call 工具级审计（VA16）
            receive, handled, out_send = await self._intercept_legacy_request(
                project_id, scope, receive, send)
            if handled:
                return
        else:
            out_send = send
        try:
            await ep.manager.handle_request(scope, receive, out_send)
        except Exception as e:  # noqa: BLE001
            logger.exception("streamable request 处理失败 project_id=%s path=%s", project_id, scope.get("path"))
            if scope.get("type") == "http":
                import contextlib
                with contextlib.suppress(Exception):
                    await _asgi_json(scope, send, 500, {"error": "INTERNAL", "detail": str(e)})

    # ---------- 发布 / 取消发布（P0-3：落盘） ----------

    def _ontology_names(self, project_id: str, ontology_ids: list[str]) -> list[dict]:
        store = self._ontologies(project_id)
        items = []
        for oid in ontology_ids:
            rec = store.get(oid)
            items.append({"ontology_id": oid, "name": (rec or {}).get("name") or oid})
        return items

    def publish(self, project_id: str, ontology_id: str) -> dict:
        rec = self._ontologies(project_id).get(ontology_id)
        if not rec:
            return {"published": False, "error": "本体不存在"}
        ids = self._published_ontologies.setdefault(project_id, [])
        if ontology_id not in ids:
            ids.append(ontology_id)
        self._persist_published(project_id)  # P0-3：落盘，重启不丢
        logger.info("publish MCP server project_id=%s ontology_id=%s ontologies=%d tools=%s",
                    project_id, ontology_id, len(ids), list(TOOLS_CONTRACT.keys()))
        return {
            "published": True,
            "project_id": project_id,
            "ontology_id": ontology_id,
            "endpoint": f"/mcp/{project_id}",
            "tools": list(TOOLS_CONTRACT.keys()),
            "published_ontologies": self._ontology_names(project_id, ids),
        }

    def unpublish(self, project_id: str, ontology_id: str | None = None) -> dict:
        ids = self._published_ontologies.get(project_id, [])
        if ontology_id:
            if project_id not in self._published_ontologies or not ids:
                return {"published": False, "error": "MCP Server 未发布"}
            if ontology_id in ids:
                ids.remove(ontology_id)
            if not ids:
                self._published_ontologies.pop(project_id, None)
                self._persist_published(project_id)
                self._evict(project_id)
            else:
                self._persist_published(project_id)
            logger.info("unpublish MCP ontology project_id=%s ontology_id=%s remaining=%d", project_id, ontology_id, len(ids))
            return {"published": bool(self._published_ontologies.get(project_id)), "project_id": project_id,
                    "ontology_id": ontology_id, "message": "已取消发布该本体"}
        if project_id not in self._published_ontologies:
            return {"published": False, "error": "MCP Server 未发布"}
        self._published_ontologies.pop(project_id, None)
        self._persist_published(project_id)
        self._evict(project_id)
        logger.info("unpublish MCP server project_id=%s", project_id)
        return {"published": False, "project_id": project_id, "message": "已取消发布"}

    # ---------- 状态 / 工具元数据（P0-1：transports 与协议版本可见） ----------

    TRANSPORTS = ["streamable-http", "sse"]
    PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]

    def status(self, project_id: str | None = None) -> dict:
        if project_id:
            disabled = self._disabled_tools(project_id)
            return {
                "published": project_id in self._published_ontologies,
                "endpoint": f"/mcp/{project_id}",
                "messages_endpoint": f"/mcp/{project_id}/messages/",
                "transports": self.TRANSPORTS,
                "protocol_versions": self.PROTOCOL_VERSIONS,
                # M4-K（P1）：项目级 tools 反映实际启用工具；tool_config 单独提供开关明细
                "tools": [name for name in TOOLS_CONTRACT if name not in disabled],
                "tool_config": {"enabled": [name for name in TOOLS_CONTRACT if name not in disabled],
                                 "disabled": sorted(disabled)},
                "published_ontologies": self._ontology_names(project_id, self._published_ontologies.get(project_id, [])),
                "token": self.token_status(project_id),
                "resident": project_id in self._endpoints,
            }
        return {
            "published_projects": [
                {
                    "project_id": pid,
                    "endpoint": f"/mcp/{pid}",
                    "published_ontologies": self._ontology_names(pid, self._published_ontologies.get(pid, [])),
                    "token_configured": bool(self._token_record(pid)),
                }
                for pid in self._published_ontologies
            ],
            "transports": self.TRANSPORTS,
            "protocol_versions": self.PROTOCOL_VERSIONS,
            "tools": list(TOOLS_CONTRACT.keys()),
        }

    def published_ids(self, project_id: str) -> list[str]:
        """已发布本体清单（公开只读，供 MCP 列表接口使用）。"""
        return list(self._published_ontologies.get(project_id, []))

    def server_active(self, project_id: str) -> bool:
        """项目 MCP 是否已发布（P0-3：以持久化清单为准，不再等于"内存里有实例"）。"""
        return project_id in self._published_ontologies

    def tools(self) -> list[dict[str, Any]]:
        """M4-K（P0）：对外工具目录（完整契约，含前置/后置条件与读写边界）。

        供前端「工具目录」展示有副作用工具警示；返回全部 14 个已注册工具及其
        reads/writes/preconditions/postconditions/side_effect 元数据（契约静态，不受
        按项目工具暴露开关影响——开关只影响实际 tools/list 与 tools/call）。
        """
        return [
            {
                "name": name,
                "description": meta.get("description", ""),
                "side_effect": meta.get("side_effect", False),
                "reads": meta.get("reads", []),
                "writes": meta.get("writes", []),
                "preconditions": meta.get("preconditions", []),
                "postconditions": meta.get("postconditions", []),
                "example": self._tool_example(name),
            }
            for name, meta in TOOLS_CONTRACT.items()
        ]

    def _tool_example(self, tool_name: str) -> dict[str, Any]:
        examples = {
            "ontology_query": {"method": "tools/call", "params": {"name": "ontology_query", "arguments": {"ontology_id": "<ontology_id>"}}},
            "inference_trace": {"method": "tools/call", "params": {"name": "inference_trace", "arguments": {"ontology_id": "<ontology_id>"}}},
            "instance_get": {"method": "tools/call", "params": {"name": "instance_get", "arguments": {"ontology_id": "<ontology_id>", "object_type": "Activity"}}},
            "instance_upsert": {"method": "tools/call", "params": {"name": "instance_upsert", "arguments": {"ontology_id": "<ontology_id>", "object_type": "travel_cost_baseline", "items": [{"code": "美国", "flight": 10000, "hotel": 1890, "meal": 385, "misc": 315}], "dry_run": True}}},
            "action_invoke": {"method": "tools/call", "params": {"name": "action_invoke", "arguments": {"action_id": "<action_id>", "confirmation_token": "<token>"}}},
            "term_lookup": {"method": "tools/call", "params": {"name": "term_lookup", "arguments": {"term": "客户", "value": "C0001", "dry_run": True}}},
            "capability_call": {"method": "tools/call", "params": {"name": "capability_call", "arguments": {"capability": "cap_onsite_rate_d3", "instance_id": "<record_id>", "dry_run": True}}},
        }
        return examples.get(tool_name, {})

    def mount(self, app):
        """将 MCP 端点挂载到 FastAPI app（路由定义在 main.py；Streamable 走 McpStreamableMiddleware）。"""
        logger.info("MCP Server 已挂载 /mcp/{project_id}（streamable-http + sse 兼容），工具: %s", list(TOOLS_CONTRACT.keys()))


def _resolve_ontology_id(owner: "McpServer", project_id: str, identifier: str) -> str:
    """P0-1：把调用方传入的 identifier（精确本体 ID / 本体名称）解析成真实 ontology_id。

    规则：先精确 ID 匹配；失败再按本体 name 匹配（去首尾空格 + 小写归一）；
    都失败抛 NOT_FOUND（语义：没有这个本体/名称，区别于 NOT_PUBLISHED=本体存在但未发布）。
    """
    identifier = (identifier or "").strip()
    records = owner._ontologies(project_id).all()
    by_id = {o.get("id"): o for o in records}
    if identifier in by_id:
        return identifier
    norm = identifier.lower()
    for o in records:
        if (o.get("name") or "").strip().lower() == norm:
            return o.get("id")
    avail = "、".join(f"{o.get('id')}（{o.get('name') or ''}）" for o in records[:10])
    more = f" 等 {len(records)} 个" if len(records) > 10 else ""
    raise _err(ERR_NOT_FOUND,
               f"本体 '{identifier}' 不存在。本项目本体：{avail or '（无）'}{more}。"
               "可用本体名称或 32 位 ID 重试；ontology_query 不传 ontology_id 可列出已发布本体。")


def _normalize_fields(fields) -> list[str]:
    """P1：fields 容错双形态——逗号分隔字符串（与 stdio bridge 一致）或数组；空串/None → []。

    背景：旧 `list[str] | None` 签名下，客户端把未提供/空的 fields 序列化成 ''（str），
    pydantic 校验直接报 list_type，工具一调用就不可用；统一为字符串优先 + 数组兼容。
    """
    if fields is None:
        return []
    if isinstance(fields, (list, tuple, set)):
        return [str(f).strip() for f in fields if str(f).strip()]
    return [f.strip() for f in str(fields).split(",") if f.strip()]


def _require_published(owner: "McpServer", project_id: str, ontology_id: str) -> None:
    """P0-3：工具层发布态校验——未发布的 ontology_id 拒绝为 isError NOT_PUBLISHED。

    调用前置 _resolve_ontology_id，故此处 ontology_id 必为已存在的本体；
    文案带出已发布清单（id+名称），避免"参数传错"被误读为"项目未发布"。
    """
    if ontology_id not in owner._published_ontologies.get(project_id, ()):
        published = owner._published_ontologies.get(project_id, [])
        names = {o.get("id"): (o.get("name") or "") for o in owner._ontologies(project_id).all()}
        listing = "；".join(f"{oid}（{names.get(oid, '')}）" for oid in published) or "（无，本项目未发布任何本体）"
        raise _err(ERR_NOT_PUBLISHED,
                   f"本体 {ontology_id}（{names.get(ontology_id, '')}）未发布。"
                   f"本项目已发布本体：{listing}。请先在 MCP 接入页发布，或改用上述已发布本体。")


def _register_tools(owner: "McpServer", project_id: str, m) -> None:
    """注册对外工具（契约签名保持稳定；P0-3 发布校验 + P1-4 分页 + P1-5 错误语义）。"""
    ontologies = owner._ontologies(project_id)
    actions = owner._actions(project_id)
    _register_orchestration_tools(owner, project_id, m)  # V3.0 X01 编排反向暴露
    _register_g02_tools(owner, project_id, m)  # V3.0 G02 反解 MCP 工具层

    @m.tool()
    def ontology_query(ontology_id: str = "", query: str = "", version: str = "") -> str:
        """查询本体结构：返回对象、属性、关系摘要。ontology_id 接受本体名称或 32 位 ID（先名称解析再校验发布态）；
        留空则返回本项目已发布本体清单（ontology_id/name/object_count），供先枚举再精确查询。
        query 可填对象 id 或名称做子串过滤（可选）。
        version 固定版本引用（如 1.0；缺省=当前稳定版，V2-07 TC-07-06 旧版本持续可用）。
        """
        oid = (ontology_id or "").strip()
        if not oid:
            # P2-①：空 id 枚举已发布本体（防外部 Agent 猜 ID）
            published = owner._published_ontologies.get(project_id, [])
            by_id = {o.get("id"): o for o in owner._ontologies(project_id).all()}
            items = [
                {
                    "ontology_id": poid,
                    "name": (by_id.get(poid) or {}).get("name") or poid,
                    "object_count": len((by_id.get(poid) or {}).get("objects") or []),
                }
                for poid in published
            ]
            return json.dumps({
                "published": bool(published),
                "count": len(items),
                "ontologies": items,
                "hint": "从清单取 ontology_id（或本体名称）后可精确查询结构/实例。",
            }, ensure_ascii=False)
        oid = _resolve_ontology_id(owner, project_id, oid)
        _require_published(owner, project_id, oid)
        rec = ontologies.get(oid) or {}
        if version:  # V2-07：固定版本引用（旧版本持续可用）
            from api.router_changesets import resolve_versioned
            from core.responses import ApiError
            try:
                _rec, override = resolve_versioned(rec, version)
                rec = {**rec, **override}
            except ApiError as e:
                raise _err(ERR_NOT_FOUND, e.message)
        objects = rec.get("objects", [])
        if query:
            objects = [o for o in objects if query in (o.get("id") or "") or query in (o.get("name") or "")]
        summary = {
            "ontology_id": oid,
            "name": rec.get("name"),
            # V2-07：显式 version 时回显解析到的固定版本，便于外部 Agent 核对引用
            "version": version or (rec.get("published_version") or rec.get("version") or ""),
            "objects": [
                {
                    "id": o["id"],
                    "name": o.get("name"),
                    # 属性/关系 id 清单：外部 Agent 投影实例字段（instance_get fields）的依据
                    "attributes": [a.get("id") for a in o.get("attributes", []) if a.get("id")],
                    "relations": [r.get("id") for r in o.get("relations", []) if r.get("id")],
                    "attribute_count": len(o.get("attributes", [])),
                    "relation_count": len(o.get("relations", [])),
                }
                for o in objects
            ],
        }
        return json.dumps(summary, ensure_ascii=False)

    @m.tool()
    def inference_trace(ontology_id: str) -> str:
        """返回 OWL2-RL 风格推理链路。ontology_id 接受本体名称或 32 位 ID。"""
        oid = _resolve_ontology_id(owner, project_id, ontology_id)
        _require_published(owner, project_id, oid)
        rec = ontologies.get(oid) or {}
        try:
            steps = _run_inference(rec)
            return json.dumps({"ontology_id": oid, "steps": steps}, ensure_ascii=False)
        except Exception as e:  # noqa: BLE001
            raise _err(ERR_NOT_FOUND, f"推理链路生成失败: {e}")

    @m.tool()
    def instance_get(ontology_id: str, object_type: str = "", instance_id: str = "",
                     key_value: str = "",
                     limit: int = 50, offset: int = 0, fields: str | list[str] = "",
                     include_trace: bool = False) -> str:
        """查询已落库实例（ABox）。ontology_id 接受本体名称或 32 位 ID。
        limit 默认 50/上限 200，offset 翻页，fields 为逗号分隔字符串或数组的属性名，做投影
        （如 "attr_name,attr_age"）。

        key_value：按对象业务主键（stable_key）值精确过滤（如差旅基线的 "美国"/"TC-1000"），
        用于按业务键定位单条/少量实例——避免为找一条记录而全量翻页。可与 object_type 组合。
        返回 total/has_more；结果被截断时会提示用 object_type 过滤或 offset 取余下数据。
        include_trace=true 时响应附加 data.trace（统一过程链，V2-22）；过程链恒落库（append-only）。
        """
        oid = _resolve_ontology_id(owner, project_id, ontology_id)
        _require_published(owner, project_id, oid)
        lim = max(1, min(int(limit or INSTANCE_DEFAULT_LIMIT), INSTANCE_MAX_LIMIT))
        off = max(0, int(offset or 0))
        field_list = _normalize_fields(fields)
        records = _load_instances(project_id, oid)
        if object_type:
            records = [r for r in records if (r or {}).get("object_type") == object_type]
        if instance_id:
            records = [r for r in records
                       if instance_id in (((r or {}).get("instance") or {}).get("id"),
                                           ((r or {}).get("instance") or {}).get("node_id"))]
        if key_value:
            # 按业务主键值定位（stable_key_value 在入库时已归一 str 化存储；str 比较防类型漂移）
            records = [r for r in records
                       if str((r or {}).get("stable_key_value")) == str(key_value)]
        total = len(records)
        page = records[off: off + lim]
        # V2-02（M4-A①）：源连接型实例内容值按需回源（治理身份——MCP token 为项目级无用户映射；
        # 回退底/不可用语义见 content_access.federate_values，来源标记在 content_resolution）
        # GAP-16：页面内多行回源改线程池并行（保持行序，总时延≈最慢单源）
        import content_access
        if any(content_access.is_federated(project_id, r) for r in page):
            from concurrent.futures import ThreadPoolExecutor

            def _merge_row(r):
                return content_access.merge_record_content(project_id, r, user_id=None)

            with ThreadPoolExecutor(max_workers=min(8, max(1, len(page)))) as ex:
                page = list(ex.map(
                    lambda r: _merge_row(r) if content_access.is_federated(project_id, r) else r,
                    page))
        if field_list:
            page = [dict(r) for r in page]
            for r in page:
                inst = r.get("instance") or {}
                r["instance"] = {k: inst[k] for k in field_list if k in inst}
        has_more = off + len(page) < total
        payload: dict[str, Any] = {
            "ontology_id": oid,
            "total": total,
            "offset": off,
            "limit": lim,
            "has_more": has_more,
            "count": len(page),
            "instances": page,
        }
        if has_more and not (object_type or instance_id):
            payload["hint"] = (f"共 {total} 条，本次返回 {off + 1}-{off + len(page)} 条。"
                               "建议加 object_type 缩小范围，或用 offset 取余下数据；"
                               "若只需按业务主键查某条，可用 key_value=<业务键值> 精确定位。")
        # V2-22（M4-J）：过程链恒落库（append-only），仅响应附带受 include_trace 控制。
        trace = make_instance_get_steps(None, payload).to_trace()
        record_trace(project_id, trace, source="mcp:instance_get")
        if include_trace:
            payload["process_trace"] = trace
        return json.dumps(payload, ensure_ascii=False)

    @m.tool()
    def instance_upsert(ontology_id: str, object_type: str, items: list | str = "",
                        replace: bool = False, dry_run: bool = False,
                        reason: str = "", include_trace: bool = False) -> str:
        """按业务主键（stable_key）批量新增/更新已落库实例（ABox 写回，MCP 通道）。
        ontology_id 接受本体名称或 32 位 ID；object_type 必填（对象 id 或名称，限定写入对象，
        避免误改其它对象）。

        items：对象属性对象数组（属性 id → 值，如 {"code":"美国","flight":10000,...}）。
        按该对象 stable_key 字段的值定位已有实例：命中→合并更新（保留原 record id 与本次未
        携带字段；replace=true 则整体替换、清空未携带字段），未命中→新增。
        关键：**无需先 instance_get 全量拉取再逐条改**——直接按业务键 upsert，返回逐行摘要
        （op=update/create/skipped + 变更字段）与汇总，避免大响应/上下文溢出。
        典型用法：刷新某基线表（如差旅成本）时，把新值按 stable_key 值（国家/编码）提交即可。

        dry_run=true 仅试算每行将 update/create/skip 及变更字段，不落库。
        仅适用于上传型实例（源连接型内容值不落本地，命中的联邦实例会被跳过并提示）。
        写入后按受影响基线把命中的能力结果标记 stale（可用 capability_call 重算）。
        单批上限 500 条（超限请分批）。
        include_trace=true 时响应附加 process_trace（统一过程链，V2-22）；过程链恒落库（append-only）。
        """
        oid = _resolve_ontology_id(owner, project_id, ontology_id)
        _require_published(owner, project_id, oid)
        import content_access as _ca
        from core.instance_store import get_instance_store
        from api import router_ingest as _ri
        from ingestion import validate_instance as _validate

        # items 容错：列表或 JSON 字符串（AI 客户端可能序列化为字符串）
        arr = items
        if isinstance(arr, str):
            arr = json.loads(arr) if arr.strip() else []
        if not isinstance(arr, list) or not arr:
            raise _err(ERR_INVALID_ARGUMENT, "items 必须是非空数组（对象属性 id → 值）")
        if len(arr) > INSTANCE_UPSERT_MAX_ITEMS:
            raise _err(ERR_TOO_LARGE, f"单批最多 {INSTANCE_UPSERT_MAX_ITEMS} 条，本次 {len(arr)} 条，请分批调用")
        rows = [dict(r) for r in arr if isinstance(r, dict)]
        if not rows:
            raise _err(ERR_INVALID_ARGUMENT, "items 必须是非空对象数组")

        ontology = ontologies.get(oid) or {}
        # object_type 名称/ id 双通道
        obj_meta = next((o for o in (ontology.get("objects") or []) if o.get("id") == object_type), None)
        if not obj_meta:
            obj_meta = next((o for o in (ontology.get("objects") or []) if o.get("name") == object_type), None)
        if not obj_meta:
            avail = "、".join(o.get("id") or "" for o in (ontology.get("objects") or [])[:10])
            raise _err(ERR_NOT_FOUND, f"本体 {oid} 中不存在对象 {object_type}（候选：{avail}）")
        object_type = obj_meta["id"]

        key = _ri._stable_key_for(ontology, object_type)
        if not key:
            raise _err(ERR_NO_STABLE_KEY,
                       f"对象 {object_type} 未定义业务主键（stable_key），无法按键 upsert；"
                       "请先在本体建模中为该对象指定 stable_key，或改用平台前端数据导入。")

        store = get_instance_store(project_id)
        match_index = _ri._build_stable_key_index(store, oid, object_type, key)
        existing_rows = [r for r in store.find(object_type=object_type, limit=None)
                         if r.get("ontology_id") in (None, "", oid)]
        operator = "mcp"
        eff_reason = reason or "MCP 批量 upsert（按业务主键）"

        items_out: list[dict] = []
        changed_ids: list[str] = []
        for row in rows:
            kv = row.get(key)
            if kv is None or str(kv) == "":
                items_out.append({"op": "skipped", "key_value": None,
                                  "error": f"缺少业务主键字段 {key}，无法定位/新增"})
                continue
            inst_in = {k: v for k, v in row.items() if not (k == "object_type" and v in (None, ""))}
            matched = match_index.get(_ri._stable_key_tuple(oid, key, kv))
            if matched is not None:
                if _ca.is_federated(project_id, matched):
                    items_out.append({"op": "skipped", "key_value": kv,
                                      "record_id": matched.get("id"),
                                      "error": "源连接型实例内容值不在本地存储（V2-02 INV-1），请在源业务系统修改"})
                    continue
                before = dict(matched.get("instance") or {})
                merged = dict(inst_in) if replace else {**before, **inst_in}
                checked = _validate(ontology, merged, object_type, existing=existing_rows,
                                    exclude_id=matched.get("id"), strict_fields=replace)
                if checked["violations"]:
                    items_out.append({"op": "skipped", "key_value": kv,
                                      "record_id": matched.get("id"),
                                      "error": "校验未通过: " + "；".join(v.get("message", "") for v in checked["violations"])})
                    continue
                changed_fields = sorted(k for k in set(merged) | set(before) if before.get(k) != merged.get(k))
                items_out.append({"op": "update", "key_value": kv,
                                  "record_id": matched.get("id"), "changed_fields": changed_fields})
                if not dry_run and changed_fields:
                    store.update(matched.get("id"),
                                 {"instance": merged, "stable_key": key, "stable_key_value": kv})
                    _ri._write_change_log(project_id, matched, before, merged, eff_reason,
                                          operator, "MCP-UPSERT/replace" if replace else "MCP-UPSERT")
                    changed_ids.append(matched.get("id"))
            else:
                checked = _validate(ontology, inst_in, object_type, existing=existing_rows,
                                    exclude_id=None, strict_fields=replace)
                if checked["violations"]:
                    items_out.append({"op": "skipped", "key_value": kv,
                                      "error": "校验未通过: " + "；".join(v.get("message", "") for v in checked["violations"])})
                    continue
                items_out.append({"op": "create", "key_value": kv, "record_id": None,
                                  "changed_fields": sorted(inst_in)})
                if not dry_run:
                    rid = f"{object_type}_{uuid.uuid4().hex}"
                    store.insert({"id": rid, "project_id": project_id, "ontology_id": oid,
                                  "object_type": object_type, "instance": dict(inst_in),
                                  "stable_key": key, "stable_key_value": kv,
                                  "imported_at": _ri._now()})
                    match_index[_ri._stable_key_tuple(oid, key, kv)] = {
                        "id": rid, "ontology_id": oid, "stable_key": key,
                        "stable_key_value": kv, "instance": inst_in}
                    existing_rows.append({"id": rid, "ontology_id": oid, "object_type": object_type,
                                          "instance": inst_in})
                    _ri._write_change_log(project_id, {"id": rid, "object_type": object_type},
                                          {}, inst_in, eff_reason, operator, "MCP-UPSERT")
                    changed_ids.append(rid)

        updated = sum(1 for it in items_out if it["op"] == "update")
        created = sum(1 for it in items_out if it["op"] == "create")
        skipped = [it for it in items_out if it["op"] == "skipped"]

        stale_marked = 0
        if not dry_run and changed_ids:
            for iid in dict.fromkeys(changed_ids):
                info = _ri._invalidate_capability_results(project_id, iid)
                stale_marked += int(info.get("marked") or 0)
            for o in {oid}:
                _ri._sync_rdf(project_id, o)

        payload: dict[str, Any] = {
            "ontology_id": oid, "object_type": object_type, "stable_key": key,
            "dry_run": bool(dry_run), "replace_mode": bool(replace),
            "input_count": len(rows), "updated": updated, "created": created,
            "skipped": skipped,
            "items": items_out,
            "stale_marked": stale_marked,
            "hint": ("dry_run=true：以上为试算预览，未落库；确认无误后去掉 dry_run 重调即生效。"
                     if dry_run else
                     "已落库；受影响能力结果已标记 stale（可用 capability_call 重算）。"),
        }
        trace = make_instance_upsert_steps(None, payload).to_trace()
        record_trace(project_id, trace, source="mcp:instance_upsert")
        if include_trace:
            payload["process_trace"] = trace
        return json.dumps(payload, ensure_ascii=False)

    @m.tool()
    def lineage_get(instance_id: str) -> str:
        """V2-08 细粒度血缘（M3-B）：查已落库实例的垂直链血缘（instance_id 为实例记录 ID）。

        返回六要素：来源系统（MCP 连接）/源字段（field_map_source=dictionary 时附
        字典术语解析路径）/导入批次（候选）/fetched_at/转换规则（公式能力版本＋
        输入原始值＋lookup 命中明细）/上游实例（公式 lookup 命中的基线实例）。
        与 REST GET /api/lineage/instances/{instance_id} 及前端实例详情面板同一装配，
        API/MCP/UI 三通道一致。联邦读内容不持久化，故不出现联邦读血缘。
        """
        from core.instance_store import get_instance_store
        rec = get_instance_store(project_id).get(instance_id)
        if not rec:
            raise _err(ERR_NOT_FOUND, f"实例 {instance_id} 不存在")
        oid = rec.get("ontology_id")
        if oid:
            _require_published(owner, project_id, oid)
        data = build_instance_lineage(project_id, instance_id)
        return json.dumps(data, ensure_ascii=False)

    @m.tool()
    def quality_health(ontology_id: str, limit: int = 5) -> str:
        """V2-21 数据健康度（M3-C）：查本体四维健康（完整性/唯一性/合规性/新鲜度）＋质量趋势。

        health=最新快照（无快照则即时计算，不落快照）；trend=快照序列（旧→新，附
        caliber_changed/scale_changed/is_baseline 标注——口径变化不等同于质量下降）。
        指标恒伴随规模（scale）展示；执行通道（local_snapshot/local_full/
        governance_sampled/source_required）随指标给出。观测性指标，不阻断。
        与 REST GET /api/quality/ontologies/{id}/health 及前端「数据健康度」tab 同一引擎。
        """
        _require_published(owner, project_id, ontology_id)
        from data_quality import evaluate_ontology, latest_snapshot, list_snapshots
        snap = latest_snapshot(project_id, ontology_id)
        if snap is not None:
            health = {**snap, "is_snapshot": True}
        else:
            health = {**evaluate_ontology(project_id, ontology_id, actor="mcp", save=False),
                      "is_snapshot": False}
        trend = list_snapshots(project_id, ontology_id, limit=max(1, min(int(limit or 5), 50)))
        return json.dumps({"health": health, "trend": trend}, ensure_ascii=False)

    @m.tool()
    def connection_health(connection_id: str) -> str:
        """V2-12 连接健康视图（M3-D）：查外部系统连接的健康状态（查询类调用，AI 判定数据新鲜度用）。

        覆盖三类连接调用的成功率/时延/最近成功（read 手工拉取 / cdc 流式变更 /
        federation 联邦查询）＋ CDC 状态（running/not_supported/disabled/
        stopped_drift/circuit_open：通道/游标/熔断/最近事件/最近告警）＋
        最近 schema 检查（V2-11，时间+距今 xx小时xx分xx秒）。
        cdc_status=not_supported 时新鲜度降级为周期拉取+联邦读；
        AI 被问及"是否在库"等实时性问题时，应据此判断平台快照时效并回源联邦查询。
        与 REST GET /api/mcp/connections/{id}/health 同一口径（schema_drift.health_info）。
        """
        from schema_drift import health_info
        return json.dumps(health_info(project_id, connection_id), ensure_ascii=False)

    @m.tool()
    def action_invoke(action_id: str, confirmation_token: str = "",
                      input: str = "", dry_run: bool = False,
                      include_trace: bool = False) -> str:
        """触发/确认执行 Action（V2-13 回写风险分级，trigger_source=mcp）。

        - 传 input（JSON 字符串）触发执行：按 risk_level 分流——
          low 映射门禁通过即自动回写；medium AI 三条件评估通过自动回写、
          否则返回 confirmation_token 升级人工确认；high 返回 confirmation_token 待确认。
        - 传 confirmation_token 确认回写（签核标识=当前调用者身份+时间戳）。
        - dry_run=true 仅预览 planned_payload 与映射门禁结果，不回写。
        未启用真实回写（ONTOLOGY_WRITEBACK_ENABLED=false）时返回展示模式结果。
        include_trace=true 时响应附加 data.trace（统一过程链，V2-22）；过程链恒落库（append-only）。
        """
        rec = actions.get(action_id)
        if not rec:
            raise _err(ERR_NOT_FOUND, f"Action {action_id} 不存在")
        # MCP 层无用户会话：调用者身份记为 mcp（与平台其它 MCP 操作 actor 口径一致），
        # 签核标识 = mcp + 时间戳（V2-13）
        mcp_actor = {"username": "mcp", "role": "mcp"}
        if confirmation_token:
            result = owner._action_engine.confirm(confirmation_token,
                                                  {"action": rec, "project_id": project_id},
                                                  actor=mcp_actor, trigger_source="mcp")
        else:
            parsed_input: dict = {}
            if input.strip():
                try:
                    parsed_input = json.loads(input)
                    if not isinstance(parsed_input, dict):
                        raise ValueError("input 必须是 JSON 对象")
                except Exception as e:
                    raise _err(ERR_INVALID_ARGUMENT, f"input 不是合法 JSON 对象：{e}")
            result = owner._action_engine.execute(rec, {"input": parsed_input, "dry_run": dry_run},
                                                  project_id=project_id,
                                                  actor=mcp_actor, trigger_source="mcp")
        # V2-22（M4-J）：过程链恒落库（append-only），仅响应附带受 include_trace 控制。
        trace = make_action_steps(None, rec, result).to_trace()
        record_trace(project_id, trace, log_id=result.get("log_id"),
                     source="mcp:action_invoke")
        if include_trace:
            result["process_trace"] = trace
        return json.dumps(result, ensure_ascii=False)

    @m.tool()
    def term_lookup(term: str, value: str = "", systems: str = "", limit: int = 50,
                   dry_run: bool = False, confirm_cost: bool = False) -> str:
        """数据字典联邦查询（M1-A / V2-01）。把输入词解析成标准词条（精确→同义词→确定性
        语义近似，不猜测），再按各外部系统自己的字段名并行只读查询，语义归一后合并。

        term 业务词或同义词（如"客户"）；value 待查键值（如客户编码）；
        systems 可选，逗号分隔的连接 id 或连接显示名（缺省=全部覆盖系统）；
        limit 每系统最多返回行数（默认 50 / 上限 500）；
        dry_run=true 仅预览成本（cost_estimate），不发起外呼；
        结果 status=cost_confirmation_required 时，确认后以 confirm_cost=true 重调（或放弃）；
        结果 status=needs_disambiguation 时，从 candidates（含置信度）交人工选择，
        确认后可将所选晋升为同义词再查（届时走精确匹配）。
        同 key 值冲突并存并附来源标记，权威来源取权威值；未覆盖系统显式列入 uncovered；
        全过程写入审计（term_lookup_audit）。
        """
        from dictionary import federated_lookup
        res = federated_lookup(project_id, term, value=value, systems=systems,
                               limit=limit, dry_run=dry_run, confirm_cost=confirm_cost,
                               actor="mcp")
        status = res.get("status")
        if status == "term_not_found":
            raise _err(ERR_TERM_NOT_FOUND,
                       res.get("hint") or "数据字典中未找到匹配词条（显式未覆盖，不猜测）")
        if status == "error":
            per = res.get("per_system") or {}
            detail = "；".join(f"{s}: {r.get('error') or r.get('status')}"
                               for s, r in per.items()) or res.get("error") or "无已覆盖系统"
            raise _err(ERR_FEDERATED_FAILED, f"全部覆盖系统查询失败：{detail}")
        return json.dumps(res, ensure_ascii=False)

    @m.tool()
    def capability_call(capability: str, instance_id: str = "", dry_run: bool = False,
                        inputs: dict | None = None, include_trace: bool = False) -> str:
        """执行已发布(active)能力（M1-B / V2-04 首片，派生型 expression 实现）。
        结果含四要素溯源：能力版本 + 输入实例 + lookup 命中（record_id/编码/原始值）+ 计算值。

        capability 能力 name 或 id；留空则返回本项目已发布能力清单（供先枚举再执行）。
        instance_id 目标实例 record_id（能力 object_type 下的实例）；
        dry_run=true 不写回实例（试算）。
        inputs（M1-E / TCE2E-01）：本次联邦读结果（如 term_lookup 合并出的库存量/PN/需求量）
        作为临时输入覆盖，仅参与本次计算、**不落库为实例内容**；返回 input_overrides /
        data_gaps / inputs_persisted=false 供外部 Agent 组装带溯源回答。
        仅 active 能力可经 MCP 执行，draft 返回 FORBIDDEN_DRAFT 错误。
        include_trace=true 时响应附加 data.trace（统一过程链，V2-22）；过程链恒落库（append-only）。
        """
        from capabilities import CapabilityApiError, CapabilityService

        svc = CapabilityService(project_id)
        name_or_id = (capability or "").strip()
        if not name_or_id:
            items = [
                {"name": r["name"], "id": r["id"], "version": r.get("version"),
                 "object_type": r.get("object_type"), "output_attribute": r.get("output_attribute")}
                for r in svc.list_capabilities(status="active")
            ]
            return json.dumps({"published": bool(items), "count": len(items),
                               "capabilities": items,
                               "hint": "从清单取 name 后以 capability_call(name, instance_id) 执行。"},
                              ensure_ascii=False)
        rec = svc.get_by_name(name_or_id)
        if rec is None:
            rec = svc.get_capability(name_or_id)  # 按 id 查
        if rec is None:
            raise _err(ERR_NOT_FOUND, f"能力不存在: {name_or_id}")
        try:
            res = svc.execute(rec["id"], instance_id, channel="mcp",
                              trigger_source="mcp", mcp_only=True, dry_run=dry_run,
                              inputs=inputs)
        except CapabilityApiError as e:
            raise _err(ERR_CAPABILITY_FAILED,
                       f"{e.code}: {e.message} (http_status={e.http_status})")
        # V2-22（M4-J）：过程链恒落库（append-only），仅响应附带受 include_trace 控制。
        # 原有四要素溯源 res["trace"] 保留，统一过程链用独立键 process_trace（两层并存）。
        trace = make_capability_steps(None, rec, res).to_trace()
        record_trace(project_id, trace, source="mcp:capability_call")
        if include_trace:
            res["process_trace"] = trace
        return json.dumps(res, ensure_ascii=False)

    @m.tool()
    def alignment_candidates(ontology_a: str = "", ontology_b: str = "") -> str:
        """V2-02 跨本体对齐候选检测（M4-A②，只读）：key overlap / common origin / semantic /
        structural 四类信号＋置信度＋证据。MCP 通道访问边界=发布态（与其他工具一致，
        仅已发布本体参与），与 REST POST /api/alignment/candidates 同一检测引擎
        （REST 通道按当前用户可见性过滤，MCP 通道按发布态预筛）。

        ontology_a/ontology_b（名称或 32 位 ID）同时给出时只计算该对的对象级信号；
        留空则全量扫描本项目已发布本体对（被拒对不重提，除非证据显著变化 repropose=true）。
        """
        import alignment as _al
        from api.router_projects import get_project_store
        if bool(ontology_a) != bool(ontology_b):
            raise _err(ERR_INVALID_ARGUMENT, "指定候选对须同时给出 ontology_a 与 ontology_b")
        published = set(owner._published_ontologies.get(project_id, []))
        if ontology_a:
            oa_id = _resolve_ontology_id(owner, project_id, ontology_a)
            ob_id = _resolve_ontology_id(owner, project_id, ontology_b)
            if oa_id == ob_id:
                raise _err(ERR_INVALID_ARGUMENT, "不能检测本体与自身的对齐")
            _require_published(owner, project_id, oa_id)
            _require_published(owner, project_id, ob_id)
            a, b = ontologies.get(oa_id) or {}, ontologies.get(ob_id) or {}
            sig_a = _al._instance_signal_data(project_id, oa_id)
            sig_b = _al._instance_signal_data(project_id, ob_id)
            best = []
            for x in (a.get("objects") or []):
                for y in (b.get("objects") or []):
                    s = _al.object_pair_signals(a, x, b, y, sig_a, sig_b)
                    best.append({"object_a": x.get("id"), "object_b": y.get("id"),
                                 "object_a_name": x.get("name"), "object_b_name": y.get("name"),
                                 **s})
            best.sort(key=lambda t: t["confidence"], reverse=True)
            return json.dumps({"ontology_a": oa_id, "ontology_b": ob_id,
                               "ontology_a_name": a.get("name"), "ontology_b_name": b.get("name"),
                               "object_pairs": best[:10]}, ensure_ascii=False)
        subset = [o for o in ontologies.all() if o.get("id") and o["id"] in published]
        project_rec = get_project_store().get(project_id) or {"id": project_id}
        return json.dumps(_al.detect_candidates(None, project_rec, subset), ensure_ascii=False)

    @m.tool()
    def alignment_declarations(decl_id: str = "", status: str = "", limit: int = 50) -> str:
        """V2-02 跨本体对齐声明查询（M4-A②，只读）：等价声明＋属性冲突（值域/必填/主键，
        权威源决策状态）＋会签进度（required signers/已签/状态）。MCP 通道访问边界=发布态：
        仅返回双方本体均已发布的声明，decl_id 不存在或不满足时一律 NOT_FOUND（不泄露存在性）。
        会签（approve/reject）、冲突决策、撤回等写操作走 REST /api/alignment/declarations/... 通道。

        decl_id 指定则查详情；否则列表，status 可过滤 pending/approved/rejected/withdrawn，
        limit 默认 50/上限 200。
        """
        import alignment as _al
        published = set(owner._published_ontologies.get(project_id, []))
        store = _al._store(project_id)
        if decl_id:
            d = store.get(decl_id)
            if (not d or d.get("ontology_a") not in published
                    or d.get("ontology_b") not in published):
                raise _err(ERR_NOT_FOUND, "声明不存在")
            return json.dumps(d, ensure_ascii=False)
        lim = max(1, min(int(limit or 50), 200))
        items = []
        for d in store.all():
            if status and d.get("status") != status:
                continue
            if d.get("ontology_a") in published and d.get("ontology_b") in published:
                items.append(d)
        items.sort(key=lambda d: d.get("submitted_at") or "", reverse=True)
        return json.dumps({"items": items[:lim], "total": len(items)}, ensure_ascii=False)

    @m.tool()
    def fusion_requests(fusion_id: str = "", status: str = "", limit: int = 50) -> str:
        """V2-02 跨本体融合申请查询（M4-A③，只读）：融合申请（源本体、等价映射、
        会签进度、目标融合本体 id）。MCP 通道访问边界=发布态：仅返回源本体全部已发布
        的申请，fusion_id 不存在或不满足时一律 NOT_FOUND（不泄露存在性）。
        发起/会签（approve/reject）/撤回/执行融合等写操作走 REST /api/fusion/requests 通道。

        fusion_id 指定则查详情；否则列表，status 可过滤 pending/approved/rejected/withdrawn，
        limit 默认 50/上限 200。
        """
        import fusion as _fu
        published = set(owner._published_ontologies.get(project_id, []))
        store = _fu._store(project_id)
        if fusion_id:
            r = store.get(fusion_id)
            if not r or not set(r.get("source_ontologies") or []) <= published:
                raise _err(ERR_NOT_FOUND, "融合申请不存在")
            return json.dumps(r, ensure_ascii=False)
        lim = max(1, min(int(limit or 50), 200))
        items = [r for r in store.all()
                 if (not status or r.get("status") == status)
                 and set(r.get("source_ontologies") or []) <= published]
        items.sort(key=lambda r: r.get("submitted_at") or "", reverse=True)
        return json.dumps({"items": items[:lim], "total": len(items)}, ensure_ascii=False)

    @m.tool()
    def fusion_query(fusion_id: str = "", fusion_ontology_id: str = "", object_type: str = "",
                     stable_key_value: str = "", version: str = "", limit: int = 100) -> str:
        """V2-02 跨本体虚拟融合查询（M4-A③，只读，治理身份）：按融合本体的等价映射
        跨源本体 join 实例（键对齐），同键值合并为一条记录（双来源标记）、异键多条；
        内容按渠道获取（源连接=联邦读源端、上传=本地快照）；同键属性值冲突时——
        配置了权威源则取权威源值（其他值保留在 values 中可查），未配置则双值并存
        （conflict 标记），绝不静默覆盖。纯只读：不写实例、不写快照、不改源本体。

        fusion_id 或 fusion_ontology_id 二选一；object_type 可按融合对象 id/名过滤；
        stable_key_value 按键值精确过滤；version 固定引用融合本体任一历史版本
        （缺省当前版本）；limit 默认 100/上限 200（total 为过滤后总数）。
        """
        import fusion as _fu
        try:
            out = _fu.fusion_query(project_id, None,
                                   fusion_id=fusion_id or None,
                                   fusion_ontology_id=fusion_ontology_id or None,
                                   object_type=object_type or None,
                                   stable_key_value=stable_key_value or None,
                                   version=version or None,
                                   limit=limit)
            return json.dumps(out, ensure_ascii=False)
        except _fu.FusionError as e:
            raise _err(e.code, e.message)


def _run_inference(ontology: dict[str, Any]) -> list[dict[str, Any]]:
    from reasoning import inference_trace as _inf
    return _inf(ontology)


def _load_instances(project_id: str, ontology_id: str) -> list[dict[str, Any]]:
    """读取该项目下指定本体的全部实例（数据源与审批入库一致：core.instance_store，按对象分文件）。"""
    from core.instance_store import get_instance_store
    try:
        records = get_instance_store(project_id).all()
    except Exception as e:  # noqa: BLE001
        logger.warning("读取实例存储失败: project=%s err=%s", project_id, e)
        return []
    return [r for r in records if (r or {}).get("ontology_id") == ontology_id]


_mcp_server: "McpServer | None" = None


def get_mcp_server() -> McpServer:
    """进程内唯一 McpServer 实例（发布态单例共享；内存端点可随时回收重建，P0-3 持久化兜底）。"""
    global _mcp_server
    if _mcp_server is None:
        _mcp_server = McpServer()
    return _mcp_server


# --------------------------------------------------------------------------- #
# V3.0 FP-X01：编排反向暴露（评估通过实施，TASK_CHECKPOINT §111 审批记录）
# 已发布编排自动生成同名 MCP 工具 orchestration__<编排名>（VD11）；调用内部执行
# 完整编排链（start_run）并返回终态；人工确认节点（confirm）→ 返回「待确认」态
# + 确认回调端点（POST /api/v3/orchestration/runs/{run_id}/confirm → resume_run），
# 不无人值守跳步（Action 受控回写红线继承，VD12）。溯源：工具调用 ↔ workflow_run
# 一一对应（审计 actor=mcp-orchestration，run.trigger_source=mcp）。
# 动态性限制（回写 impl-D）：工具集在 MCP 端点创建时静态注册——新发布/取消发布
# 编排后需等待端点空闲回收（默认 30min）或重新发布本体触发端点重建。
# --------------------------------------------------------------------------- #
def _orchestration_tool_name(wf: dict) -> str:
    import re as _re
    base = _re.sub(r"[^0-9A-Za-z\u4e00-\u9fff]+", "_", str(wf.get("name") or wf.get("id") or ""))[:40]
    return f"orchestration__{base or (wf.get('id') or '')[:8]}"


def _register_orchestration_tools(owner: "McpServer", project_id: str, m) -> None:
    """为已发布编排注册同名 MCP 工具（X01）。"""
    try:
        wfs = [w for w in JsonStore("workflows", project_id=project_id).all()
               if w.get("status") == "published"]
    except Exception:  # noqa: BLE001
        return
    seen: set[str] = set()
    for wf in wfs:
        tool_name = _orchestration_tool_name(wf)
        if tool_name in seen:  # 同名去重（后加 id 后缀）
            tool_name = f"{tool_name}_{str(wf.get('id'))[:6]}"
            if tool_name in seen:
                continue
        seen.add(tool_name)
        _make_orchestration_tool(owner, project_id, m, wf, tool_name)


def _make_orchestration_tool(owner: "McpServer", project_id: str, m, wf: dict,
                             tool_name: str) -> None:
    """单个编排 → MCP 工具工厂（契约：reads/writes 继承编排内 action 节点）。"""
    from orchestration import orchestrator as _orch
    has_action = any(n.get("kind") == "action" for n in (wf.get("nodes") or []))
    desc = (f"执行已发布编排「{wf.get('name')}」"
            + ("（含外部回写动作）" if has_action else "（只读分析链）")
            + f"。入参为编排运行 payload（对象；可空）。"
            + "若返回 awaiting_confirmation，请引导用户经确认回调端点确认后续步骤。")

    @m.tool(name=tool_name)
    def orchestration_tool(payload: dict | str = "") -> str:
        _actor = {"username": "mcp-orchestration", "role": "service",
                  "grants": [], "id": "mcp-orchestration"}
        try:
            req_payload = payload if isinstance(payload, dict) else (
                json.loads(payload) if isinstance(payload, str) and payload.strip() else {})
        except Exception:  # noqa: BLE001
            raise _err("VALIDATION_ERROR", "payload 须为 JSON 对象")
        try:
            run = _orch.start_run(project_id, wf, req_payload or {},
                                  actor=_actor, trigger_source="mcp")
        except Exception as e:  # noqa: BLE001——编排校验错误透传给 Agent
            msg = getattr(e, "message", None) or str(e)
            code = getattr(e, "code", None) or "ORCHESTRATION_FAILED"
            raise _err(str(code), str(msg))
        summary = {
            "run_id": run.get("run_id"),
            "workflow_id": wf.get("id"),
            "workflow_name": wf.get("name"),
            "status": run.get("status"),
            "channel": "mcp-orchestration",
        }
        if run.get("status") == "awaiting_confirmation":
            summary["confirm_hint"] = (
                f"编排已暂停在人工确认节点。请登录平台确认，或由授权方调用 "
                f"POST /api/v3/orchestration/runs/{run.get('run_id')}/confirm "
                f"（project_id={project_id}）继续执行。")
            summary["awaiting_node"] = run.get("awaiting_node") or run.get("current_node")
        else:
            summary["outputs"] = run.get("outputs") or run.get("result") or {}
            summary["finished_at"] = run.get("finished_at")
        return json.dumps(summary, ensure_ascii=False, default=str)


# --------------------------------------------------------------------------- #
# V3.0 FP-G02：反解 MCP 工具（表达式层 argmax/within_tol 的组合枚举/背包封装，
# 不暴露循环原语；确定性输出：同输入同结果，浮点容差 1e-9，VD04/VD05）
# --------------------------------------------------------------------------- #
_KNAPSACK_MAX_ITEMS = 15  # 组合枚举上限（2^15=32768 组合，防指数爆炸）


def _g02_load_instances(owner: "McpServer", project_id: str, ontology_id: str) -> list[dict]:
    """读取本体全部实例（含 instance 字段展开为平铺 dict 供过滤）。"""
    from core.instance_store import get_instance_store
    store = get_instance_store(project_id)
    rows = store.find(ontology_id=ontology_id, limit=None) if hasattr(store, "find") \
        else [r for r in JsonStore("instances", project_id=project_id).all()
              if r.get("ontology_id") == ontology_id]
    out = []
    for r in rows:
        inst = dict(r.get("instance") or {})
        inst["__id"] = r.get("id")
        out.append(inst)
    return out


def _g02_reverse_lookup(items: list[dict], match: dict, tol: float, score_attr: str,
                        top_k: int) -> list[dict]:
    """枚举 + within_tol 过滤 + argmax 排序（确定性：排序键 (score desc, __id asc)）。"""
    tol = max(float(tol or 0), 1e-9)
    cands = []
    for it in items:
        ok = True
        for attr, expected in (match or {}).items():
            v = it.get(attr)
            if isinstance(expected, (int, float)) and not isinstance(expected, bool) \
                    and isinstance(v, (int, float)) and not isinstance(v, bool):
                if not (float(expected) - tol <= float(v) <= float(expected) + tol):
                    ok = False
                    break
            elif str(v or "") != str(expected):
                ok = False
                break
        if ok:
            cands.append(it)
    cands.sort(key=lambda it: (-float(it.get(score_attr) or 0), str(it.get("__id") or "")))
    return cands[:max(1, int(top_k))]


def _g02_knapsack(items: list[dict], budget: float, value_attr: str, cost_attr: str) -> dict:
    """组合枚举背包（≤15 项；确定性：按 (value desc, __id asc) 排序后枚举，同值取先见）。"""
    if len(items) > _KNAPSACK_MAX_ITEMS:
        raise _err("VALIDATION_ERROR",
                   f"背包条目 {len(items)} 超上限 {_KNAPSACK_MAX_ITEMS}（组合枚举确定性边界）")
    items = sorted(items, key=lambda it: (-float(it.get(value_attr) or 0),
                                          str(it.get("__id") or "")))
    best, best_value = [], -1.0
    n = len(items)
    for mask in range(1 << n):
        chosen = [items[i] for i in range(n) if mask & (1 << i)]
        cost = sum(float(it.get(cost_attr) or 0) for it in chosen)
        if cost > float(budget) + 1e-9:
            continue
        value = sum(float(it.get(value_attr) or 0) for it in chosen)
        if value > best_value + 1e-9:  # 严格更优才替换（并列取先见=排序序，口径登记）
            best, best_value = chosen, value
    return {
        "selected": [{k: v for k, v in it.items() if not str(k).startswith("__")} for it in best],
        "total_value": round(best_value, 9),
        "total_cost": round(sum(float(it.get(cost_attr) or 0) for it in best), 9),
        "budget": float(budget),
    }


def _register_g02_tools(owner: "McpServer", project_id: str, m) -> None:
    """G02 MCP 工具层注册（组合枚举/背包=固定算法工具，红线不动：无循环原语暴露）。"""

    @m.tool()
    def reverse_lookup(ontology_id: str, match: dict, score_attr: str = "score",
                       top_k: int = 5, tol: float = 0.0) -> str:
        """已知报价/结果反查候选集：枚举实例 → 数值字段 within_tol 过滤 → 按 score_attr 降序。
        match 为 {属性id: 期望值}（数值走容差匹配，其余精确）；确定性输出（并列取候选序首个）。"""
        oid = _resolve_ontology_id(owner, project_id, ontology_id)
        _require_published(owner, project_id, oid)
        items = _g02_load_instances(owner, project_id, oid)
        cands = _g02_reverse_lookup(items, match or {}, tol, score_attr, top_k)
        return json.dumps({"ontology_id": oid, "candidates": cands, "count": len(cands),
                           "note": "确定性输出：并列取候选序首个（口径登记）"},
                          ensure_ascii=False, default=str)

    @m.tool()
    def knapsack_solve(ontology_id: str, budget: float, value_attr: str = "value",
                       cost_attr: str = "cost", filter_attr: str = "", filter_value: str = "") -> str:
        """组合枚举背包求最优（条目 ≤15）：在预算内取 value_attr 总和最大的实例组合。
        可选 filter_attr/filter_value 预过滤。确定性输出（同输入同结果，浮点容差 1e-9）。"""
        oid = _resolve_ontology_id(owner, project_id, ontology_id)
        _require_published(owner, project_id, oid)
        items = _g02_load_instances(owner, project_id, oid)
        if filter_attr:
            items = [it for it in items if str(it.get(filter_attr) or "") == str(filter_value)]
        result = _g02_knapsack(items, budget, value_attr, cost_attr)
        result["ontology_id"] = oid
        return json.dumps(result, ensure_ascii=False, default=str)

    _ = project_id  # 闭包捕获
