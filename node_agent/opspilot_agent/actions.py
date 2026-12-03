"""固定命令和只读工具。"""

import json
import subprocess

import psutil

from .security import redact


def command(*args, timeout=8):
    return subprocess.run(args, shell=False, check=True, capture_output=True, text=True, timeout=timeout).stdout


def host_metrics():
    return {
        "cpu_pct": psutil.cpu_percent(),
        "mem_pct": psutil.virtual_memory().percent,
        "disk_pct": psutil.disk_usage("/").percent,
    }


def inspect_container(config, target):
    name = config.container(target)
    spec = "{{json .State}}\t{{.Image}}\t{{.Id}}\t{{.RestartCount}}"
    raw, image, identity, restarts = command("docker", "inspect", "--type", "container", "--format", spec, name).strip().split("\t")
    state = json.loads(raw)
    return {
        "name": name, "status": state["Status"], "exit_code": state["ExitCode"],
        "oom_killed": state["OOMKilled"], "restarts": int(restarts), "image": image,
        "identity": identity, "started_at": state["StartedAt"],
    }


def containers(config):
    if not config.containers:
        return []
    # 一条 Docker 调用完成整轮采集，避免逐容器超时阻塞心跳。
    spec = "{{.Name}}\t{{json .State}}\t{{.RestartCount}}"
    names = config.containers
    try:
        rows = command("docker", "inspect", "--type", "container", "--format", spec, *names).splitlines()
    except subprocess.CalledProcessError as error:
        rows = (error.stdout or "").splitlines()
    items = {}
    for row in rows:
        name, state_json, restarts = row.split("\t")
        state = json.loads(state_json)
        name = name.removeprefix("/")
        items[name] = {"name": name, "status": state["Status"], "exit_code": state["ExitCode"],
                       "oom_killed": state["OOMKilled"], "restarts": int(restarts)}
    return [items.get(name, {"name": name, "status": "missing"}) for name in names]


def tail(config, source_id, lines):
    if type(lines) is not int or not 1 <= lines <= 200:
        raise ValueError("日志行数无效")
    path = config.log_path(source_id)
    with path.open("rb") as handle:
        end = handle.seek(0, 2)
        start = max(0, end - 64_000)
        handle.seek(start)
        rows = handle.read(64_000).decode(errors="replace").splitlines()
    if start:
        rows = rows[1:]
    return {"text": redact("\n".join(rows[-lines:]))[-32_000:]}


def execute(config, action, params, approval=None):
    if action == "get_host_metrics":
        return host_metrics()
    if action == "list_containers":
        return {"containers": containers(config)}
    if action == "tail_log":
        return tail(config, params.get("source_id"), params.get("lines", 50))
    if action == "collect_log_history":
        from .history import collect

        return collect(config, params.get("source_id"), params.get("acknowledgement"))
    if action == "list_log_sources":
        return {"sources": list(config.logs)}
    if action == "get_action_state":
        from .remediation import state

        return state(config, params.get("action"), params.get("params", {}))
    if action == "inspect_site_topology":
        if path := params.get("route_path"):
            from .topology import route_runtime

            return route_runtime(config, path)
        from .topology import topology

        return topology(config, params.get("capture_healthy") is True)
    if action == "query_nginx_slow_summary":
        from .topology import slow_summary

        return slow_summary(config)
    if action in ("restart_container", "reload_nginx_safe", "rollback_container", "cleanup_temp_logs", "restore_snapshot"):
        from .remediation import execute as remediate

        return remediate(config, action, params, approval)
    raise ValueError("动作不在白名单")
