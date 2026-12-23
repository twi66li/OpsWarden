"""提取本地允许公开的拓扑和 Nginx 样本统计。"""

import json
import math
import re
import subprocess
from collections import Counter, defaultdict
from urllib.parse import urlsplit

import yaml

from .actions import command, containers, tail
from .remediation import digest, read_nginx, remember_nginx

_RECORD = re.compile(r"(\S+) \S+ (/\S*) HTTP/(?:1\.[01]|2(?:\.0)?) (\d{3}) elapsed=([\d.]+)s upstream=(.+?)(?: upstream_addr=.*)?")


def topology(config, capture_healthy=False, *, routes_only=False):
    if routes_only:
        current = [config.checked_path(path).read_text(encoding="utf-8") for path in config.nginx_configs]
    else:
        current = read_nginx(config) if config.nginx_configs else []
    if capture_healthy and current and not routes_only:
        remember_nginx(config, current)
    routes = []
    for text in current:
        text = re.sub(r"#[^\n]*", "", text)
        variables = dict(re.findall(r"\bset\s+(\$\w+)\s+([^;\s]+);", text))
        for match in re.finditer(r"\blocation\s+(/[^\s{]*)\s*{([^{}]*)}", text):
            target = re.search(r"(?:^|;)\s*proxy_pass\s+([^;\s]+);", match[2])
            if not target:
                continue
            try:
                upstream = urlsplit(variables.get(target[1], target[1]))
                port = upstream.port
            except ValueError:
                continue
            host = upstream.hostname
            if (upstream.scheme not in ("http", "https") or not host or "$" in host or port == 0
                    or upstream.netloc.startswith("unix:") or upstream.username is not None):
                continue
            label = f"[{host}]" if routes_only and ":" in host else host
            route = {"path": match[1], "upstream": label + (f":{port}" if port is not None else "")}
            if routes_only:
                route.update(host=host, port=port or (443 if upstream.scheme == "https" else 80))
            routes.append(route)
    if routes_only:
        return {"routes": routes}
    services = {}
    if config.compose_file:
        raw = yaml.safe_load(config.checked_path(config.compose_file).read_text(encoding="utf-8"))
        services = {name: list(value.get("depends_on") or []) for name, value in raw.get("services", {}).items()}
    observed = containers(config)
    return {"state_hash": digest(current), "routes": routes, "compose_services": services, "containers": observed}


def route_runtime(config, path):
    """仅关联与网关同网络且 DNS 名称匹配的白名单容器。"""
    text = re.sub(r"#[^\n]*", "", "\n".join(read_nginx(config)))
    text = re.sub(r"\blocation\s+@\w+\s*\{\s*return\s+\d{3};\s*\}", "", text)
    if (len(re.findall(r"\bserver\s*\{", text)) != 1
            or re.search(r"\b(?:include|rewrite|try_files)\s|\blocation\s+(?!/)", text)):
        return {}
    routes = topology(config)["routes"]
    locations = re.findall(r"\blocation\s+(/[^\s{]*)\s*\{", text)
    if any(path.startswith(loc) and not any(r["path"] == loc for r in routes) for loc in locations):
        return {}
    matches = [r for r in routes if path.startswith(r["path"])]
    if not matches or not config.nginx_container:
        return {}
    longest = max(len(r["path"]) for r in matches)
    upstreams = {r["upstream"].split(":")[0] for r in matches if len(r["path"]) == longest}
    if len(upstreams) != 1:
        return {}
    upstream = upstreams.pop()
    spec = "{{.Name}}\t{{json .NetworkSettings.Networks}}\t{{.Created}}"
    rows = command("docker", "inspect", "--type", "container", "--format", spec, *config.containers).splitlines()
    info = {}
    for row in rows:
        name, networks, created = row.split("\t")
        info[name.lstrip("/")] = (json.loads(networks), created)
    gateway = info[config.nginx_container][0]
    targets = [name for name, (nets, _) in info.items() if any(
        name == upstream or upstream in (nets[net].get("Aliases") or [])
        for net in gateway.keys() & nets.keys())]
    if len(targets) != 1:
        return {}
    from .remediation import state

    target = targets[0]
    result = state(config, "restart_container", {"target": target})
    facts = {"target": target, "upstream": upstream, "path": path, "created_at": info[target][1],
             "status": result["container"]["status"], "image": result["container"]["image"],
             "instance_id": result["container"]["identity"], "image_id": result["container"]["image"],
             "restart_hash": result["state_hash"]}
    if config.compose_file and target in config.stable_images:
        try:
            rollback = state(config, "rollback_container", {"target": target})
        except subprocess.CalledProcessError:
            return facts
        facts.update(stable_image=rollback["stable_image"], rollback_hash=rollback["state_hash"])
    return facts


def _quantile(samples, q):
    if not samples:
        return None
    return round(sorted(samples)[math.ceil(len(samples) * q) - 1], 3)


def slow_summary(config, source_id="nginx_access"):
    text = tail(config, source_id, 200)["text"]
    statuses, durations, rows, times = Counter(), [], defaultdict(list), []
    for line in text.splitlines():
        match = _RECORD.fullmatch(line)
        if not match:
            continue
        elapsed = float(match[4])
        values = [float(value) for value in re.findall(r"\d+(?:\.\d+)?", match[5])]
        upstream = sum(values) if values else None
        statuses[match[3]] += 1
        durations.append(elapsed)
        times.append(match[1])
        rows[match[2]].append((elapsed, upstream))
    routes = []
    for path, values in rows.items():
        upstream = [(elapsed, duration) for elapsed, duration in values if duration is not None]
        overall = sum(elapsed for elapsed, _ in upstream)
        routes.append({"path": path, "samples": len(values), "p95_seconds": _quantile([v[0] for v in values], .95),
                       "upstream_fraction": round(sum(value[1] for value in upstream) / overall, 3) if overall else None})
    return {"samples": len(durations), "status_codes": dict(statuses), "p95_seconds": _quantile(durations, .95),
            "p99_seconds": _quantile(durations, .99), "from": times[0] if times else None,
            "until": times[-1] if times else None,
            "slow_routes": sorted(routes, key=lambda route: -route["p95_seconds"])[:10]}
