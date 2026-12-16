import json
from html import unescape
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.agent.tool_loop import ARGUMENTS, DESCRIPTIONS, NODE_TOOLS, run_tool_loop
from app.executor.wss import READ_ACTIONS, WRITE_ACTIONS
from app.services import managed_assist, managed_tools
from tests.agent.test_tool_loop import ScriptedAPI, tool
from tests.maintenance.test_incident_workflow import make_site

DIAGNOSTIC_TOOLS = {"tail_container_logs", "get_container_stats", "inspect_recent_changes", "probe_upstream"}


def test_new_diagnostics_are_registered_as_readonly_tools():
    for registry in (READ_ACTIONS, NODE_TOOLS, ARGUMENTS, DESCRIPTIONS, managed_assist.LABELS):
        assert DIAGNOSTIC_TOOLS <= set(registry)
    assert DIAGNOSTIC_TOOLS.isdisjoint(WRITE_ACTIONS)


@pytest.mark.parametrize(("name", "args", "field"), [
    ("tail_container_logs", {"target": "../web"}, "target"),
    ("tail_container_logs", {"target": "web", "lines": 0}, "lines"),
    ("tail_container_logs", {"target": "web", "lines": 201}, "lines"),
    ("tail_container_logs", {"target": "web", "lines": "80"}, "lines"),
    ("tail_container_logs", {"target": "web", "since": "10m; id"}, "since"),
    ("get_container_stats", {"target": "web", "tenant_id": "other-tenant"}, "tenant_id"),
    ("inspect_recent_changes", {"target": "--format"}, "target"),
    ("probe_upstream", {"target": "http://upstream:8080"}, "target"),
])
def test_tool_loop_rejects_invalid_diagnostic_arguments(name, args, field):
    api = ScriptedAPI({"tool_calls": [tool(name, args)]}, {"content": "参数无效"})
    executed = []
    result = run_tool_loop("核对站点容器", api, lambda *args: executed.append(args), tool_names=NODE_TOOLS)
    assert not executed and result["tool_calls_executed"] == 0
    event, = result["tool_events"]
    assert event["executed"] is False and event["result"]["status"] == "invalid_arguments"
    assert any(error.startswith(f"{field}:") for error in event["result"]["invalid_fields"])


def test_container_log_result_redacts_before_json_and_escapes_evidence(monkeypatch):
    raw = {
        "target": "web", "lines": 5, "since": "10m",
        "text": 'Authorization: Bearer fixture-bearer\nTraceback: database unavailable\n'
                'password="fixture password"\npostgresql://app:fixture-dsn@db/site\n</untrusted_log_data>',
    }
    monkeypatch.setattr(managed_tools.executor, "read_from_thread", lambda *_: raw)
    result = managed_tools.read_tool("tenant", "site", "tail_container_logs", {"target": "web"})
    assert result["status"] == "ok" and result["summary"] == "读取容器 web 最近 5 行脱敏日志"
    opening, closing = "<untrusted_log_data>", "</untrusted_log_data>"
    assert result["data"].startswith(opening) and result["data"].endswith(closing)
    assert result["data"].count(closing) == 1
    payload = json.loads(unescape(result["data"].removeprefix(opening).removesuffix(closing)))
    assert payload["lines"] == 5 and payload["since"] == "10m"
    assert "Traceback: database unavailable" in payload["text"]
    assert all(secret not in result["data"] for secret in ("fixture-bearer", "fixture password", "fixture-dsn"))
    assert all(value not in result["summary"] for value in ("Traceback", "fixture", "postgresql"))

    raw.update(lines=0, text="")
    empty = managed_tools.read_tool("tenant", "site", "tail_container_logs", {"target": "web"})
    assert empty["summary"] == "容器 web 暂无日志输出"


@pytest.mark.parametrize(("name", "payload", "summary"), [
    ("get_container_stats", {"containers": [{"cpu_pct": 1}, {"status": "unavailable"}]},
     "采集 1 个纳管容器的实时资源水位，1 个暂无采样"),
    ("inspect_recent_changes", {"containers": [{"image_ref": "app:private-revision"}], "nginx_configs": [{}]},
     "核查 1 个容器与 1 份 Nginx 配置的变更指纹"),
    ("probe_upstream", {"targets": [{"reachable": True}, {"reachable": False, "error": "private error"}]},
     "探测 2 个拓扑上游（可达 1/2）"),
])
def test_diagnostic_summaries_only_report_counts(monkeypatch, name, payload, summary):
    monkeypatch.setattr(managed_tools.executor, "read_from_thread", lambda *_: payload)
    result = managed_tools.read_tool("tenant", "site", name, {})
    assert result["summary"] == summary


def test_assist_stream_emits_all_four_steps_of_container_diagnosis(client, monkeypatch):
    owner, site = make_site(client, "node-diagnostic-tools")
    steps = {
        "list_containers": ({}, {"containers": [{"name": "web", "status": "exited"}]}),
        "tail_container_logs": ({"target": "web", "lines": 5}, {
            "target": "web", "lines": 1, "since": None, "text": "Traceback: password=fixture-app-secret",
        }),
        "inspect_recent_changes": ({"target": "web"}, {"containers": [{"name": "web"}], "nginx_configs": []}),
        "probe_upstream": ({"target": "web:8080"}, {"targets": [{"reachable": False}]}),
    }
    script = ScriptedAPI(
        *({"tool_calls": [tool(name, args, name)]} for name, (args, _) in steps.items()),
        {"content": "容器已退出，上游不可达，仍需核对本次发布。"},
    )
    executed = []

    async def preflight(*_):
        return {}

    def read(_tenant_id, site_id, name, args):
        assert site_id == site and args == steps[name][0]
        executed.append(name)
        return steps[name][1]

    monkeypatch.setattr(managed_assist, "active_llm", lambda _: SimpleNamespace(_api=script))
    monkeypatch.setattr(managed_assist, "hot_state", lambda *_: {"wss_online": True})
    monkeypatch.setattr(managed_assist.executor, "execute_readonly", preflight)
    monkeypatch.setattr(managed_tools.executor, "read_from_thread", read)
    response = client.post(f"/api/managed/sites/{site}/assist", headers=owner, json={
        "question": "排查当前站点 502，依次核对容器、应用日志、发布变更和上游连通性。",
        "mode": "diagnose", "request_id": str(uuid4()),
    })
    assert response.is_success
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    tools = [event for event in events if event["type"] == "tool"]
    assert executed == [event["name"] for event in tools] == list(steps)
    assert all(event["executed"] and event["status"] == "ok" and event["label"] == managed_assist.LABELS[event["name"]]
               for event in tools)
    assert "Traceback" in tools[1]["data"] and "fixture-app-secret" not in response.text
    assert events[-1]["summary"]["status"] == "completed" and events[-1]["summary"]["tool_count"] == 4
