"""提取本地允许公开的拓扑和 Nginx 样本统计。"""

import math
import re
from collections import Counter, defaultdict
from urllib.parse import urlsplit

import yaml

from .actions import containers, tail
from .remediation import digest, read_nginx, remember_nginx

_RECORD = re.compile(r"(\S+) \S+ (/\S*) HTTP/(?:1\.[01]|2(?:\.0)?) (\d{3}) elapsed=([\d.]+)s upstream=(.+)")


def topology(config, capture_healthy=False):
    current = read_nginx(config) if config.nginx_configs else []
    if capture_healthy and current:
        remember_nginx(config, current)
    routes = []
    for text in current:
        variables = dict(re.findall(r"\bset\s+(\$\w+)\s+([^;\s]+);", text))
        for match in re.finditer(r"\blocation\s+(/[^\s{]*)\s*{([^{}]*)}", text):
            target = re.search(r"\bproxy_pass\s+([^;\s]+);", match[2])
            if target:
                upstream = urlsplit(variables.get(target[1], target[1]))
                if upstream.scheme in ("http", "https") and upstream.hostname:
                    port = upstream.port
                    routes.append({"path": match[1], "upstream": upstream.hostname + (f":{port}" if port else "")})
    services = {}
    if config.compose_file:
        raw = yaml.safe_load(config.checked_path(config.compose_file).read_text(encoding="utf-8"))
        services = {name: list(value.get("depends_on") or []) for name, value in raw.get("services", {}).items()}
    observed = containers(config)
    return {"state_hash": digest(current), "routes": routes, "compose_services": services, "containers": observed}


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
