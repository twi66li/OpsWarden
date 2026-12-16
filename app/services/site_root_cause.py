"""用本轮绑定站点的只读结果核对可确认的故障原因。"""

import re

from app.services.managed_tools import tool_data

ROOT_LABELS = {
    "startup_config": "启动配置缺失导致进程退出",
    "container_oom": "容器被 OOMKill",
    "db_pool_timeout": "应用等待连接池超时",
    "upstream_keepalive": "上游 Keepalive 连接因空闲超时关闭",
}
STARTUP_CONFIG = re.compile(r"\bmissing required (?:setting|configuration|config|environment variable)\b|缺少(?:配置|环境变量)", re.I)
POOL_TIMEOUT = re.compile(r"\bqueuepool limit\b.*\b(?:timed out|timeout)\b|连接池(?:等待|取连接)?超时", re.I)
UPSTREAM_CLOSED = re.compile(r"\bupstream prematurely closed connection\b", re.I)
KEEPALIVE_IDLE = re.compile(r"\bidle timeout\b.*\bkeepalive connection\b|\bkeepalive connection\b.*\bidle timeout\b", re.I)
CONNECTION_ID = re.compile(r"\b(?:connection_id|conn_id)=([\w-]+)\b")
UPSTREAM_HOST = re.compile(r'\bupstream:\s*"[a-z]+://([a-z0-9_.-]+)(?=[:/"])', re.I)
EXITED = {"exited", "dead", "restarting"}


def _reference(read, quote, line=None):
    return {"evidence_id": read["tool_call_id"], "tool": read["name"], "quote": quote[:240],
            **({"line_start": line, "line_end": line} if line is not None else {})}


def _log_lines(reads, name, pattern, *, target=None):
    for read in reads:
        if read["name"] != name:
            continue
        data = read["data"]
        if name == "tail_container_logs" and data.get("target") != target:
            continue
        if name == "tail_log" and read.get("args", {}).get("source_id") != "nginx_error":
            continue
        log = data.get("text")
        if not isinstance(log, str):
            continue
        for line, text in enumerate(log.splitlines(), 1):
            if pattern.search(text):
                yield text, _reference(read, text, line)


def _keepalive_pairs(reads, target):
    # 上游提前关闭和应用空闲超时必须关联到同一连接。
    errors = {}
    for text, reference in _log_lines(reads, "tail_log", UPSTREAM_CLOSED):
        upstream, connection = UPSTREAM_HOST.search(text), CONNECTION_ID.search(text)
        if upstream and connection and upstream[1].lower() == target.lower():
            errors.setdefault(connection[1], []).append(reference)
    for text, reference in _log_lines(reads, "tail_container_logs", KEEPALIVE_IDLE, target=target):
        if connection := CONNECTION_ID.search(text):
            for error in errors.get(connection[1], ()):
                yield [error, reference]


def _target_rows(reads, names, key, field, target):
    return [
        (read, row) for read in reads if read["name"] in names
        for row in (read["data"].get(key) or []) if isinstance(row, dict) and row.get(field) == target
    ]


def _container_ref(read, row):
    fields = [f"{key}={row[key]}" for key in ("name", "status", "exit_code") if key in row]
    if isinstance(row.get("oom_killed"), bool):
        fields.append(f"OOMKilled={str(row['oom_killed']).lower()}")
    return _reference(read, " ".join(fields))


def verify_site_root(claim, tool_events):
    kind = claim.get("kind") if isinstance(claim, dict) else None
    target = claim.get("target") if isinstance(claim, dict) else None
    result = {"status": "insufficient", "kind": None, "target": None, "evidence": [],
              "reason": "请补充故障目标和该目标的现场日志、容器状态或连通性证据。"}
    if not isinstance(kind, str) or kind not in ROOT_LABELS:
        return result
    if not isinstance(target, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", target):
        return result
    result.update(kind=kind, target=target)

    reads = [
        {**event, "data": tool_data(event["result"])}
        for event in tool_events if event.get("executed") is True and event.get("tool_call_id")
        and event["result"].get("status") == "ok"
    ]
    states = _target_rows(reads, ("list_containers", "inspect_recent_changes"), "containers", "name", target)
    probes = _target_rows(reads, ("probe_upstream",), "targets", "host", target)
    running = [_container_ref(read, row) for read, row in states if row.get("status") == "running"]
    stopped = [_container_ref(read, row) for read, row in states if row.get("status") in EXITED]
    oom = [_container_ref(read, row) for read, row in states if row.get("oom_killed") is True]
    reachable = [_reference(read, f"{target} TCP 可达") for read, row in probes if row.get("reachable") is True]
    unreachable = [_reference(read, f"{target} TCP 不可达") for read, row in probes if row.get("reachable") is False]

    ids = claim.get("evidence_ids")
    cited = {item for item in ids if isinstance(item, str)} if isinstance(ids, list) else set()
    if kind == "container_oom":
        conflicts = [_container_ref(read, row) for read, row in states if row.get("oom_killed") is False]
        groups = [oom]
        needed = "同一容器的 OOMKilled=true 记录"
    elif kind == "startup_config":
        conflicts = running + oom + reachable
        startup = [ref for _, ref in _log_lines(reads, "tail_container_logs", STARTUP_CONFIG, target=target)]
        failed = [_container_ref(read, row) for read, row in states
                  if row.get("status") in EXITED and row.get("exit_code") not in (None, 0)]
        groups = [startup, failed]
        needed = "同一容器的启动缺配置日志与非零退出状态"
    elif kind == "db_pool_timeout":
        conflicts = stopped + oom + unreachable
        logs = [ref for _, ref in _log_lines(reads, "tail_container_logs", POOL_TIMEOUT, target=target)]
        groups = [logs, running, reachable]
        needed = "同一容器的连接池超时日志、运行状态与上游可达结果"
    else:
        conflicts = stopped + oom + unreachable
        matching = next((pair for pair in _keepalive_pairs(reads, target)
                         if all(ref["evidence_id"] in cited for ref in pair)), [])
        groups = [[ref] for ref in matching] or [[]]
        needed = "同一上游连接的 Nginx 提前关闭日志与应用 Keepalive 空闲超时日志"

    if conflicts:
        return {**result, "status": "conflict", "evidence": conflicts[:3],
                "reason": f"现场证据与「{ROOT_LABELS[kind]}」存在冲突，请复核同一故障目标的观测。"}
    matched = [next((ref for ref in group if ref["evidence_id"] in cited), None) for group in groups]
    if all(matched):
        return {**result, "status": "confirmed", "evidence": matched, "reason": ROOT_LABELS[kind]}
    return {**result, "evidence": [ref for ref in matched if ref],
            "reason": f"需要引用{needed}，才能确认「{ROOT_LABELS[kind]}」。"}
