"""MCP instance_upsert（按业务主键批量 upsert）+ instance_get key_value 过滤 —— L5 回归。

背景（§94 诊断）：外部 Agent「刷新某基线表」时，MCP 无实例级写回工具，只能 instance_get
全量拉取（本项目 515 条 ≈ 477KB）再在上下文里逐条改 → 触发 AI 平台「输出过长」。本测试钉死
新增的 instance_upsert 工具与 instance_get 的 key_value 过滤，使 Agent 可"按业务键定位-更新-
返回逐行摘要"，从机制上消除全量拉取。

覆盖：
- tools/list 含 instance_upsert（写类，side_effect 契约）。
- dry_run：逐行 op=update/create/skipped 试算，不落库。
- 真实 upsert：命中 stable_key → 合并更新（保留未携带字段+原 record id）；未命中 → 新增；
  缺主键值 → skipped。返回逐行摘要（不返回全量实例，防上下文溢出）。
- replace=true：整体替换，清空未携带字段。
- instance_get key_value：按业务主键值精确定位（无需全量翻页）。
- 空 items → INVALID_ARGUMENT 错误（isError）。
- 变更落实例变更审计（operation 前缀 MCP-UPSERT）。

实现：复用 test_v2_18 的 stdio 子进程直连模式（mcp SDK client），数据目录用 conftest 临时目录。
"""
from __future__ import annotations

import asyncio
import json
import os
import sys

import pytest

from fastapi.testclient import TestClient

from main import app
from core.instance_store import get_instance_store
from mcp_server import TOOLS_CONTRACT

from mcp.client.stdio import StdioServerParameters, stdio_client
from mcp import ClientSession

c = TestClient(app)

_STDIO_SCRIPT = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "mcp_stdio_server.py"
)


@pytest.fixture(scope="module")
def env():
    """模块级共享：建项目+本体+发布+存量实例+token，跑一次供所有用例复用。"""
    return _setup()


def _ok(resp) -> dict:
    assert resp.status_code in (200, 201), resp.text
    body = resp.json()
    assert body.get("success") is True, body
    return body["data"]


def _setup() -> tuple[str, str, str]:
    """建项目 + 差旅基线本体（stable_key=code）+ 发布 + 落 2 条存量实例 + 生成 token。"""
    r = c.post("/api/projects", json={"name": "MCP instance_upsert 回归"})
    assert r.status_code in (200, 201), r.text
    pid = r.json()["data"]["id"]
    r = c.post("/api/ontologies", params={"project_id": pid}, json={
        "name": "差旅基线本体",
        "objects": [
            {"id": "travel_cost_baseline", "name": "国内差旅成本",
             "business_definition": "差旅成本基线（按国家）", "stable_key": "code",
             "attributes": [
                 {"id": "code", "name": "编码", "data_type": "string", "required": True, "constraints": {}},
                 {"id": "country", "name": "国家", "data_type": "string", "required": True, "constraints": {}},
                 {"id": "flight", "name": "机票", "data_type": "float", "required": False, "constraints": {}},
                 {"id": "hotel", "name": "住宿", "data_type": "float", "required": False, "constraints": {}},
                 {"id": "meal", "name": "伙食", "data_type": "float", "required": False, "constraints": {}},
                 {"id": "misc", "name": "公杂", "data_type": "float", "required": False, "constraints": {}},
             ], "relations": []},
        ], "constraints": [],
    })
    assert r.status_code == 201, r.text
    oid = r.json()["data"]["id"]
    r = c.post("/api/mcp/server/publish", params={"project_id": pid, "ontology_id": oid})
    assert r.json()["data"]["published"] is True
    # 存量 2 条：美国（含旧值，将被更新）、日本（不变）
    st = get_instance_store(pid)
    st.insert({"id": "travel_cost_baseline_t_us", "project_id": pid, "ontology_id": oid,
               "object_type": "travel_cost_baseline",
               "instance": {"object_type": "travel_cost_baseline", "code": "美国",
                            "country": "美国", "flight": 1890, "hotel": 385, "meal": 315},
               "stable_key": "code", "stable_key_value": "美国"})
    st.insert({"id": "travel_cost_baseline_t_jp", "project_id": pid, "ontology_id": oid,
               "object_type": "travel_cost_baseline",
               "instance": {"object_type": "travel_cost_baseline", "code": "日本",
                            "country": "日本", "flight": 1360, "hotel": 680, "meal": 340},
               "stable_key": "code", "stable_key_value": "日本"})
    token = _ok(c.post("/api/mcp/server/token", params={"project_id": pid}))["token"]
    return pid, oid, token


def _stdio_params(pid: str, token: str, data_dir: str) -> StdioServerParameters:
    return StdioServerParameters(
        command=sys.executable,
        args=["-X", "utf8", _STDIO_SCRIPT, "--project", pid, "--token", token],
        env={"DATA_DIR": data_dir},
    )


async def _call(pid: str, token: str, data_dir: str, tool: str, args: dict):
    """stdio 直连单次 tools/call。返回 (is_error, parsed_or_text)。"""
    async with stdio_client(_stdio_params(pid, token, data_dir)) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            res = await session.call_tool(tool, args)
            text = "".join(x.text for x in res.content if hasattr(x, "text"))
            if getattr(res, "is_error", False):
                return True, text
            try:
                return False, json.loads(text)
            except Exception:  # noqa: BLE001
                return False, text


class TestInstanceUpsert:
    def test_00_setup_and_tool_listed(self, env) -> None:
        """instance_upsert 已注册 + 属写类契约 + tools/list 可见。"""
        pid, oid, token = env
        assert "instance_upsert" in TOOLS_CONTRACT
        assert TOOLS_CONTRACT["instance_upsert"]["side_effect"] is True
        dd = os.environ["DATA_DIR"]
        async def _lst():
            async with stdio_client(_stdio_params(pid, token, dd)) as (r, w):
                async with ClientSession(r, w) as s:
                    await s.initialize()
                    return {t.name for t in (await s.list_tools()).tools}
        names = asyncio.run(_lst())
        assert "instance_upsert" in names, names
        assert "instance_get" in names

    def test_01_dry_run_no_write(self, env) -> None:
        """dry_run：逐行 op 试算 + 不落库。"""
        pid, oid, token = env
        dd = os.environ["DATA_DIR"]
        items = [
            {"code": "美国", "flight": 10000, "hotel": 1890, "meal": 385, "misc": 315},
            {"code": "德国", "flight": 15000, "hotel": 1440, "meal": 304, "misc": 304},
            {"flight": 999},  # 缺 code → skipped
        ]
        is_err, r = asyncio.run(_call(pid, token, dd, "instance_upsert",
                                      {"ontology_id": oid,
                                       "object_type": "travel_cost_baseline",
                                       "dry_run": True, "items": items}))
        assert not is_err, r
        assert r["dry_run"] is True
        assert r["updated"] == 1 and r["created"] == 1, r
        ops = {it["key_value"]: it["op"] for it in r["items"] if it.get("key_value") is not None}
        assert ops == {"美国": "update", "德国": "create"}, ops
        # 缺主键行被跳过
        assert any(it["op"] == "skipped" and it.get("key_value") is None for it in r["items"])
        # dry_run 未落库：德国不应存在
        _, g = asyncio.run(_call(pid, token, dd, "instance_get",
                                 {"ontology_id": oid, "object_type": "travel_cost_baseline",
                                  "key_value": "德国"}))
        assert g["total"] == 0, "dry_run 不应新增实例"

    def test_02_real_upsert(self, env) -> None:
        """真实 upsert：美国合并更新（新增 misc 字段、保留原 record id）、德国新增、日本不变。"""
        pid, oid, token = env
        dd = os.environ["DATA_DIR"]
        items = [
            {"code": "美国", "flight": 10000, "hotel": 1890, "meal": 385, "misc": 315},
            {"code": "德国", "flight": 15000, "hotel": 1440, "meal": 304, "misc": 304},
            {"flight": 999},
        ]
        is_err, r = asyncio.run(_call(pid, token, dd, "instance_upsert",
                                      {"ontology_id": oid, "object_type": "travel_cost_baseline",
                                       "items": items, "reason": "回归：刷新差旅基线"}))
        assert not is_err, r
        assert r["updated"] == 1 and r["created"] == 1 and len(r["skipped"]) == 1, r

        # 美国：合并更新，misc 新增，flight 更新
        _, us = asyncio.run(_call(pid, token, dd, "instance_get",
                                  {"ontology_id": oid, "object_type": "travel_cost_baseline",
                                   "key_value": "美国", "fields": "code,flight,hotel,meal,misc"}))
        assert us["total"] == 1
        inst = us["instances"][0]["instance"]
        assert inst["flight"] == 10000 and inst["misc"] == 315, inst
        # 德国：新增
        _, de = asyncio.run(_call(pid, token, dd, "instance_get",
                                  {"ontology_id": oid, "object_type": "travel_cost_baseline",
                                   "key_value": "德国"}))
        assert de["total"] == 1 and de["instances"][0]["instance"]["flight"] == 15000
        # 日本：未动
        _, jp = asyncio.run(_call(pid, token, dd, "instance_get",
                                  {"ontology_id": oid, "object_type": "travel_cost_baseline",
                                   "key_value": "日本"}))
        assert jp["total"] == 1 and jp["instances"][0]["instance"]["flight"] == 1360
        # 对象总数 = 3（美国/日本/德国）
        _, al = asyncio.run(_call(pid, token, dd, "instance_get",
                                  {"ontology_id": oid, "object_type": "travel_cost_baseline"}))
        assert al["total"] == 3, al["total"]

    def test_03_replace_mode(self, env) -> None:
        """replace=true：整体替换，清空未携带字段。"""
        pid, oid, token = env
        dd = os.environ["DATA_DIR"]
        is_err, r = asyncio.run(_call(pid, token, dd, "instance_upsert",
                                      {"ontology_id": oid, "object_type": "travel_cost_baseline",
                                       "replace": True,
                                       "items": [{"code": "美国", "flight": 20000}]}))
        assert not is_err, r
        _, us = asyncio.run(_call(pid, token, dd, "instance_get",
                                  {"ontology_id": oid, "object_type": "travel_cost_baseline",
                                   "key_value": "美国"}))
        inst = us["instances"][0]["instance"]
        assert inst.get("flight") == 20000 and "hotel" not in inst, inst

    def test_04_change_log_recorded(self, env) -> None:
        """变更落实例变更审计（MCP-UPSERT）。"""
        from core.storage import JsonStore
        pid, _oid, _token = env
        logs = [l for l in JsonStore("instance_change_logs", project_id=pid).all()
                if str(l.get("operation", "")).startswith("MCP-UPSERT")]
        assert logs, "应有 MCP-UPSERT 变更审计记录"
        assert all(l.get("operator") == "mcp" for l in logs)

    def test_05_empty_items_error(self, env) -> None:
        """空 items → INVALID_ARGUMENT（isError）。"""
        pid, oid, token = env
        dd = os.environ["DATA_DIR"]
        is_err, msg = asyncio.run(_call(pid, token, dd, "instance_upsert",
                                        {"ontology_id": oid,
                                         "object_type": "travel_cost_baseline", "items": []}))
        assert is_err is True
        assert "INVALID_ARGUMENT" in msg, msg

    def test_06_key_value_locate(self, env) -> None:
        """instance_get key_value：按业务主键精确定位（替代全量翻页）。"""
        pid, oid, token = env
        dd = os.environ["DATA_DIR"]
        _, r = asyncio.run(_call(pid, token, dd, "instance_get",
                                 {"ontology_id": oid, "object_type": "travel_cost_baseline",
                                  "key_value": "美国"}))
        assert r["total"] == 1
        assert r["instances"][0]["instance"]["code"] == "美国"
        # 不存在的键 → 0 条（不报错）
        _, r2 = asyncio.run(_call(pid, token, dd, "instance_get",
                                  {"ontology_id": oid, "object_type": "travel_cost_baseline",
                                   "key_value": "不存在国"}))
        assert r2["total"] == 0
