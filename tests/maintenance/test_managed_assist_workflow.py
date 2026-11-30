import asyncio
import json
from threading import Event
from types import SimpleNamespace
from uuid import uuid4

from app.agent.tool_loop import run_tool_loop
from app.auth.deps import AuthUser
from app.services import managed_assist
from app.services.run_service import live_events, push_live, run_cancelable
from tests.agent.test_tool_loop import ScriptedAPI, tool
from tests.maintenance.test_incident_workflow import make_site


def test_independent_limits_and_planning_events():
    recorded = []
    attempts = [tool("query_metric_trend", {"window": "2h"}, "trend"),
                tool("search_runbook", {"query": "Nginx"}, "kb")]
    api = ScriptedAPI({"tool_calls": attempts}, {"content": "已回收证据"})
    with live_events(recorded.append):
        result = run_tool_loop("调查", api, lambda *_: {"status": "ok"}, max_rounds=8, max_tool_calls=1,
                               tool_names=("query_metric_trend", "search_runbook"))
    assert result["tool_calls_executed"] == 1
    assert result["tool_events"][1]["result"]["status"] == "budget_exhausted"
    assert [item["allow_tools"] for item in api.requests] == [True, False]
    assert [item["max_rounds"] for item in recorded if item["type"] == "plan_round"] == [8, 8]
    assert recorded[1]["type"] == "tool_plan"
    api = ScriptedAPI({"tool_calls": attempts})
    result = run_tool_loop("调查", api, lambda *_: {"status": "ok"}, max_rounds=1, max_tool_calls=8)
    assert result["tool_calls_executed"] == 0 and result["end_reason"] == "budget_exhausted"


def test_multiround_and_verified_trace_survives_history_reload(client, monkeypatch):
    owner, site = make_site(client, "assistant-multiround")
    settings = "/api/managed/settings"
    assert client.get(settings, headers=owner).json()["max_diagnosis_rounds"] == 5
    assert client.put(settings, headers=owner, json={"max_diagnosis_rounds": 8}).is_success
    assert client.put(settings, headers=owner, json={"max_diagnosis_rounds": 9}).status_code == 422
    assert client.put(settings, headers=owner, json={"max_diagnosis_rounds": 0}).status_code == 422

    async def inspect(*_):
        return {}

    monkeypatch.setattr(managed_assist.executor, "execute_readonly", inspect)
    monkeypatch.setattr(managed_assist, "hot_state", lambda *_: {"wss_online": True})
    monkeypatch.setattr(managed_assist, "read_tool", lambda *_: {
        "status": "ok", "summary": "已采集", "data": "<untrusted_log_data>只读证据</untrusted_log_data>",
    })
    monkeypatch.setattr(managed_assist, "retrieve_for_case", lambda *_, **__: [
        {"chunk_id": "handbook", "doc_title": "网关手册", "text": "先检查上游。"},
    ])
    seen = []

    def complete(messages, _tools, allow_tools):
        assert allow_tools
        seen.append(messages.copy())
        count = sum(message["role"] == "tool" for message in messages)
        if messages[-1]["role"] == "user" and messages[-1]["content"] == "接着核对":
            return {"role": "assistant", "content": "已承接上一轮。"}
        if count == 0:
            push_live({"type": "token", "delta": "待清除的过渡草稿"})
            push_live({"type": "answer_reset"})
            return {"role": "assistant", "tool_calls": [
                tool("query_metric_trend", {"window": "2h"}, "trend"),
                tool("list_containers", {}, "container"),
            ]}
        if count == 2:
            return {"role": "assistant", "tool_calls": [
                tool("tail_log", {"source_id": "nginx_error"}, "log"),
                tool("search_runbook", {"query": "Nginx"}, "kb"),
            ]}
        for delta in ("结合网关手册 [1]。", "缺少另一个依据 [9]。"):
            push_live({"type": "token", "delta": delta})
        return {"role": "assistant", "content": "结合网关手册 [1]。缺少另一个依据 [9]。"}

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=SimpleNamespace(tool_turn=complete)))
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "多轮站点排查"}).json()["id"]
    path = f"/api/managed/sites/{site}/assist"
    first = "排查趋势 Authorization: Bearer synthetic-sensitive-value"
    response = client.post(path, headers=owner, json={"question": first, "session_id": thread, "request_id": str(uuid4())})
    assert response.is_success
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    rounds = [event["round"] for event in events if event["type"] == "plan_round"]
    assert rounds == [1, 2, 3]
    assert len([event for event in events if event["type"] == "tool_start"]) == 4
    assert next(i for i, event in enumerate(events) if event.get("stage") == "rag") < next(
        i for i, event in enumerate(events) if event.get("text") == "结合网关手册 [1]。")
    assert next(event for event in events if event.get("stage") == "post_verify")["status"] == "warning"
    assert events[-1]["summary"]["tool_count"] == 4
    stored = client.get(f"/api/assistant/conversations/{thread}", headers=owner).json()["messages"]
    assert "[1]" in stored[-1]["content"] and "[9]" not in stored[-1]["content"]
    assert "过渡草稿" not in stored[-1]["content"]
    assert len(stored[-1]["meta"]["trace"]["tools"]) == 4
    assert all(event.get("at") for event in stored[-1]["meta"]["trace"]["steps"])
    assert client.post(path, headers=owner, json={
        "question": "接着核对", "session_id": thread, "request_id": str(uuid4()),
    }).is_success
    assert "排查趋势" in seen[-1][1]["content"] and "synthetic-sensitive-value" not in seen[-1][1]["content"]
    assert seen[-1][2]["content"] == stored[-1]["content"]


def test_offline_downgrade_and_disconnect_stops_the_upstream(client, monkeypatch):
    owner, site = make_site(client, "assistant-cancel")
    account = client.get("/auth/me", headers=owner).json()
    user = AuthUser(account["user_id"], account["username"], account["tenant_id"], "user")
    monkeypatch.setattr(managed_assist, "hot_state", lambda *_: {
        "wss_online": False, "http_probe": {"state": "abnormal", "http_status": 502},
    })
    started, closed = Event(), Event()
    calls = []

    def complete(_messages, tools, allow_tools):
        calls.append(allow_tools)
        assert {entry["function"]["name"] for entry in tools} == {"query_metric_trend", "search_runbook"}

        async def wait_for_gateway():
            try:
                started.set()
                await asyncio.sleep(10)
            finally:
                closed.set()

        return run_cancelable(wait_for_gateway)

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=SimpleNamespace(tool_turn=complete)))

    async def remove_client():
        async with asyncio.timeout(3):
            response = managed_assist.stream(None, user, site, "只读检查")
            async for event in response:
                if event.get("stage") == "capabilities":
                    assert event["failures"][0]["name"] == "Node Agent"
                if event["type"] == "plan_round":
                    break
            assert await asyncio.to_thread(started.wait, 1)
            await response.aclose()
            assert await asyncio.to_thread(closed.wait, 1)

    asyncio.run(remove_client())
    assert calls == [True]
    answer, verdict = managed_assist.check_answer(
        "站点运行正常 [9]。", {}, {"hot_state": {"http_probe": {"state": "abnormal"}}}, True,
    )
    assert "[9]" not in answer and "站点运行正常" not in answer
    assert verdict["status"] == "warning"
