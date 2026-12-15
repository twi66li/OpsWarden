"""固定命令和只读工具。"""

import hashlib
import json
import math
import os
import re
import socket
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import psutil

from .security import redact

_TEXT_LIMIT = 32_000


def command(*args, timeout=8):
    return subprocess.run(args, shell=False, check=True, capture_output=True, text=True, timeout=timeout).stdout


def _docker_rows(*args):
    try:
        stdout = command("docker", *args)
    except subprocess.CalledProcessError as error:
        stdout = error.stdout or ""
    return stdout.splitlines()


def _allowed_containers(config, target):
    names = (target,) if target is not None else config.containers
    return tuple(config.container(name) for name in names)


def _safe_text(value, limit=_TEXT_LIMIT):
    return redact(str(value))[:limit]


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
    spec = ("{{.Name}}\t{{json .State}}\t{{.RestartCount}}\t{{.Id}}\t{{.Image}}\t{{.Created}}\t"
            "{{json .NetworkSettings.Networks}}")
    names = config.containers
    items = {}
    for row in _docker_rows("inspect", "--type", "container", "--format", spec, *names):
        name, state_json, restarts, instance, image, created, networks = row.split("\t")
        state = json.loads(state_json)
        name = name.removeprefix("/")
        addresses = sorted({address for network in (json.loads(networks) or {}).values()
                            for key in ("IPAddress", "GlobalIPv6Address") if (address := network.get(key))})
        items[name] = {"name": name, "status": state["Status"], "exit_code": state["ExitCode"],
                       "oom_killed": state["OOMKilled"], "restarts": int(restarts),
                       "instance_id": instance, "image_id": image, "created_at": created, "addresses": addresses}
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


def tail_container_logs(config, target, lines=80, since=None, *, window=None, instance_id=None):
    name = config.container(target)
    if type(lines) is not int or not 1 <= lines <= 200:
        raise ValueError("日志行数无效")
    if since is not None and (not isinstance(since, str) or not re.fullmatch(r"\d{1,3}[smh]", since, re.ASCII)):
        raise ValueError("日志时间范围无效")
    args = ["docker", "logs", "--tail", str(lines), "--timestamps"]
    identity = {}
    if window is not None or instance_id is not None:
        if since is not None or not isinstance(window, dict) or not isinstance(instance_id, str):
            raise ValueError("时间窗和容器实例必须同时提供")
        try:
            start, end = (datetime.fromisoformat(window[key].replace("Z", "+00:00")) for key in ("from", "until"))
        except (AttributeError, KeyError, ValueError) as exc:
            raise ValueError("无效的绝对日志时间窗") from exc
        if not start.tzinfo or not end.tzinfo or end <= start:
            raise ValueError("无效的绝对日志时间窗")
        if not re.fullmatch(r"[a-f0-9]{64}", instance_id):
            raise ValueError("无效的容器实例 ID")
        state = inspect_container(config, name)
        if state["identity"] != instance_id:
            raise ValueError("告警容器实例已更换或不可用")
        args.extend(("--since", start.isoformat(), "--until", end.isoformat()))
        identity = {"instance_id": instance_id, "image_id": state["image"]}
    elif since is not None:
        args.extend(("--since", since))
    result = subprocess.run(
        (*args, identity.get("instance_id", name)), shell=False, check=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        encoding="utf-8", errors="replace", timeout=8,
    )
    rows = result.stdout.splitlines()[-lines:]
    full_text = redact("\n".join(rows))
    text = full_text[-_TEXT_LIMIT:]
    # 为 96 KB WSS 响应预留 JSON 元数据空间，多字节日志也能通过。
    while len(json.dumps(text, ensure_ascii=False).encode()) > 95_000:
        text = text[1000:]
    if identity:
        identity["truncated"] = len(rows) == lines or len(text) < len(full_text)
    return {"target": name, "lines": len(rows), "since": since, "text": text, **identity}


def _percentage(value):
    try:
        number = float(str(value).strip().removesuffix("%"))
    except ValueError:
        return None
    return number if math.isfinite(number) else None


def get_container_stats(config, target=None):
    names = _allowed_containers(config, target)
    if not names:
        return {"containers": []}
    observed = {}
    for raw in _docker_rows("stats", "--no-stream", "--format", "{{json .}}", *names):
        row = json.loads(raw)
        name = row["Name"].removeprefix("/")
        if name not in names:
            continue
        pids = row.get("PIDs")
        try:
            pids = int(pids)
        except (TypeError, ValueError):
            if isinstance(pids, str):
                pids = _safe_text(pids)
        observed[name] = {
            "name": name, "cpu_pct": _percentage(row.get("CPUPerc")),
            "mem_usage": _safe_text(row.get("MemUsage", "")), "mem_pct": _percentage(row.get("MemPerc")),
            "net_io": _safe_text(row.get("NetIO", "")), "block_io": _safe_text(row.get("BlockIO", "")),
            "pids": pids,
        }
    return {"containers": [observed.get(name, {"name": name, "status": "unavailable"}) for name in names]}


def _nginx_changes(config):
    if not config.nginx_configs:
        return [], None
    try:
        baseline = json.loads((config.state_dir / "nginx-good.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        baseline = None
    if not isinstance(baseline, list) or any(not isinstance(text, str) for text in baseline):
        baseline = None

    configs = []
    for index, value in enumerate(config.nginx_configs):
        path = config.checked_path(value)
        with path.open("rb") as handle:
            content = handle.read()
            stat = os.fstat(handle.fileno())
        changed = None
        if baseline is not None:
            # 基线由 read_text 写入，比较时沿用它的换行归一化。
            normalized = content.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
            changed = index >= len(baseline) or normalized != baseline[index].encode("utf-8")
        configs.append({
            "path": _safe_text(path.name), "mtime_utc": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat(),
            "size_bytes": stat.st_size, "sha256": hashlib.sha256(content).hexdigest(),
            "changed_from_baseline": changed,
        })
    changed = None if baseline is None else len(configs) != len(baseline) or any(
        row["changed_from_baseline"] for row in configs
    )
    return configs, changed


def inspect_recent_changes(config, target=None):
    names = _allowed_containers(config, target)
    observed = {}
    if names:
        spec = (
            "{{.Name}}\t{{.Config.Image}}\t{{.Image}}\t{{.Created}}\t{{.State.StartedAt}}\t{{.State.FinishedAt}}\t"
            "{{.State.Status}}\t{{.State.ExitCode}}\t{{.State.OOMKilled}}\t{{.RestartCount}}"
        )
        for row in _docker_rows("inspect", "--type", "container", "--format", spec, *names):
            name, image_ref, image_id, created, started, finished, status, code, oom, restarts = row.split("\t")
            name = name.removeprefix("/")
            if name not in names:
                continue
            item = {
                "name": name, "image_ref": _safe_text(image_ref), "image_id": _safe_text(image_id),
                "created_at": _safe_text(created), "started_at": _safe_text(started), "finished_at": _safe_text(finished),
                "status": _safe_text(status), "exit_code": int(code), "oom_killed": oom == "true", "restarts": int(restarts),
            }
            if name in config.stable_images:
                stable = config.stable_images[name]
                item.update(stable_image_ref=_safe_text(stable), matches_stable_ref=image_ref == stable)
            observed[name] = item
    configs, changed = _nginx_changes(config)
    return {
        "containers": [observed.get(name, {"name": name, "status": "missing"}) for name in names],
        "nginx_configs": configs, "nginx_changed_from_baseline": changed,
    }


def _probe_tcp(upstream):
    target, host, port = upstream
    start = time.perf_counter()
    resolved_ip = error_type = error = None
    try:
        with socket.create_connection((host, port), timeout=1.5) as connection:
            resolved_ip = _safe_text(connection.getpeername()[0])
    except OSError as exc:
        if isinstance(exc, socket.gaierror):
            error_type = "dns_error"
        elif isinstance(exc, ConnectionRefusedError):
            error_type = "connection_refused"
        elif isinstance(exc, TimeoutError):
            error_type = "timeout"
        else:
            error_type = "os_error"
        error = _safe_text(exc, 240)
    return {
        "target": _safe_text(target), "host": _safe_text(host), "port": port, "reachable": error_type is None,
        "elapsed_ms": round((time.perf_counter() - start) * 1000, 1), "resolved_ip": resolved_ip,
        "error_type": error_type, "error": error,
    }


def probe_upstream(config, target=None):
    from .topology import topology

    if not config.nginx_configs:
        return {"targets": [], "probe_scope": "node_host"}
    allowed = {}
    for route in topology(config, routes_only=True)["routes"]:
        host, port, upstream = route["host"], route["port"], route["upstream"]
        address = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
        if target is None or target in (upstream, address):
            allowed.setdefault((host, port), (upstream, host, port))
    if target is not None and not allowed:
        raise ValueError("上游目标不在站点拓扑白名单")

    targets = []
    if allowed:
        # 每次只建立 TCP 连接。小批并发使上游超时仍能在 WSS RPC 时限内返回。
        with ThreadPoolExecutor(max_workers=4) as pool:
            targets = list(pool.map(_probe_tcp, list(allowed.values())[:10]))
    return {"targets": targets, "probe_scope": "node_host"}


def execute(config, action, params, approval=None):
    if action == "get_host_metrics":
        return host_metrics()
    if action == "list_containers":
        return {"containers": containers(config)}
    if action == "tail_log":
        return tail(config, params.get("source_id"), params.get("lines", 50))
    if action == "tail_container_logs":
        return tail_container_logs(config, params.get("target"), params.get("lines", 80), params.get("since"),
                                   window=params.get("window"), instance_id=params.get("instance_id"))
    if action == "get_container_stats":
        return get_container_stats(config, params.get("target"))
    if action == "inspect_recent_changes":
        return inspect_recent_changes(config, params.get("target"))
    if action == "probe_upstream":
        return probe_upstream(config, params.get("target"))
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
