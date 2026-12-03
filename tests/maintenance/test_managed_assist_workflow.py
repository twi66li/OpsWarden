import asyncio
import json
from threading import Event
from types import SimpleNamespace
from uuid import uuid4

from app.agent.tool_loop import run_tool_loop
from app.auth.deps import AuthUser
from app.container import get_container
from app.services import managed_approval, managed_assist, managed_tools
from app.services.run_service import live_events, push_live, run_cancelable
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


def test_guest_recorded_trend_remains_visible_if_model_fails(client, monkeypatch):
    def unavailable(*args, **kwargs):
        raise TimeoutError("fixture")

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=SimpleNamespace(tool_turn=unavailable)))
    headers = login_guest(client)
    response = client.post("/api/managed/sites/visitor-demo-docker-replay/assist", headers=headers, json={
        "question": "查询最近两小时的主机与探针趋势，评估是否存在内存泄漏或突刺风险。",
        "mode": "diagnose", "request_id": str(uuid4()),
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
    assert [event["round"] for event in events if event["type"] == "plan_round_end" and event["status"] == "ok"] == rounds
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

    def complete(messages, tools, allow_tools):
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


def test_chat_approval_allows_healthy_precheck_and_guards_drift_and_readonly(client, monkeypatch):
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

    async def no_wait(_seconds):
        return None

    monkeypatch.setattr(managed_approval.executor, "execute_readonly", fake_readonly)
    monkeypatch.setattr(managed_approval.executor, "execute_remediation", fake_remediation)
    monkeypatch.setattr(managed_approval, "_probe", healthy_probe)
    monkeypatch.setattr(managed_approval, "_secret", lambda *_: "unit-test-hmac-secret")
    monkeypatch.setattr(managed_approval.asyncio, "sleep", no_wait)

    # 1. 手动提交对话工单（即使网站当前 HTTP 200 健康，只要 Hash 未漂移也应允许执行并复测通过）
    created = client.post(endpoint, headers=owner, json={
        "action": "restart_container", "target": "target-app", "reason": "例行重启释放内存", "session_id": thread,
    })
    assert created.is_success
    ticket = created.json()
    assert ticket["status"] == "pending"
    stored = client.get(f"/api/assistant/conversations/{thread}", headers=owner).json()["messages"]
    assert stored[-1]["meta"]["approval_tickets"][0]["id"] == ticket["id"]

    decided = client.post(f"/api/managed/approvals/{ticket['id']}/decision", headers=owner, json={"approved": True})
    assert decided.is_success and decided.json()["status"] == "queued"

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

    asyncio.run(managed_approval.process_pending(get_container()))
    assert len(remediations) == 1
    inc2 = client.get(f"/api/managed/incidents/{ticket2['incident_id']}", headers=owner).json()
    assert inc2["ticket"]["status"] == "stale"
    assert inc2["status"] == "needs_review"
