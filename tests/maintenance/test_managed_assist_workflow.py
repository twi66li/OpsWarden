import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar
from datetime import timedelta
from threading import Barrier, Event
from types import SimpleNamespace
from uuid import uuid4

import pytest
from openai.types.chat import ChatCompletionChunk

from app.agent.tool_loop import run_tool_loop
from app.auth.deps import AuthUser
from app.container import get_container
from app.db.base import SessionLocal
from app.db.models import AgentRun, ApprovalTicket, Incident
from app.services import managed_approval, managed_assist, managed_tools
from app.services.model_api import ChatAPI
from app.services.run_service import RunRecorder, live_events, push_live, run_cancelable
from tests.agent.test_tool_loop import ScriptedAPI, tool
from tests.conftest import login_guest
from tests.maintenance.test_incident_workflow import make_site


def test_tool_summary_reports_observed_results_without_log_content(monkeypatch):
    monkeypatch.setattr(managed_tools.executor, "read_from_thread", lambda *_: {"text": "one\ntwo\n"})
    log = managed_tools.read_tool("tenant", "site", "tail_log", {})
    assert log["summary"] == "读取到 2 行脱敏日志"
    assert "one" in log["data"] and "one" not in log["summary"]

    monkeypatch.setattr(managed_tools, "query_metric_trend", lambda *_: {"status": "no_samples", "series": {}})
    trend = managed_tools.read_tool("tenant", "site", "query_metric_trend", {})
    assert trend["summary"] == "当前时间范围内暂无趋势样本"
    assert trend["status"] == "no_samples"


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
    assert [(item["type"], item.get("status")) for item in recorded[:3]] == [
        ("plan_round", "running"), ("plan_round_end", "ok"), ("tool_plan", None),
    ]
    api = ScriptedAPI({"tool_calls": attempts})
    result = run_tool_loop("调查", api, lambda *_: {"status": "ok"}, max_rounds=1, max_tool_calls=8)
    assert result["tool_calls_executed"] == 0 and result["end_reason"] == "budget_exhausted"


@pytest.mark.parametrize("count", [11, 12])
def test_structured_root_survives_tool_limit(count):
    calls = [tool("query_service_metrics", {"service": f"demo-{i}"}, f"c{i}") for i in range(count)]
    content = json.dumps({
        "summary": "探针返回 502。请只读核对容器状态。立即重启容器。",
        "root_cause": {"kind": "container_oom", "target": "app", "evidence_ids": []},
    }, ensure_ascii=False)
    result = run_tool_loop("调查", ScriptedAPI({"tool_calls": calls}, {"content": content}),
                           lambda *_: {"status": "ok"}, max_tool_calls=12)
    answer, verification = managed_assist._final_answer(
        result, {}, {}, proposals=[], failures=[], verify_root=True, requested_window=None,
    )
    assert result["tool_calls_used"] == count
    assert verification["detail"]["root_cause"]["target"] == "app"
    assert "根因未证实" in answer and "探针返回 502" in answer and "只读核对" in answer
    assert "立即重启" not in answer and "root_cause" not in answer
    assert answer.count("工具调用已达12次上限") == int(count == 12)


def test_null_root_keeps_observations_and_read_only_follow_up():
    answer = ("### 现象与入口证据\n网关出现 502。\n### 候选假设与证伪过程\n连接池状态待核对。\n"
              "已确认错误推断。\n### 根因结论与证据链\n错误结论。\n### 分级处置建议\n请只读核对应用日志 [1]。")
    result = managed_assist._render_root(answer, None, managed_assist.verify_site_root(None, []))
    assert result.count("### 根因结论与证据链") == 1 and "根因未证实" in result
    assert "网关出现 502" in result and "请只读核对应用日志 [1]" in result
    assert "错误推断" not in result and "错误结论" not in result


def test_rejected_root_keeps_observations_but_drops_unsafe_conclusions():
    claim = {"kind": "container_oom", "target": "app", "evidence_ids": ["state"]}
    answer = ("### 现象与入口证据\n网关返回 502。已确认是 OOM。\n"
              "### 候选假设与证伪过程\n内存水位待核对。\n"
              "### 根因结论与证据链\n错误因果链。\n"
              "### 分级处置建议\n立即重启容器。只读核查重启次数和应用日志 [1]。")
    for status in ("conflict", "insufficient"):
        root = {"status": status, "reason": "需要补证", "evidence": []}
        result = managed_assist._render_root(answer, claim, root)
        assert "根因未证实" in result and "网关返回 502" in result and "内存水位待核对" in result
        assert "只读核查重启次数和应用日志 [1]" in result
        assert "错误因果链" not in result and "已确认" not in result and "立即重启" not in result


def test_chat_and_site_assist_question_limits(client, monkeypatch):
    from app.services import agent_service

    owner, site = make_site(client, "assistant-length")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "长度边界"}).json()["id"]
    monkeypatch.setattr(agent_service, "chat_once", lambda *args: {"answer": "收到"})
    received = []

    def capture(question, *args, **kwargs):
        received.append(question)
        return {"answer": "收到", "end_reason": "answered"}

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=object()))
    monkeypatch.setattr(managed_assist, "run_tool_loop", capture)
    for length in (2000, 2001, 8000, 8001):
        text = "问" * (length - 1) + "末"
        chat = client.post("/api/agent/chat", headers=owner, json={
            "session_id": thread, "message": text, "workflow": "chat",
        })
        assert chat.status_code == (200 if length <= 8000 else 422)
        assist = client.post(f"/api/managed/sites/{site}/assist", headers=owner, json={
            "question": text, "mode": "interpret",
        })
        if length == 2000:
            assert assist.status_code == 200 and received == [text]
        else:
            assert assist.status_code == 422 and "2000" in assist.json()["detail"]
    assert len(received) == 1


def test_live_diagnosis_keeps_complete_answer_and_citation_after_tool_call(client, monkeypatch):
    owner, site = make_site(client, "assistant-answer-budget")

    async def preflight(*_):
        return {}

    monkeypatch.setattr(managed_assist.executor, "execute_readonly", preflight)
    monkeypatch.setattr(managed_assist, "hot_state", lambda *_: {"wss_online": True})
    monkeypatch.setattr(managed_assist, "retrieve_for_case", lambda *_, **__: [{
        "chunk_id": "keepalive", "doc_title": "Nginx 上游连接手册", "source_kind": "official",
        "text": "核对复用连接的空闲期限。",
    }])
    api = ChatAPI("synthetic-key", "https://api.deepseek.com", "deepseek-flash", skip_budget=True)

    def completion(on_chunk, *, messages, max_tokens, **_):
        if messages[-1]["role"] != "tool":
            delta = {"tool_calls": [{**tool("search_runbook", {"query": "Nginx Keepalive"}, "kb"), "index": 0}]}
            finish = "tool_calls"
        elif max_tokens < 2000:
            delta, finish = {"content": "已取得上游连接证据，"}, "length"
        else:
            delta, finish = {"content": "依据手册 [1] 核对连接空闲期限。复测结论已完整返回。"}, "stop"
        on_chunk(ChatCompletionChunk.model_validate({
            "id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": "deepseek-flash",
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
        }))

    monkeypatch.setattr(api, "_completion", completion)
    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=api))
    response = client.post(f"/api/managed/sites/{site}/assist", headers=owner, json={
        "question": "排查当前站点的 502 并核对上游连接", "mode": "diagnose", "allow_actions": False,
    })
    assert response.is_success
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert events[-1]["summary"]["status"] == "completed", api.calls[-1]
    assert api.calls[-1]["finish_reason"] == "stop"
    assert any(event["type"] == "token" and "依据手册 [1]" in event["text"]
               and event["text"].endswith("复测结论已完整返回。") for event in events)


def test_guest_scoped_official_source_and_window(client, monkeypatch):
    def answer(messages, tools, **kwargs):
        return {"role": "assistant", "content": "核对时间窗口内的上游记录 [1]。"}

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=SimpleNamespace(tool_turn=answer)))
    client.cookies.clear()
    headers = login_guest(client)
    path = "/api/managed/sites/visitor-example-site/assist"
    for question, expected in [("请解释资料「Nginx：反向代理 502 / 504 排查」中的检查方法", None),
                               ("分析最近7天的 CPU 和 HTTP 探针趋势", "7d"), ("分析最近1小时的主机趋势", "1h")]:
        reply = client.post(path, headers=headers, json={"question": question, "request_id": str(uuid4())})
        events = [json.loads(line[5:]) for line in reply.text.splitlines() if line.startswith("data:")]
        assert events[-1]["summary"]["status"] == "completed"
        if expected:
            trend = next(e for e in events if e["type"] == "tool")
            assert trend["args"]["window"] == expected and trend["status"] == "ok"
        else:
            hits = next(e["hits"] for e in events if e["type"] == "retrieval")
            assert {hit["doc_id"] for hit in hits} == {"official-nginx-upstream"}


def test_official_retry_retains_guide_and_skips_empty_evidence(client, monkeypatch):
    client.cookies.clear()
    headers = login_guest(client)
    prompts = []

    def timeout(*args, **kwargs):
        prompts.append(kwargs["system_prompt"])
        if len(prompts) > 1:
            return {"answer": "检查上游连接 [1]。", "end_reason": "answered"}
        return {"answer": "Timeout", "end_reason": "model_error"}

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=object()))
    monkeypatch.setattr(managed_assist, "run_tool_loop", timeout)
    def ask(**data):
        response = client.post("/api/managed/assist", headers=headers, json={"request_id": str(uuid4()), **data})
        events = [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith("data:")]
        return events

    first = ask(question="请解释资料「Nginx：反向代理 502 / 504 排查」中的检查方法")
    retry = first[-1]["summary"]["retry_evidence"]
    original = next(e["hits"] for e in first if e["type"] == "retrieval")
    monkeypatch.setattr(managed_assist, "retrieve_for_case", lambda *a, **kw: [])
    again = ask(question="只解释已有证据", mode="interpret", evidence=retry)
    restored = next(e["hits"] for e in again if e["type"] == "retrieval")
    assert [h["parent_id"] for h in restored] == [h["parent_id"] for h in original]
    assert restored[0]["doc_id"] == "official-nginx-upstream"
    assert "[1]" in next(e["text"] for e in again if e["type"] == "token")
    fake = json.loads(retry)
    fake["official_guide"][0]["text"] = "冒充官方指南的内容"
    altered = ask(question="只解释已有证据", mode="interpret", evidence=json.dumps(fake, ensure_ascii=False))
    assert not any(e["type"] == "retrieval" or "[1]" in e.get("text", "") for e in altered)
    prompts.clear()
    assert "retry_evidence" not in ask(question="请按官方指南解释网关超时")[-1]["summary"]


def test_snapshot_log_selection_uses_only_selected_lines(client, monkeypatch):
    client.cookies.clear()
    headers = login_guest(client)
    path = "/api/managed/sites/visitor-demo-site-billing/assist"
    payload = {"question": "请诊断日志异常", "incident_id": "visitor-demo-ledger-export-incident",
               "mode": "diagnose", "request_id": str(uuid4()), "log_selection": {"source": "application", "lines": [10]}}
    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=object()))
    monkeypatch.setattr(managed_assist, "run_tool_loop", lambda *a, **kw: {"answer": "已核对", "end_reason": "answered"})
    reply = client.post(path, headers=headers, json=payload)
    events = [json.loads(line[5:]) for line in reply.text.splitlines() if line.startswith("data:")]
    log, = next(e["data"]["logs"] for e in events if e["type"] == "evidence")
    line, = log["lines"]
    assert line["line"] == 10 and "oldest_wait_s=189" in line["text"]
    payload["log_selection"]["lines"] = [0]
    assert client.post(path, headers=headers, json=payload).status_code == 422


def test_guest_failure_without_evidence_refunds_once(client, monkeypatch):
    client.cookies.clear()
    headers = login_guest(client)
    path = "/api/managed/assist"
    data = {"question": "请说明连接池的原理", "request_id": str(uuid4()), "mode": "auto"}

    async def failed(*args, **kwargs):
        yield {"type": "done", "summary": {"status": "failed"}}

    monkeypatch.setattr(managed_assist, "stream", failed)
    assert client.post(path, headers=headers, json=data).is_success
    assert client.post(path, headers=headers, json=data).status_code == 409
    assert client.get("/api/assistant/usage", headers=headers).json()["chats"]["used"] == 0


def test_member_docker_replay_is_read_only(client, monkeypatch):
    owner, _ = make_site(client, "replay-member")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "实测回放"}).json()["id"]
    prompts = []

    def answer(messages, tools, **kwargs):
        prompts.append((messages, tools))
        return {"role": "assistant", "content": "只读回放，8 次请求返回 503。"}

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=SimpleNamespace(tool_turn=answer)))
    path = "/api/managed/sites/visitor-demo-docker-replay/assist"
    for preapproval in (False, True):
        reply = client.post(path, headers=owner, json={
            "question": "请分析 /orders 接口 503 故障" if preapproval else "请复盘 /orders 双次复测 200/200。",
            "session_id": thread, "request_id": str(uuid4()), "mode": "diagnose", "allow_actions": True,
            "preapproval": preapproval,
        })
        assert reply.is_success and "只读回放" in reply.text
    assert "retested" in str(prompts[0]) and "propose_remediation" not in str(prompts[0][1])
    assert "200/200" not in str(prompts[1]) and "retested" not in str(prompts[1]) and not prompts[1][1]
    stored = client.get(f"/api/assistant/conversations/{thread}", headers=owner).json()["messages"]
    assert stored[-1]["meta"]["allow_actions"] is False


def test_guest_preapproval_replay_excludes_outcome(client, monkeypatch):
    prompts = []

    def answer(messages, tools, **kwargs):
        prompts.append((messages[0]["content"], tools))
        return {"role": "assistant", "content": "8 次请求返回 503，等待核对目标。"}

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=SimpleNamespace(tool_turn=answer)))
    client.cookies.clear()
    headers = login_guest(client)
    reply = client.post("/api/managed/sites/visitor-demo-docker-replay/assist", headers=headers, json={
        "question": "请分析最近 2小时 CPU 和 HTTP 探针趋势以及 /orders 连续 8 次 HTTP 503 的风险。",
        "preapproval": True, "history": [{"role": "assistant", "content": "已双次复测 200/200"}],
        "mode": "diagnose", "request_id": str(uuid4()),
    })
    assert reply.is_success
    prompt, tools = prompts[0]
    assert not tools and "/orders" in prompt and "503" in prompt
    assert "retested" not in prompt and "containers_healthy" not in prompt and "200/200" not in prompt


def test_guest_recorded_trend_remains_visible_if_model_fails(client, monkeypatch):
    def unavailable(*args, **kwargs):
        raise TimeoutError("fixture")

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=SimpleNamespace(tool_turn=unavailable)))
    client.cookies.clear()
    headers = login_guest(client)
    from app.services import assistant_quota

    monkeypatch.setattr(assistant_quota, "VISITOR_ANSWER_LIMIT", 1)
    request_id = str(uuid4())
    response = client.post("/api/managed/sites/visitor-demo-docker-replay/assist", headers=headers, json={
        "question": "查询最近两小时的主机与探针趋势，评估是否存在内存泄漏或突刺风险。",
        "mode": "diagnose", "request_id": request_id,
    })
    assert response.is_success
    events = [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith("data:")]
    tool_event, = [event for event in events if event["type"] == "tool"]
    assert tool_event["name"] == "query_metric_trend" and tool_event["args"] == {"window": "2h"}
    assert tool_event["executed"] and tool_event["status"] == "ok"
    answer = next(event["text"] for event in reversed(events) if event["type"] == "token")
    assert "120 条" in answer and "24 条" in answer and "Docker 历史实测回放" in answer
    assert events[-1]["summary"]["status"] == "failed"
    evidence = events[-1]["summary"]["retry_evidence"]
    assert client.get("/api/assistant/usage", headers=headers).json()["chats"]["used"] == 0
    assert client.post("/api/managed/sites/visitor-demo-docker-replay/assist", headers=headers, json={
        "question": "查询最近两小时的主机与探针趋势", "request_id": request_id,
    }).status_code == 409
    assert json.loads(evidence)["trend"]["series"]["mem_pct"]["samples"] == 120

    def interpret(messages, tools, **kwargs):
        assert not tools and not kwargs["allow_tools"]
        assert "120" in messages[0]["content"]
        return {"role": "assistant", "content": "已根据此前采样重新解读。"}

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=SimpleNamespace(tool_turn=interpret)))
    reply = client.post("/api/managed/sites/visitor-demo-docker-replay/assist", headers=headers, json={
        "question":"基于已有证据重新解读", "request_id":str(uuid4()), "mode":"interpret",
        "evidence":evidence, "allow_actions":True,
    })
    turns = [json.loads(line[5:]) for line in reply.text.splitlines() if line.startswith("data:")]
    assert turns[-1]["summary"]["status"] == "completed" and turns[-1]["summary"]["tool_count"] == 0
    assert not any(event["type"] in ("approval_ticket", "tool", "evidence") for event in turns)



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

    def complete(messages, _tools, allow_tools, output_cap=None):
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
    assert [event["round"] for event in events if event["type"] == "plan_round_end" and event["status"] == "ok"] == rounds
    assert len([event for event in events if event["type"] == "tool_start"]) == 4
    assert next(i for i, event in enumerate(events) if event.get("stage") == "rag") < next(
        i for i, event in enumerate(events) if event["type"] == "token" and "结合网关手册 [1]。" in event["text"])
    assert all("过渡草稿" not in event["text"] for event in events if event["type"] == "token")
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
    second_site = client.post("/api/support/sites", headers=owner, json={"name": "another-site"}).json()["id"]
    switched = client.post(f"/api/managed/sites/{second_site}/assist", headers=owner, json={
        "question": "接着核对", "session_id": thread, "request_id": str(uuid4()),
    })
    assert switched.is_success
    assert [message["content"] for message in seen[-1][1:]] == ["接着核对"]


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


def test_chat_propose_remediation_emits_approval_ticket_and_persists(client, monkeypatch):
    owner, site = make_site(client, "assistant-chat-approval")
    seen_tools = []

    async def inspect(_tenant, _site, name, _args):
        if name == "get_action_state":
            return {"state_hash": "sha256:abcdef1234567890"}
        return {}

    monkeypatch.setattr(managed_assist.executor, "execute_readonly", inspect)
    monkeypatch.setattr(managed_approval.executor, "execute_readonly", inspect)
    monkeypatch.setattr(managed_assist, "hot_state", lambda *_: {"wss_online": True})
    monkeypatch.setattr(managed_assist, "read_tool", lambda *_: {
        "status": "ok", "summary": "共 1 个容器（正常 0 / 异常 1）",
        "data": "<untrusted_log_data>target-app exited</untrusted_log_data>",
    })

    def complete(messages, tools, allow_tools, output_cap=None):
        seen_tools.append({entry["function"]["name"] for entry in tools})
        if not allow_tools:
            return {"role": "assistant", "content": "已完成。"}
        count = sum(m["role"] == "tool" for m in messages)
        if count == 0 and "propose_remediation" in seen_tools[-1]:
            return {"role": "assistant", "tool_calls": [
                tool("propose_remediation", {
                    "action": "restart_container", "target": "target-app", "reason": "容器异常退出，申请重启恢复",
                }, "prop1"),
            ]}
        return {"role": "assistant", "content": "已提交重启 target-app 的受控审批工单，请核对 Hash 后确认执行。"}

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=SimpleNamespace(tool_turn=complete)))
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "对话提交工单"}).json()["id"]
    path = f"/api/managed/sites/{site}/assist"

    # 只分析模式（allow_actions=False）不应暴露 propose_remediation
    readonly_resp = client.post(path, headers=owner, json={
        "question": "帮我重启 target-app 容器", "session_id": thread, "request_id": str(uuid4()),
        "mode": "auto", "allow_actions": False,
    })
    assert readonly_resp.is_success
    assert "propose_remediation" not in seen_tools[-1]

    # 开启受控工单提案（allow_actions=True）应自动生成挂起审批卡并落库
    resp = client.post(path, headers=owner, json={
        "question": "帮我重启 target-app 容器", "session_id": thread, "request_id": str(uuid4()),
        "mode": "auto", "allow_actions": True,
    })
    assert resp.is_success
    assert "propose_remediation" in seen_tools[-1]
    events = [json.loads(line[6:]) for line in resp.text.splitlines() if line.startswith("data: ")]
    ticket_events = [e for e in events if e["type"] == "approval_ticket"]
    assert len(ticket_events) == 1
    ticket = ticket_events[0]["ticket"]
    assert ticket["action"] == "restart_container"
    assert ticket["params"] == {"target": "target-app"}
    assert ticket["status"] == "pending"
    assert ticket["expected_state_hash"] == "sha256:abcdef1234567890"

    stored = client.get(f"/api/assistant/conversations/{thread}", headers=owner).json()["messages"]
    assert stored[-1]["meta"]["approval_tickets"][0]["id"] == ticket["id"]

    # 没有会话和请求编号时仍可诊断，但不能让模型建单。
    body = {"question": "帮我重启 target-app 容器", "allow_actions": True}
    assert client.post(path, headers=owner, json=body).is_success
    assert "propose_remediation" not in seen_tools[-1]
    body["request_id"] = str(uuid4())
    first = client.post(path, headers=owner, json=body)
    calls = len(seen_tools)
    replay = client.post(path, headers=owner, json=body)
    assert len(seen_tools) == calls
    with SessionLocal() as db:
        rows = db.query(ApprovalTicket).join(Incident).filter(Incident.site_id == site, ApprovalTicket.id != ticket["id"])
        created = rows.one()
        assert created.id in first.text and created.id in replay.text
        assert db.get(Incident, created.incident_id).data["session_id"] is None
    assert client.post(path, headers=owner, json={**body, "question": "改为回滚"}).status_code == 409


def test_chat_approval_allows_healthy_precheck_and_guards_drift_and_readonly(client, monkeypatch):
    selected = ContextVar("selected_approval", default=())
    monkeypatch.setattr(managed_approval, "_pending", selected.get)
    owner, site = make_site(client, "chat-approval-exec")
    guest = login_guest(client)
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "手动提单"}).json()["id"]
    endpoint = f"/api/managed/sites/{site}/chat-approval"

    # 访客硬拒绝 403
    assert client.post(endpoint, headers=guest, json={"action": "restart_container", "target": "target-app"}).status_code == 403

    # 全局只读急停硬拒绝 423
    assert client.put("/api/managed/settings", headers=owner, json={"global_readonly": True}).is_success
    assert client.post(endpoint, headers=owner, json={"action": "restart_container", "target": "target-app"}).status_code == 423
    assert client.put("/api/managed/settings", headers=owner, json={"global_readonly": False}).is_success

    state_box = {"hash": "sha256:stable-hash-001"}
    remediations = []

    async def fake_readonly(_tenant, _site, name, _args):
        if name == "get_action_state":
            return {"state_hash": state_box["hash"]}
        if name == "list_containers":
            return {"containers": [{"name": "target-app", "status": "running"}]}
        return {}

    async def fake_remediation(_tenant, _site, action, params, _token):
        remediations.append((action, params))
        return {"snapshot_id": "snap-1", "state_hash": "sha256:after-hash", "reversible": True}

    async def healthy_probe(_url):
        return {"state": "normal", "status": 200, "timeout": False}

    monkeypatch.setattr(managed_approval.executor, "execute_readonly", fake_readonly)
    monkeypatch.setattr(managed_approval.executor, "execute_remediation", fake_remediation)
    monkeypatch.setattr(managed_approval, "_probe", healthy_probe)
    monkeypatch.setattr(managed_approval, "_secret", lambda *_: "unit-test-hmac-secret")
    monkeypatch.setattr(managed_approval.get_settings(), "managed_retest_wait_seconds", 0)

    # 1. 手动提交对话工单（即使网站当前 HTTP 200 健康，只要 Hash 未漂移也应允许执行并复测通过）
    created = client.post(endpoint, headers=owner, json={
        "action": "restart_container", "target": "target-app", "reason": "例行重启 ops@example.org", "session_id": thread,
    })
    assert created.is_success
    ticket = created.json()
    assert ticket["status"] == "pending"
    assert "ops@example.org" not in created.text
    with SessionLocal() as db:
        assert "ops@example.org" not in str(db.get(Incident, ticket["incident_id"]).data)
    stored = client.get(f"/api/assistant/conversations/{thread}", headers=owner).json()["messages"]
    assert "ops@example.org" not in str(stored)
    assert stored[-1]["meta"]["approval_tickets"][0]["id"] == ticket["id"]

    decided = client.post(f"/api/managed/approvals/{ticket['id']}/decision", headers=owner, json={"approved": True})
    assert decided.is_success and decided.json()["status"] == "queued"

    selected.set((ticket["id"],))
    asyncio.run(managed_approval.process_pending(get_container()))
    assert remediations == [("restart_container", {"target": "target-app"})]
    inc = client.get(f"/api/managed/incidents/{ticket['incident_id']}", headers=owner).json()
    assert inc["status"] == "resolved"
    assert inc["ticket"]["status"] == "succeeded"

    # 2. 若执行前现场 Hash 发生漂移，必须触发 stale 安全拦截且绝不下发变更
    created2 = client.post(endpoint, headers=owner, json={
        "action": "restart_container", "target": "target-app", "reason": "漂移验证",
    })
    assert created2.is_success
    ticket2 = created2.json()
    assert client.post(f"/api/managed/approvals/{ticket2['id']}/decision", headers=owner, json={"approved": True}).is_success
    state_box["hash"] = "sha256:drifted-hash-999"

    selected.set((ticket2["id"],))
    asyncio.run(managed_approval.process_pending(get_container()))
    assert len(remediations) == 1
    inc2 = client.get(f"/api/managed/incidents/{ticket2['incident_id']}", headers=owner).json()
    assert inc2["ticket"]["status"] == "stale"
    assert inc2["status"] == "needs_review"


def test_unbound_assist_history_keeps_pairs_and_isolates_sites(client, monkeypatch):
    from app.db.models import Message
    from app.services.chat_service import get_history

    owner, site = make_site(client, "unbound-history")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "无站点附件"}).json()["id"]

    async def stream(*args, **kwargs):
        yield {"type": "token", "text": "附件回答"}
        yield {"type": "done"}

    monkeypatch.setattr(managed_assist, "stream", stream)
    assert client.post("/api/managed/assist", headers=owner, json={
        "question": "解读附件", "evidence": "sample", "session_id": thread, "request_id": str(uuid4()),
    }).is_success
    with SessionLocal() as db:
        tenant = db.query(AgentRun).filter_by(session_id=thread).one().tenant_id
        old = AgentRun(id=uuid4().hex, tenant_id=tenant, session_id=thread, mode="site_assist", status="completed",
                       data={"managed_site_id": site})
        db.add(old)
        db.flush()
        for content, meta in [("普通回答", {}), ("旧站点回答", {"run_id": old.id}),
                              ("甲站", {"managed_site_id": site}), ("乙站", {"managed_site_id": "other"})]:
            db.add(Message(tenant_id=tenant, session_id=thread, role="assistant", content=content, meta=meta))
        db.flush()
        history = get_history(db, thread, generic_chat=True)
        assert [m["content"] for m in history] == ["解读附件", "附件回答", "普通回答"]
        assert [m["content"] for m in get_history(db, thread, managed_site_id=site)] == ["甲站"]


@pytest.mark.parametrize("late_offline", [False, True])
def test_manual_approval_serializes_retries_and_replays_offline(client, monkeypatch, late_offline):
    owner, site = make_site(client, f"manual-retry-{int(late_offline)}")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "重试"}).json()["id"]
    path = f"/api/managed/sites/{site}/chat-approval"
    body = {"session_id": thread, "action": "restart_container", "target": "app", "request_id": str(uuid4())}
    ready = Barrier(2)
    committed = Event()

    async def state(*args):
        index = await asyncio.to_thread(ready.wait, 5)
        if late_offline and index == 1:
            assert await asyncio.to_thread(committed.wait, 5)
            return {}
        return {"state_hash": "fixture"}

    def submit(_):
        response = client.post(path, headers=owner, json=body)
        committed.set()
        return response

    monkeypatch.setattr(managed_approval, "action_state", state)
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(submit, range(2)))
    assert all(r.is_success for r in responses)
    first = responses[0].json()
    assert responses[1].json() == first
    messages = client.get(f"/api/assistant/conversations/{thread}", headers=owner).json()["messages"]
    assert len(messages) == 1 and messages[0]["meta"]["approval_tickets"] == [first]
    monkeypatch.setattr(managed_approval, "action_state", lambda *_: asyncio.sleep(0, result={}))
    assert client.post(path, headers=owner, json=body).json() == first
    assert client.post(path, headers=owner, json={**body, "target": "other"}).status_code == 409
    assert client.post(path, headers=owner, json={**body, "request_id": str(uuid4())}).status_code == 409


def test_manual_approval_message_failure_rolls_back_ticket(client, monkeypatch):
    from sqlalchemy import event

    from app.db.models import Message

    owner, site = make_site(client, "manual-rollback")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "回滚"}).json()["id"]
    path = f"/api/managed/sites/{site}/chat-approval"
    body = {"session_id": thread, "action": "cleanup_temp_logs", "request_id": str(uuid4())}
    monkeypatch.setattr(managed_approval, "action_state", lambda *_: asyncio.sleep(0, result={"state_hash": "ok"}))

    def fail_message(mapper, connection, target):
        if target.session_id == thread:
            raise RuntimeError("message insert failed")

    event.listen(Message, "before_insert", fail_message)
    try:
        with pytest.raises(RuntimeError, match="message insert failed"):
            client.post(path, headers=owner, json=body)
    finally:
        event.remove(Message, "before_insert", fail_message)
    with SessionLocal() as db:
        assert not db.query(Incident).filter_by(site_id=site, kind="chat_action").count()
    assert client.post(path, headers=owner, json=body).is_success
    assert len(client.get(f"/api/assistant/conversations/{thread}", headers=owner).json()["messages"]) == 1


def test_delete_assistant_stops_stream_and_blocks_late_proposals(client, monkeypatch):
    from fastapi import HTTPException

    from app.services import managed_assist_session as sessions

    owner, site = make_site(client, "assist-delete")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "删除"}).json()["id"]
    body = {"session_id": thread, "question": "检查 app", "allow_actions": True, "request_id": str(uuid4())}
    path = f"/api/managed/sites/{site}"
    started = Event()
    monkeypatch.setattr(sessions, "get_settings", lambda: SimpleNamespace(task_heartbeat_interval_seconds=0.05))
    monkeypatch.setattr(managed_approval, "action_state", lambda *_: asyncio.sleep(0, result={"state_hash": "ok"}))
    existing = client.post(path + "/chat-approval", headers=owner, json={
        "session_id": thread, "action": "cleanup_temp_logs",
    }).json()

    async def slow(container, user, site_id, question, *, assist_attempt, stop, **kwargs):
        started.set()
        assert await asyncio.to_thread(stop.wait, 5)
        assert not sessions._renew_assist(assist_attempt)
        with pytest.raises(HTTPException) as error:
            await managed_approval.request_chat_action(container, user.tenant_id, site_id, "restart_container",
                                                       "app", session_id=thread, assist_attempt=assist_attempt)
        assert error.value.status_code == 409
        yield {"type": "token", "text": "迟到的回答"}

    monkeypatch.setattr(managed_assist, "stream", slow)
    with ThreadPoolExecutor(max_workers=1) as pool:
        response = pool.submit(client.post, path + "/assist", headers=owner, json=body)
        assert started.wait(3)
        assert client.delete(f"/api/assistant/conversations/{thread}", headers=owner).is_success
        assert json.loads(response.result().text.removeprefix("data: "))["summary"]["status"] == "cancelled"
    with SessionLocal() as db:
        assert db.query(AgentRun).filter_by(session_id=thread).one().status == "cancelled"
        assert db.query(ApprovalTicket).join(Incident).filter(Incident.site_id == site).one().id == existing["id"]


@pytest.mark.parametrize("change", ["delete", "takeover"])
def test_assist_loses_ownership_before_next_heartbeat(client, monkeypatch, change):
    from app.db.models import Message, _now

    owner, site = make_site(client, f"late-{change}")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "旧流"}).json()["id"]
    path = f"/api/managed/sites/{site}/assist"
    body = {"session_id": thread, "question": "检查服务", "request_id": str(uuid4())}
    started, release = Event(), Event()

    async def stream(*args, assist_attempt, stop, **kwargs):
        if assist_attempt[1] == 1:
            started.set()
            assert await asyncio.to_thread(release.wait, 5)
            assert not stop.is_set()  # 续租尚未发现失权，必须由最终保存识别。
        yield {"type": "token", "text": f"回答{assist_attempt[1]}"}
        yield {"type": "done", "summary": {"status": "completed"}}

    monkeypatch.setattr(managed_assist, "stream", stream)
    with ThreadPoolExecutor(max_workers=1) as pool:
        old = pool.submit(client.post, path, headers=owner, json=body)
        try:
            assert started.wait(3)
            if change == "delete":
                assert client.delete(f"/api/assistant/conversations/{thread}", headers=owner).is_success
            else:
                with SessionLocal() as db:
                    db.query(AgentRun).filter_by(session_id=thread).one().updated_at = _now() - timedelta(seconds=121)
                    db.commit()
                assert '"completed"' in client.post(path, headers=owner, json=body).text
        finally:
            release.set()
        events = [json.loads(line[6:]) for line in old.result().text.splitlines() if line.startswith("data: ")]
    assert [e["summary"]["status"] for e in events if e["type"] == "done"] == ["cancelled"]
    with SessionLocal() as db:
        answers = db.query(Message).filter_by(session_id=thread, role="assistant").all()
        assert [row.content for row in answers] == ([] if change == "delete" else ["回答2"])


def test_chat_rechecks_deletion_after_admission(client, monkeypatch):
    from app.api import router_agent
    from app.services.chat_service import delete_sessions

    owner, _ = make_site(client, "chat-start-deleted")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "已删除"}).json()["id"]
    claim = router_agent.claim_chat

    def delete_after_claim(user, session_id):
        claim(user, session_id)
        with SessionLocal() as db:
            delete_sessions(db, user.tenant_id, user.user_id, [session_id])
            db.commit()

    monkeypatch.setattr(router_agent, "claim_chat", delete_after_claim)
    response = client.post("/api/agent/chat", headers=owner, json={
        "session_id": thread, "message": "检查服务", "workflow": "chat", "request_id": str(uuid4()),
    })
    assert response.status_code == 404
    with SessionLocal() as db:
        assert not db.query(AgentRun).filter_by(session_id=thread).first()


def test_assist_heartbeat_keeps_silent_stream_owned(client, monkeypatch):
    from app.db.models import _now
    from app.services import managed_assist_session as sessions

    owner, site = make_site(client, "assist-heartbeat")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "慢请求"}).json()["id"]
    body = {"question": "排查站点", "session_id": thread, "request_id": str(uuid4())}
    path = f"/api/managed/sites/{site}/assist"
    clock = SimpleNamespace(now=_now())
    renewed, release = Event(), Event()
    attempts = []
    renew = sessions._renew_assist

    def observe_renew(attempt):
        result = renew(attempt)
        if result and attempts:
            renewed.set()
        return result

    async def silent_stream(*args, assist_attempt, **kwargs):
        clock.now += timedelta(seconds=121)
        attempts.append(assist_attempt)
        assert await asyncio.to_thread(release.wait, 5)
        yield {"type": "token", "text": "首次回答"}
        yield {"type": "done"}

    monkeypatch.setattr(sessions, "_now", lambda: clock.now)
    monkeypatch.setattr(sessions, "get_settings", lambda: SimpleNamespace(task_heartbeat_interval_seconds=0.05))
    monkeypatch.setattr(sessions, "_renew_assist", observe_renew)
    monkeypatch.setattr(managed_assist, "stream", silent_stream)
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(client.post, path, headers=owner, json=body)
        try:
            assert renewed.wait(3)
            assert not renew((attempts[0][0], 0))
            assert client.post(path, headers=owner, json=body).status_code == 409
            assert client.post(path, headers=owner, json={**body, "request_id": str(uuid4())}).status_code == 409
            chat = {"session_id": thread, "message": "另一个问题", "workflow": "chat", "request_id": str(uuid4())}
            assert client.post("/api/agent/chat", headers=owner, json=chat).status_code == 409
            same_id = {**chat, "request_id": body["request_id"]}
            assert client.post("/api/agent/chat/stream", headers=owner, json=same_id).status_code == 409
        finally:
            release.set()
        assert first.result().is_success
    assert len(attempts) == 1 and not renew(attempts[0])
    stored = client.get(f"/api/assistant/conversations/{thread}", headers=owner).json()["messages"]
    assert stored[-1]["content"] == "首次回答"
    assert client.post("/api/agent/chat", headers=owner, json=same_id).status_code == 409


def test_assist_heartbeat_not_starved_by_busy_model_pool(monkeypatch):
    from app.services import managed_assist_session as sessions

    monkeypatch.setattr(sessions, "get_settings", lambda: SimpleNamespace(task_heartbeat_interval_seconds=0.01))
    monkeypatch.setattr(sessions, "_renew_assist", lambda attempt: False)

    async def exercise():
        loop = asyncio.get_running_loop()
        loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
        release, stop = Event(), Event()
        model = loop.run_in_executor(None, release.wait, 5)
        try:
            await asyncio.wait_for(sessions.assist_heartbeat(("run", 1), stop), timeout=2)
            assert stop.is_set() and not model.done()
        finally:
            release.set()
            await model

    asyncio.run(exercise())


def test_sessionless_assist_replay_explains_missing_answer_without_storing_it(client, monkeypatch):
    from app.db.models import WebsiteProfile

    owner, site = make_site(client, "assist-no-history")
    path = f"/api/managed/sites/{site}/assist"
    body = {"question": "查看服务状态", "request_id": str(uuid4()), "allow_actions": True}
    calls = []

    async def answer(*args, **kwargs):
        calls.append(kwargs["assist_attempt"])
        yield {"type": "token", "text": "仅返回本次回答"}
        yield {"type": "done", "summary": {"status": "completed"}}

    monkeypatch.setattr(managed_assist, "stream", answer)
    assert "仅返回本次回答" in client.post(path, headers=owner, json=body).text
    replay = client.post(path, headers=owner, json=body)
    events = [json.loads(line[6:]) for line in replay.text.splitlines() if line.startswith("data: ")]
    assert len(calls) == 1 and "无法回放" in events[0]["text"]
    assert events[-1] == {"type": "done", "summary": {"status": "completed", "replayed": True, "answer_available": False}}
    with SessionLocal() as db:
        run = db.get(AgentRun, calls[0][0])
        assert run.session_id == "" and run.tenant_id == db.get(WebsiteProfile, site).tenant_id
        assert "仅返回本次回答" not in str(run.data) and body["question"] not in str(run.data)


@pytest.mark.parametrize("new_chat", [False, True])
def test_expired_assist_concurrent_recovery_returns_same_ticket(client, monkeypatch, new_chat):
    from app.api import router_managed
    from app.db.models import _now
    from app.services import managed_assist_session as sessions

    owner, site = make_site(client, f"assist-recover-{int(new_chat)}")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "恢复"}).json()["id"]
    path = f"/api/managed/sites/{site}/assist"
    body = {"session_id": thread, "question": "排查 app", "request_id": str(uuid4()), "allow_actions": True}
    tickets = []

    async def propose(container, user, site_id, question, *, assist_attempt, **kwargs):
        ticket = await managed_approval.request_chat_action(
            container, user.tenant_id, site_id, "restart_container", "app", session_id=thread, assist_attempt=assist_attempt,
        )
        tickets.append(ticket["id"])
        yield {"type": "phase", "message": "建单完成"}

    monkeypatch.setattr(managed_approval, "action_state", lambda *_: asyncio.sleep(0, result={"state_hash": "ok"}))
    monkeypatch.setattr(managed_assist, "stream", propose)
    # 模拟建单提交后进程退出，未执行最后的会话保存。
    with monkeypatch.context() as crash:
        crash.setattr(router_managed, "save_assist", lambda *_: [])
        assert client.post(path, headers=owner, json=body).is_success
    with SessionLocal() as db:
        run = db.query(AgentRun).filter_by(session_id=thread).one()
        run.updated_at = _now() - timedelta(seconds=121)
        attempt = (run.id, run.attempt)
        db.commit()
    if new_chat:
        # 另一轮普通聊天先接管会话时，不得在它运行中插入上一轮历史。
        chat = RunRecorder.start(get_container(), run.tenant_id, thread, "新问题", str(uuid4()), "chat")
        try:
            assert not sessions._renew_assist(attempt)
            assert client.post(path, headers=owner, json=body).status_code == 409
        finally:
            chat.finish({"status": "completed"})
    ready = Barrier(2)

    def retry(_):
        ready.wait(5)
        response = client.post(path, headers=owner, json=body)
        return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(retry, range(2))
    assert first == second and [event["type"] for event in first] == ["approval_ticket", "done"]
    assert tickets == [first[0]["ticket"]["id"]] and not sessions._renew_assist(attempt)
    messages = client.get(f"/api/assistant/conversations/{thread}", headers=owner).json()["messages"]
    assert len(messages) == 2 and messages[-1]["meta"]["approval_tickets"][0]["id"] == tickets[0]


def test_assist_interrupted_after_ticket_commit_replays_once(client, monkeypatch):
    owner, site = make_site(client, "assist-interrupted")
    thread = client.post("/api/assistant/conversations", headers=owner, json={"title": "断线"}).json()["id"]
    body = {"question": "重启 app", "session_id": thread, "request_id": str(uuid4()), "allow_actions": True}
    path = f"/api/managed/sites/{site}/assist"
    calls = []

    async def state(*args):
        return {"state_hash": "fixture"}

    async def interrupted(container, user, site_id, question, **kwargs):
        calls.append(kwargs["assist_attempt"])
        with SessionLocal() as db:
            assert db.get(AgentRun, calls[-1][0]).status == "streaming"
        # 模拟首轮无工单断线，第二轮提交成功后在卡片发出前断线。
        if len(calls) == 2:
            async def propose():
                return await managed_approval.request_chat_action(
                    container, user.tenant_id, site_id, "restart_container", "app", session_id=thread,
                    assist_attempt=calls[-1], reason="联系 ops@example.org",
                )

            first, second = await asyncio.gather(propose(), propose())
            assert first["id"] == second["id"]
        yield {"type": "phase", "message": "处理中"}

    monkeypatch.setattr(managed_approval, "action_state", state)
    monkeypatch.setattr(managed_assist, "stream", interrupted)
    assert client.post(path, headers=owner, json=body).is_success
    assert client.post(path, headers=owner, json=body).is_success
    replay = client.post(path, headers=owner, json=body)
    assert replay.text.count('"type": "approval_ticket"') == 1 and "ops@example.org" not in replay.text
    assert len(calls) == 2 and calls[0][0] == calls[1][0]
    assert client.post(path, headers=owner, json={**body, "question": "换个问题"}).status_code == 409
    stored = client.get(f"/api/assistant/conversations/{thread}", headers=owner).json()["messages"]
    assert len(stored) == 2 and len(stored[-1]["meta"]["approval_tickets"]) == 1
    with SessionLocal() as db:
        assert db.query(ApprovalTicket).join(Incident).filter(Incident.site_id == site).count() == 1
