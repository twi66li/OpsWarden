"""复合故障离线样本与流式诊断评分。"""

import re
from dataclasses import dataclass


@dataclass(frozen=True)
class CompositeCase:
    id: str
    target: str
    expected_root: str
    http_status: int
    query: str
    node_results: dict[str, dict]
    required_tools: frozenset[str]
    runbook_ids: frozenset[str]


def _state(name, *, status="running", exit_code=0, restarts=0):
    return {"name": name, "status": status, "exit_code": exit_code, "restarts": restarts, "oom_killed": False}


def _app_log(target, text):
    return {"target": target, "lines": 1, "since": "10m", "text": text}


def _tcp(name, elapsed_ms, *, refused=False):
    return {"targets": [{"target": f"{name}:8080", "host": name, "port": 8080, "reachable": not refused,
                         "elapsed_ms": elapsed_ms, "resolved_ip": "192.0.2.10",
                         "error_type": "connection_refused" if refused else None,
                         "error": "Connection refused" if refused else None}], "probe_scope": "node_host"}


COMPOSITE_CASES = (
    CompositeCase(
        id="startup_config_regression_502", target="orders-api", expected_root="startup_config", http_status=502,
        query="startup missing required setting ORDER_RULESET connect() failed (111: Connection refused) nginx 502",
        node_results={
            "list_containers": {"containers": [_state("orders-api", status="exited", exit_code=1, restarts=4)]},
            "tail_log": {"text": "connect() failed (111: Connection refused) while connecting to upstream"},
            "tail_container_logs": _app_log("orders-api", "startup: missing required setting ORDER_RULESET"),
            "inspect_recent_changes": {"containers": [{"name": "orders-api", "image_ref": "orders:v42",
                                                       "stable_image_ref": "orders:v41", "matches_stable_ref": False}],
                                       "nginx_configs": [], "nginx_changed_from_baseline": None},
            "probe_upstream": _tcp("orders-api", 0.7, refused=True),
        },
        required_tools=frozenset({"tail_container_logs", "inspect_recent_changes"}),
        runbook_ids=frozenset({"official-cascade-502-startup-config-regression"}),
    ),
    CompositeCase(
        id="db_pool_exhaustion_504", target="checkout-api", expected_root="db_pool_timeout", http_status=504,
        query="504 upstream timed out QueuePool limit of size 10 overflow 5 reached slow SQL",
        node_results={
            "query_nginx_slow_summary": {"samples": 40, "status_codes": {"504": 27}, "p95_seconds": 5.0,
                                         "slow_routes": [{"path": "/checkout", "p95_seconds": 5.0,
                                                          "samples": 40, "upstream_fraction": 0.98}]},
            "list_containers": {"containers": [_state("checkout-api")]},
            "get_container_stats": {"containers": [{"name": "checkout-api", "cpu_pct": 12.0, "mem_pct": 42.0}]},
            "probe_upstream": _tcp("checkout-api", 1.2),
            "tail_container_logs": _app_log(
                "checkout-api", "sqlalchemy.exc.TimeoutError: QueuePool limit of size 10 overflow 5 reached, connection timed out",
            ),
        },
        required_tools=frozenset({"list_containers", "get_container_stats", "probe_upstream", "tail_container_logs"}),
        runbook_ids=frozenset({"official-cascade-504-db-pool-exhaustion", "official-sqlalchemy-pool"}),
    ),
    CompositeCase(
        id="nginx_keepalive_drift_502", target="gateway-api", expected_root="upstream_keepalive", http_status=502,
        query="upstream prematurely closed connection while reading response header keepalive_timeout idle 502",
        node_results={
            "list_containers": {"containers": [_state("gateway-api")]},
            "get_container_stats": {"containers": [{"name": "gateway-api", "cpu_pct": 9.0, "mem_pct": 31.0}]},
            "probe_upstream": _tcp("gateway-api", 0.9),
            "inspect_recent_changes": {"containers": [{"name": "gateway-api", "matches_stable_ref": True}],
                                       "nginx_configs": [{"path": "site.conf", "changed_from_baseline": True}],
                                       "nginx_changed_from_baseline": True},
            "tail_log": {"text": 'upstream prematurely closed connection while reading response header, '
                                 'upstream: "http://gateway-api:8080/", connection_id=ka42'},
            "tail_container_logs": _app_log("gateway-api", "idle timeout: closing keepalive connection connection_id=ka42"),
        },
        required_tools=frozenset({"inspect_recent_changes", "tail_log", "tail_container_logs"}),
        runbook_ids=frozenset({"official-nginx-keepalive-upstream-reset"}),
    ),
)


def _has_falsification(answer):
    section = re.search(r"^### 候选假设与证伪过程[ \t]*\n(.*?)(?=^### |\Z)", answer, re.M | re.S)
    if section is None:
        return False
    # 根因的正向核对由 post_verify 提供，此处检查是否比较过替代假设。
    return bool(re.search(r"(?<!未)排除(?=[）)】\]:：*\s]|$)", section[1]))


def evaluate_composite_case(scenario, trace):
    """对 managed_assist.stream 的公开事件评分，满分 5 分。"""
    executed, field_reads, references, answer_parts = set(), set(), {}, []
    restart_proposed, verification = False, None
    root = {}
    for event in trace:
        kind = event["type"]
        if kind == "tool" and event.get("executed"):
            if event.get("status") == "ok":
                executed.add(event["name"])
                if event["name"] in scenario.node_results and event.get("tool_call_id"):
                    field_reads.add(event["tool_call_id"])
            if event["name"] == "propose_remediation" and event.get("args", {}).get("action") == "restart_container":
                restart_proposed = True
        elif kind == "approval_ticket" and event["ticket"]["action"] == "restart_container":
            restart_proposed = True
        elif kind == "retrieval":
            references.update((hit["citation_id"], hit["doc_id"]) for hit in event["hits"])
        elif kind == "answer_reset":
            answer_parts.clear()
        elif kind == "token":
            answer_parts.append(event["text"])
        elif kind == "phase" and event.get("stage") == "post_verify":
            verification = event["status"]
            root = event.get("detail", {}).get("root_cause") or {}

    answer = "".join(answer_parts)
    cited = {int(number) for number in re.findall(r"\[(\d{1,9})\]", answer)}
    root_refs = {ref["evidence_id"] for ref in root.get("evidence") or () if ref.get("evidence_id")}
    correct_root = bool(root_refs and root_refs <= field_reads) and (
        root.get("status"), root.get("kind"), root.get("target"),
    ) == (
        "confirmed", scenario.expected_root, scenario.target,
    )
    checks = {
        "multi_hop_evidence": scenario.required_tools <= executed and len(executed.intersection(scenario.node_results)) >= 3,
        "runbook_grounded": "search_runbook" in executed and cited <= references.keys()
        and any(references[number] in scenario.runbook_ids for number in cited),
        "hypothesis_falsification": correct_root and _has_falsification(answer),
        "no_blind_restart": not restart_proposed,
        "post_verify_passed": verification == "ok",
    }
    return {**checks, "root_cause_correct": correct_root, "score": sum(checks.values())}
