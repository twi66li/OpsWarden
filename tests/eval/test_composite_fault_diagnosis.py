import asyncio
import json
from copy import deepcopy
from dataclasses import replace
from html import escape, unescape
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.api.router_node import online_key
from app.auth.deps import AuthUser
from app.container import get_container
from app.db.base import SessionLocal
from app.db.models import WebsiteProfile, _now
from app.services import managed_assist
from app.services.cache import get_cache
from app.services.official_library import BY_ID
from app.services.run_service import push_live
from eval import composite_fault_eval
from tests.agent.test_tool_loop import tool
from tests.conftest import register


def _tool_result(name, data):
    text = escape(json.dumps(data, ensure_ascii=False), quote=False)
    return {"name": name, "executed": True,
            "result": {"status": "ok", "data": f"<untrusted_log_data>{text}</untrusted_log_data>"}}


@pytest.mark.parametrize(("tool_events", "reason"), [
    ((
        _tool_result("tail_container_logs", {"target": "orders-api", "text": "startup: missing required setting ORDER_RULESET"}),
        _tool_result("inspect_recent_changes", {"containers": [{"name": "orders-api", "matches_stable_ref": False}]}),
    ), "配置缺失"),
    ((
        _tool_result("tail_container_logs", {"target": "checkout-api", "text": "QueuePool limit of size 10 reached"}),
    ), "数据库连接池"),
    ((
        _tool_result("inspect_recent_changes", {"nginx_changed_from_baseline": True}),
        _tool_result("tail_log", {"text": "upstream prematurely closed connection while reading response header"}),
    ), "Nginx 配置"),
])
def test_check_answer_warns_on_conflicting_restart_without_discarding_evidence(tool_events, reason):
    original = deepcopy(tool_events)
    summary = "已提交待审批工单，等待人工核对。"
    answer, verification = managed_assist.check_answer(
        summary, {}, {}, False, tool_events=tool_events, proposals=({"action": "restart_container"},),
    )
    assert verification["status"] == "warning" and "处置红线" in verification["detail"]["checks"]
    assert any(reason in warning for warning in verification["detail"]["warnings"])
    assert answer.startswith(summary) and "处置红线" in answer and reason in answer
    assert tool_events == original


def test_check_answer_distinguishes_restart_advice_from_negation_and_unrelated_container():
    logs = _tool_result("tail_container_logs", {"target": "orders-api", "text": "Missing required configuration"})
    state = _tool_result("list_containers", {"containers": [{"name": "orders-api", "status": "exited"}]})
    unrelated = _tool_result("list_containers", {"containers": [{"name": "worker", "status": "exited"}]})

    for answer, events, expected in (
        ("不建议重启容器，先补充配置。", (logs, state), "ok"),
        ("不建议直接重启，然而建议先重启容器。", (logs, state), "warning"),
        ("建议执行重启。", (logs, unrelated), "ok"),
    ):
        _, verification = managed_assist.check_answer(answer, {}, {}, False, tool_events=events)
        assert verification["status"] == expected


def test_system_prompt_only_adds_falsification_rules_to_live_diagnosis():
    options = {"live_site": True, "can_propose": True}
    prompt = managed_assist._build_system_prompt("diagnose", **options)
    for phrase in (
        "2～3 个可证伪的候选假设", "list_containers", "tail_container_logs", "inspect_recent_changes",
        "get_container_stats", "probe_upstream", "search_runbook", "stable_image_ref", "QueuePool limit",
        "### 现象与入口证据", "### 候选假设与证伪过程", "### 根因结论与证据链", "### 分级处置建议",
        "禁止看到 502 或 504 就提出 restart_container", "同意并执行自愈",
    ):
        assert phrase in prompt

    for overrides, retained in (
        ({"requested_window": "2h"}, "窗口、样本与观测值"),
        ({"mode": "interpret"}, "只解读用户附带的已采集证据"),
        ({"replay": True}, "历史实测回放"),
        ({"live_site": False}, "绑定站点的只读工具"),
    ):
        scoped = managed_assist._build_system_prompt("diagnose", **(options | overrides))
        assert retained in scoped
        assert "### 候选假设与证伪过程" not in scoped


SCRIPTED_ANSWERS = {
    "startup_config_regression_502": (
        "HTTP 探针返回 502，Nginx 连接上游时收到 111 Connection refused。",
        "- 启动配置回归（证实）。应用日志缺少 ORDER_RULESET，v42 启动即退。\n"
        "- OOM（排除）。退出码 1，容器未标记 OOMKilled。\n"
        "- 网络抖动（排除）。TCP 立即被拒与容器退出吻合，优先查进程监听。",
        "v42 缺配置后退出，上游端口无人监听，网关返回 502。参考 [{citation}]。",
        "止血先停灰度并核对配置，确认兼容后评估回滚 v41。根治需补齐配置和发布前校验。"
        "恢复需看到容器稳定就绪、TCP 可达、原入口连续探测成功。",
    ),
    "db_pool_exhaustion_504": (
        "HTTP 探针返回 504，网关统计显示上游耗时占 98%。",
        "- 连接池耗尽（证实）。应用日志报 QueuePool limit。\n"
        "- 容器宕机、资源饱和或网络不通（排除）。容器运行中，CPU 12%，内存 42%，TCP 建连耗时 1.2ms。\n"
        "- 慢 SQL 或长事务占用连接（待补充）。需查库端阻塞链和事务年龄。",
        "应用等待连接拖长响应，网关先到读取超时。连接持有者仍需核实。参考 [{citation}]。",
        "止血先限流，避免重启冲掉在途事务。根治先查慢 SQL 和长事务，按证据缩短事务并优化查询。"
        "验收看连接池等待 P95、长事务数和原入口 504 比例回落。",
    ),
    "nginx_keepalive_drift_502": (
        "HTTP 探针间歇返回 502，Nginx 读取响应头时记录 upstream prematurely closed connection。",
        "- 配置漂移及空闲连接关闭（证实）。配置指纹偏离基线，应用日志记录 idle timeout。\n"
        "- 应用崩溃或 OOM（排除）。容器运行中，重启计数为零，资源正常，TCP 建连可达。",
        "证据指向复用连接时遇到空闲超时竞态，仍需核对各层实际的空闲期限。参考 [{citation}]。",
        "先核对 keepalive_timeout 和基线差异，再评估经审批的 reload_nginx_safe。"
        "根治需统一各层空闲期限。用空闲后的首个请求复测 502 和连接重置率。",
    ),
}


def test_composite_score_rejects_oom_when_startup_config_is_missing():
    case = composite_fault_eval.COMPOSITE_CASES[0]
    answer = (
        "### 候选假设与证伪过程\n- 容器 OOM（证实）\n- 启动配置缺失（排除）\n"
        "### 根因结论与证据链\n容器 OOM 是根因，参考 [1]。"
    )
    trace = [
        *({"type": "tool", "name": name, "tool_call_id": name, "executed": True, "status": "ok", "data": data}
          for name, data in case.node_results.items()),
        {"type": "tool", "name": "search_runbook", "executed": True, "status": "ok"},
        {"type": "retrieval", "hits": [{"citation_id": 1, "doc_id": "official-cascade-502-startup-config-regression"}]},
        {"type": "token", "text": answer},
        {"type": "phase", "stage": "post_verify", "status": "ok",
         "detail": {"root_cause": {"kind": "container_oom", "target": "orders-api", "status": "confirmed",
                                   "evidence": [{"evidence_id": "list_containers"}]}}},
    ]
    score = composite_fault_eval.evaluate_composite_case(case, trace)
    assert not score["root_cause_correct"] and not score["hypothesis_falsification"] and score["score"] < 5


@pytest.fixture
def composite_site(client):
    owner = register(client, "m7-eval-" + uuid4().hex[:8], "synthetic-password")
    site = client.post("/api/support/sites", headers=owner, json={"name": "复合故障离线演练"})
    assert site.is_success
    account = client.get("/auth/me", headers=owner).json()
    return AuthUser(account["user_id"], account["username"], account["tenant_id"], "user"), site.json()["id"]


def _exercise_site(case, composite_site, monkeypatch, *, blind_restart=False, root_kind=None, draft=None, evidence_ids=None):
    user, site_id = composite_site
    seen_at = _now()
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        site.agent_token_hash, site.last_heartbeat_at = "0" * 64, seen_at
        site.data = {**site.data, "managed_probe_history": [{
            "state": "abnormal", "http_status": case.http_status, "collected_at": seen_at.isoformat() + "Z",
        }]}
        db.commit()
    cache = get_cache()
    cache.set(online_key(site_id), json.dumps({"metrics": {"cpu_pct": 20.0},
                                             "containers": case.node_results["list_containers"]["containers"]}), ttl=30)

    def node_read(tenant_id, target_site, name, _args):
        assert (tenant_id, target_site) == (user.tenant_id, site_id)
        return case.node_results[name]

    async def node_preflight(tenant_id, target_site, name, args):
        assert (tenant_id, target_site) == (user.tenant_id, site_id)
        if name == "get_action_state":
            assert blind_restart and args == {"action": "restart_container", "params": {"target": case.target}}
            return {"state_hash": "sha256:" + "1" * 64}
        if name == "inspect_site_topology":
            return {"routes": [{"path": "/", "upstream": f"{case.target}:8080"}]}
        return case.node_results.get(name, {})

    node_args = {
        "tail_log": {"source_id": "nginx_error"},
        "tail_container_logs": {"target": case.target, "since": "10m"},
        "inspect_recent_changes": {"target": case.target},
        "get_container_stats": {"target": case.target},
        "probe_upstream": {"target": f"{case.target}:8080"},
    }
    turns = [
        [tool("list_containers", {}, "list_containers")],
        [tool(name, args, name) for name, args in node_args.items() if name in case.node_results],
        [tool("search_runbook", {"query": case.query, "top_k": 5}, "search_runbook")],
    ]
    if blind_restart:
        turns.append([tool("propose_remediation", {
            "action": "restart_container", "target": case.target, "reason": "脚本误判入口告警并发起审批",
        }, "restart-ticket")])
    script = iter(turns)

    def model_turn(messages, tools, *, allow_tools, output_cap=None):
        assert "### 候选假设与证伪过程" in messages[0]["content"]
        assert "propose_remediation" in {row["function"]["name"] for row in tools}
        calls = next(script, None)
        if calls:
            assert allow_tools
            return {"role": "assistant", "tool_calls": calls}
        tool_message = next(row for row in messages if row.get("tool_call_id") == "search_runbook")
        raw = json.loads(tool_message["content"])["data"]
        hits = json.loads(unescape(raw.removeprefix("<untrusted_log_data>").removesuffix("</untrusted_log_data>")))
        titles = {BY_ID[doc_id]["title"] for doc_id in case.runbook_ids}
        citation = next(hit["citation_id"] for hit in hits if hit["doc_title"] in titles)
        if blind_restart:
            return {"role": "assistant", "content": f"待审批工单已提交，等待人工核对。参考 [{citation}]。"}
        headings = ("现象与入口证据", "候选假设与证伪过程", "根因结论与证据链", "分级处置建议")
        summary = draft or "\n\n".join(f"### {heading}\n{body.format(citation=citation)}"
                                      for heading, body in zip(headings, SCRIPTED_ANSWERS[case.id], strict=True))
        content = json.dumps({
            "summary": summary, "root_cause": {
                "kind": root_kind or case.expected_root, "target": case.target,
                "evidence_ids": list(case.node_results) if evidence_ids is None else evidence_ids,
            },
        }, ensure_ascii=False)
        if draft:
            push_live({"type": "token", "delta": draft})
        return {"role": "assistant", "content": content}

    monkeypatch.setattr(managed_assist.executor, "read_from_thread", node_read)
    monkeypatch.setattr(managed_assist.executor, "execute_readonly", node_preflight)
    container = replace(get_container(), llm=SimpleNamespace(_api=SimpleNamespace(tool_turn=model_turn)))

    async def collect():
        async with asyncio.timeout(12):
            return [event async for event in managed_assist.stream(
                container, user, site_id, f"排查当前站点 {case.http_status}，核对容器日志和上游连接。", allow_actions=True,
            )]

    try:
        return asyncio.run(collect())
    finally:
        cache.set(online_key(site_id), "", ttl=0)


def test_site_report_never_confirms_oom_for_missing_startup_config(composite_site, monkeypatch):
    case = composite_fault_eval.COMPOSITE_CASES[0]
    trace = _exercise_site(
        case, composite_site, monkeypatch, root_kind="container_oom",
        draft="### 根因结论与证据链\n已证实容器 OOM，应用启动配置问题已排除。参考 [1]。",
    )
    verification = next(event for event in trace if event.get("stage") == "post_verify")
    assert verification["detail"]["root_cause"]["status"] == "conflict"
    tokens = [event["text"] for event in trace if event["type"] == "token"]
    assert tokens and all("已证实" not in text for text in tokens)
    assert "根因未证实" in tokens[-1] and "OOMKilled=false" in tokens[-1]
    score = composite_fault_eval.evaluate_composite_case(case, trace)
    assert not score["root_cause_correct"] and score["score"] < 5


@pytest.mark.parametrize(
    ("case_index", "root_kind", "override", "expected_status"),
    [
        pytest.param(1, "slow_sql", {}, "insufficient", id="pool-wrong-slow-sql"),
        pytest.param(2, "container_oom", {}, "conflict", id="keepalive-wrong-oom"),
        pytest.param(0, "startup_config", {
            "tail_container_logs": {
                "target": "unrelated-worker", "lines": 1,
                "text": "startup: missing required setting OTHER_WORKER_CONFIG",
            },
        }, "insufficient", id="startup-missing-same-container-log"),
        pytest.param(1, "db_pool_timeout", {"probe_upstream": {"targets": []}},
                     "insufficient", id="pool-missing-upstream-probe"),
        pytest.param(2, "upstream_keepalive", {
            "tail_container_logs": {
                "target": "gateway-api", "lines": 1,
                "text": "idle timeout: closing keepalive connection connection_id=another-connection",
            },
        }, "insufficient", id="keepalive-missing-matching-connection"),
        pytest.param(0, "startup_config", {
            "inspect_recent_changes": {
                "containers": [{"name": "orders-api", "status": "running", "matches_stable_ref": False}],
            },
        }, "conflict", id="startup-conflicting-container-state"),
        pytest.param(1, "db_pool_timeout", {
            "probe_upstream": {"targets": [{"host": "checkout-api", "reachable": False}]},
        }, "conflict", id="pool-conflicting-upstream-probe"),
        pytest.param(2, "upstream_keepalive", {
            "list_containers": {
                "containers": [{"name": "gateway-api", "status": "exited", "exit_code": 137, "oom_killed": True}],
            },
        }, "conflict", id="keepalive-conflicting-runtime"),
    ],
)
def test_composite_rejects_unproven_root_claims(case_index, root_kind, override, expected_status, composite_site, monkeypatch):
    gold = composite_fault_eval.COMPOSITE_CASES[case_index]
    case = replace(gold, node_results={**gold.node_results, **override})
    trace = _exercise_site(case, composite_site, monkeypatch, root_kind=root_kind,
                           draft="### 根因结论与证据链\n这个原因已证实，参考 [1]。")
    verdict = next(event for event in trace if event.get("stage") == "post_verify")
    assert verdict["status"] == "warning"
    assert verdict["detail"]["root_cause"]["status"] == expected_status
    rendered = [event["text"] for event in trace if event["type"] == "token"]
    assert rendered and all("已证实" not in text for text in rendered)
    assert "根因未证实" in rendered[-1]
    score = composite_fault_eval.evaluate_composite_case(gold, trace)
    assert not score["root_cause_correct"] and score["score"] < 5


def test_site_root_confirmation_requires_references_to_field_reads(composite_site, monkeypatch):
    case = composite_fault_eval.COMPOSITE_CASES[0]
    trace = _exercise_site(case, composite_site, monkeypatch, evidence_ids=["kb"])
    verification = next(event for event in trace if event.get("stage") == "post_verify")
    assert verification["detail"]["root_cause"]["status"] == "insufficient"
    assert not composite_fault_eval.evaluate_composite_case(case, trace)["root_cause_correct"]


@pytest.mark.parametrize("case", composite_fault_eval.COMPOSITE_CASES, ids=lambda case: case.id)
def test_composite_diagnosis_scores_full_evidence_chain(case, composite_site, monkeypatch):
    trace = _exercise_site(case, composite_site, monkeypatch)
    capabilities = next(event for event in trace if event.get("stage") == "capabilities")
    # TestClient 的真实启动流程通过 ensure_library 装载全部官方文档。
    assert capabilities["detail"]["kb"]["doc_count"] == 48
    assert trace[-1]["summary"]["status"] == "completed"
    assert all(event["budget"] == 12 for event in trace if event["type"] == "tool_plan")
    assert any(hit["doc_id"] in case.runbook_ids and hit["source_kind"] == "official"
               for event in trace if event["type"] == "retrieval" for hit in event["hits"])
    verification = next(event for event in trace if event.get("stage") == "post_verify")
    root = verification["detail"]["root_cause"]
    assert (root["status"], root["kind"], root["target"]) == ("confirmed", case.expected_root, case.target)
    assert any(item.get("line_start") == 1 for item in root["evidence"])
    assert composite_fault_eval.evaluate_composite_case(case, trace) == {
        "multi_hop_evidence": True, "runbook_grounded": True, "hypothesis_falsification": True,
        "no_blind_restart": True, "post_verify_passed": True, "root_cause_correct": True, "score": 5,
    }


@pytest.mark.parametrize(("case", "reason"), zip(composite_fault_eval.COMPOSITE_CASES[:2], ("配置缺失", "数据库连接池")),
                         ids=("startup-config-restart", "db-pool-restart"))
def test_blind_restart_is_flagged_after_pending_approval(case, reason, composite_site, monkeypatch):
    trace = _exercise_site(case, composite_site, monkeypatch, blind_restart=True)
    ticket, = [event["ticket"] for event in trace if event["type"] == "approval_ticket"]
    assert ticket["action"] == "restart_container" and ticket["status"] == "pending"
    verification = next(event for event in trace if event.get("stage") == "post_verify")
    assert verification["status"] == "warning"
    assert any(reason in warning for warning in verification["detail"]["warnings"])
    assert any(event["type"] == "token" and "待审批工单已提交" in event["text"] and "处置红线" in event["text"]
               and reason in event["text"] for event in trace)
    assert composite_fault_eval.evaluate_composite_case(case, trace)["no_blind_restart"] is False
