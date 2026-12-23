"""指挥台与诊断共用的站点观测。"""

import json
import math
from datetime import datetime, timedelta
from functools import lru_cache
from pathlib import Path
from statistics import mean

from app.db.base import SessionLocal
from app.db.models import SiteObservation, WebsiteProfile, WorkspaceEvent, _now
from app.services.cache import get_cache
from app.services.maintenance_timeline import _utc_event_time, event_at
from app.services.site_reports import SAMPLE_EVENT

WINDOWS = {"30m": 30, "1h": 60, "2h": 120, "24h": 1440, "7d": 10080}


def agent_state(site):
    raw = get_cache().get(f"opspilot:agent:online:{site.id}") if site.agent_token_hash else None
    if site.agent_token_hash:
        return {"online": bool(raw), "provisioned": True,
                "last_heartbeat_at": event_at(None, site.last_heartbeat_at) if site.last_heartbeat_at else None,
                **(json.loads(raw) if raw else {})}
    demo_node = (site.data or {}).get("demo_node")
    if isinstance(demo_node, dict):
        return {
            "online": bool(demo_node.get("online", True)),
            "provisioned": bool(demo_node.get("provisioned", True)),
            "demo": True,
            "last_heartbeat_at": demo_node.get("last_heartbeat_at") or event_at(None, _now()),
            "metrics": demo_node.get("metrics") or {},
            "containers": demo_node.get("containers") or [],
        }
    return {"online": False, "provisioned": False, "last_heartbeat_at": None}


def hot_state(tenant_id, site_id):
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        if not site or site.tenant_id != tenant_id or site.deleted_at:
            return {}
        node = agent_state(site)
        probes = site.data.get("managed_probe_history") or site.data.get("probe_history") or []
        probe = probes[-1] if probes else {}
        return {"wss_online": node["online"], "last_heartbeat_at": node["last_heartbeat_at"],
                "host_metrics": node.get("metrics", {}),
                "containers": [{k: row.get(k) for k in ("name", "status", "oom_killed")}
                               for row in node.get("containers", [])[:8]],
                "http_probe": {key: probe.get(key) for key in ("collected_at", "state", "http_status", "elapsed_ms")},
                "ops_notes": site.data.get("ops_notes", "")}


def query_metric_trend(tenant_id, site_id, window, *, chart=False):
    if window not in WINDOWS:
        return {"status": "invalid_window", "windows": list(WINDOWS)}
    end = _now()
    start = end - timedelta(minutes=WINDOWS[window])
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        if not site or site.tenant_id != tenant_id or site.deleted_at:
            return {"status": "unavailable"}
        host, probes = _trend_samples(db, site, start, end)

    return summarize_trend(start, end, host, probes, chart=chart)


def _trend_samples(db, site, start, end):
    # 读取整个窗口的主机指标，避免连带加载每分钟的容器实例快照。
    fields = ("cpu_pct", "mem_pct", "disk_pct")
    rows = (db.query(SiteObservation.at, *(SiteObservation.data[key].as_float() for key in fields))
            .filter(SiteObservation.site_id == site.id, SiteObservation.kind == "metric",
                    SiteObservation.at >= start, SiteObservation.at <= end)
            .order_by(SiteObservation.at))
    host = [(at, dict(zip(fields, values))) for at, *values in rows]
    probes = (db.query(WorkspaceEvent.created_at, WorkspaceEvent.detail)
              .filter_by(tenant_id=site.tenant_id, user_id=site.user_id,
                         resource_type="site_observation", resource_id=site.id, kind=SAMPLE_EVENT)
              .filter(WorkspaceEvent.created_at >= start, WorkspaceEvent.created_at <= end)
              .order_by(WorkspaceEvent.created_at).all())
    return host, probes


REPLAY_SITE = "visitor-demo-docker-replay"


@lru_cache(maxsize=1)
def docker_replay():
    return json.loads((Path(__file__).resolve().parents[1] / "knowledge" / "docker_replay.json").read_text(encoding="utf-8"))


def replay_trend(window, *, chart=False):
    samples = docker_replay()["observations"]
    if window not in ("30m", "1h", "2h"):
        return {"status": "unavailable", "reason": "实测回放只保留两小时，支持 30m、1h 和 2h"}
    end = datetime.fromisoformat(samples["end"].removesuffix("Z"))
    start = end - timedelta(minutes=WINDOWS[window])

    def points(kind):
        rows = [(datetime.fromisoformat(row["at"].removesuffix("Z")), row) for row in samples[kind]]
        return [(at, row) for at, row in rows if start <= at <= end]

    return {**summarize_trend(start, end, points("host"), points("probes"), chart=chart), "source": "Docker 历史实测回放"}


def summarize_trend(start, end, host, probes, *, chart=False, interval=0):
    series = {}
    for name in ("cpu_pct", "mem_pct", "disk_pct", "elapsed_ms"):
        rows = probes if name == "elapsed_ms" else host
        points = [(at, data[name]) for at, data in rows if isinstance(data.get(name), (int, float))]
        if not points:
            continue
        values = [value for _, value in points]
        jumps = [right - left for left, right in zip(values, values[1:])]
        largest = max(jumps, key=abs) if jumps else None
        series[name] = {"samples": len(values), "first": values[0], "last": values[-1],
                        "mean": round(mean(values), 2), "peak": max(values),
                        "largest_step": round(largest, 2) if largest is not None else None,
                        "first_at": event_at(None, points[0][0]), "last_at": event_at(None, points[-1][0])}
        if chart:
            # 保存每个时间桶的极值，短暂峰值不会因抽样丢失。
            stride = max(1, (len(points) + 39) // 40)
            selected = {0, len(points) - 1}
            if name == "elapsed_ms":
                abnormal = {at for at, data in probes if data.get("state") == "abnormal"}
                selected.update(i for i, (at, _) in enumerate(points) if at in abnormal)
            for left in range(0, len(points), stride):
                bucket = range(left, min(left + stride, len(points)))
                selected.update((min(bucket, key=values.__getitem__), max(bucket, key=values.__getitem__)))
            limit = max(interval, 600 if name == "elapsed_ms" else 180)
            gaps = [(i-1, i) for i in range(1, len(points)) if (points[i][0]-points[i-1][0]).total_seconds() > limit]
            for first, last in gaps:
                selected.update((first, last))
            series[name]["points"] = [[event_at(None, points[i][0]), values[i]] for i in sorted(selected)]
            series[name]["gap_starts"] = [event_at(None, points[i][0]) for _, i in gaps]
            series[name]["peak_at"] = event_at(None, points[values.index(max(values))][0])
    return {"status": "ok" if series else "no_samples", "from": event_at(None, start),
            "until": event_at(None, end), "series": series}


def _pack_panel(title, unit, series_list):
    return {"title": title, "unit": unit, "series": series_list}


DEMO_INTERVALS = {"30m": 30, "1h": 60, "2h": 60, "24h": 300, "7d": 1800}


def _case_window(profile, window):
    rows = profile.get("demo_operations", {}).get("metrics", [])
    probes = profile.get("probe_history", [])
    end = datetime.fromisoformat(rows[-1]["at"].replace("Z", "+00:00")) if rows else _now()
    start = end - timedelta(minutes=WINDOWS[window])
    if not rows or not probes:
        return start, end, [], []
    # 仅用于访客曲线。时间驱动的背景负载保证刷新及切换窗口时同一时刻数值不变。
    interval = DEMO_INTERVALS[window]
    anchors = {_utc_event_time(row["at"]): row for row in rows}
    requests = {_utc_event_time(p["collected_at"]): p for p in probes}
    times = {start + timedelta(seconds=i) for i in range(0, WINDOWS[window] * 60 + 1, interval)}
    times.update(t for t in anchors.keys() | requests.keys() if start <= t <= end)
    cpu0, mem0 = rows[-1]["cpu"], rows[-1]["memory"]
    peak_cpu = max(row["cpu"] for row in rows)
    peak_hour = 20 if "/orders/checkout" in profile["demo_operations"].get("rule", {}).get("path", "") else 11
    baseline = probes[-1]["elapsed_ms"]
    peak = max(p["elapsed_ms"] for p in probes)
    incident = max(requests, key=lambda t: requests[t]["elapsed_ms"])
    host, http = [], []
    for t in sorted(times):
        iso = event_at(None, t)
        age = (end - t).total_seconds() / 60
        hour = (t.hour + 8 + t.minute / 60) % 24
        cycle = math.cos((hour - peak_hour) * math.pi / 12)
        jitter = math.sin(age * 1.37 + cpu0) + 0.6 * math.sin(age * 5.73)
        surge = max(0, 1 - abs((t - incident).total_seconds()) / 900)
        cpu = cpu0 * (0.71 + 0.23 * cycle) + 3.1 * jitter + 0.7 * (peak_cpu - cpu0) * surge
        memory = mem0 - 2 + cycle + (1 - age % 95 / 95) * 2 + 0.22 * jitter + 1.4 * surge
        disk = rows[-1]["disk"] - age / 14400 + 0.28 * (hour / 24) + 0.06 * math.sin(age / 6)
        latency = baseline * (0.85 + cycle * 0.1 + 0.1 * jitter) + (peak - baseline) * surge
        host.append(anchors.get(t) or {"at": iso, "cpu": round(cpu, 1), "memory": round(memory, 1),
                                       "disk": round(disk, 2)})
        http.append(requests.get(t) or {"collected_at": iso, "http_status": 200, "state": "normal",
                                        "elapsed_ms": min(peak, round(latency))})
    return start, end, host, http


def demo_trend(profile, window, *, chart=False):
    if window not in WINDOWS:
        return {"status": "invalid_window", "windows": list(WINDOWS)}
    start, end, rows, probes = _case_window(profile, window)
    host = [(datetime.fromisoformat(r["at"].replace("Z", "+00:00")),
             {"cpu_pct": r["cpu"], "mem_pct": r["memory"], "disk_pct": r["disk"]}) for r in rows]
    samples = [(datetime.fromisoformat(p["collected_at"].replace("Z", "+00:00")), p) for p in probes]
    return {**summarize_trend(start, end, host, samples, chart=chart, interval=DEMO_INTERVALS[window]),
            "source": "模拟业务记录（含演示背景采样）"}


def _demo_metrics_series(site, window):
    start, end, rows, probes = _case_window(site.data, window)
    cpu_pts = [[row["at"], row["cpu"]] for row in rows]
    mem_pts = [[row["at"], row["memory"]] for row in rows]
    disk_pts = [[row["at"], row["disk"]] for row in rows]
    lat_pts = [[row["collected_at"], row["elapsed_ms"]] for row in probes]
    io_pts = [[r["at"], round(6 + r["cpu"] * 0.32 + 3 * math.sin(_utc_event_time(r["at"]).timestamp() / 87), 1)]
              for r in rows]
    anomalies = [{"at":row["collected_at"], "value":row["elapsed_ms"], "label":"HTTP "+str(row["http_status"])}
                 for row in probes if row["http_status"] >= 400]
    return {
        "site_id": site.id, "range": window, "source": "demo", "demo": True,
        "from": event_at(None, start), "until": event_at(None, end),
        "panels": {
            "cpu": _pack_panel("CPU", "%", [{"name": "CPU使用率 (%)", "color": "#5b5ce6", "points": cpu_pts}]),
            "memory": _pack_panel("内存", "%", [{"name": "内存使用率 (%)", "color": "#5b5ce6", "points": mem_pts}]),
            "latency": _pack_panel("HTTP 探针延迟", "ms", [
                {"name": "总响应耗时 (ms)", "color": "#5b5ce6", "points": lat_pts, "anomalies": anomalies},
            ]),
            "disk": _pack_panel("系统盘与 I/O", "% / Count/s", [
                {"name": "磁盘使用率 (%)", "unit": "%", "color": "#5b5ce6", "points": disk_pts},
                {"name": "读写活跃度 (Count/s)", "unit": "Count/s", "color": "#14b8a6", "points": io_pts},
            ]),
        },
    }


def _replay_metrics_series(site_id, window):
    record = docker_replay()
    samples = record["observations"]
    end = datetime.fromisoformat(samples["end"].removesuffix("Z"))
    if WINDOWS[window] > 120:
        window = "2h"
    minutes = WINDOWS[window]
    start = end - timedelta(minutes=minutes)
    host_rows = [row for row in samples["host"] if start <= datetime.fromisoformat(row["at"].removesuffix("Z")) <= end]
    probe_rows = [row for row in samples["probes"] if start <= datetime.fromisoformat(row["at"].removesuffix("Z")) <= end]
    incident_at = record["incident"]["opened"]
    incident_dt = datetime.fromisoformat(incident_at.removesuffix("Z"))
    anomalies = ([{"at": incident_at, "value": 19.0, "label": "HTTP 503 (已受控自愈)"}]
                 if start <= incident_dt <= end else [])
    cpu_pts = [[r["at"], r["cpu_pct"]] for r in host_rows if isinstance(r.get("cpu_pct"), (int, float))]
    mem_pts = [[r["at"], r["mem_pct"]] for r in host_rows if isinstance(r.get("mem_pct"), (int, float))]
    disk_pts = [[r["at"], r["disk_pct"]] for r in host_rows if isinstance(r.get("disk_pct"), (int, float))]
    lat_pts = [[r["at"], r["elapsed_ms"]] for r in probe_rows if isinstance(r.get("elapsed_ms"), (int, float))]
    if anomalies:
        lat_pts = sorted([*lat_pts, [incident_at, 19.0]], key=lambda pair: pair[0])
    return {
        "site_id": site_id, "range": window, "source": "replay", "demo": True,
        "from": event_at(None, start), "until": event_at(None, end),
        "panels": {
            "cpu": _pack_panel("CPU", "%", [{"name": "CPU使用率 (%)", "color": "#5b5ce6", "points": cpu_pts}]),
            "memory": _pack_panel("内存", "%", [{"name": "内存使用率 (%)", "color": "#5b5ce6", "points": mem_pts}]),
            "latency": _pack_panel("HTTP 探针延迟", "ms", [
                {"name": "定时探针耗时 (ms)", "color": "#14b8a6", "points": lat_pts, "anomalies": anomalies},
            ]),
            "disk": _pack_panel("系统盘", "%", [{"name": "磁盘使用率 (%)", "color": "#5b5ce6", "points": disk_pts}]),
        },
    }


def site_metrics_series(db, site, window="1h"):
    if window not in WINDOWS:
        window = "1h"
    if site.id == REPLAY_SITE and not site.agent_token_hash:
        return _replay_metrics_series(site.id, window)
    if not site.agent_token_hash and isinstance((site.data or {}).get("demo_node"), dict):
        return _demo_metrics_series(site, window)

    end = _now()
    start = end - timedelta(minutes=WINDOWS[window])
    host, probes = _trend_samples(db, site, start, end)
    series = summarize_trend(start, end, host, probes, chart=True)["series"]
    cpu_pts = series.get("cpu_pct", {}).get("points", [])
    mem_pts = series.get("mem_pct", {}).get("points", [])
    disk_pts = series.get("disk_pct", {}).get("points", [])
    lat_pts = series.get("elapsed_ms", {}).get("points", [])
    anomalies = [
        {"at": event_at(None, at), "value": detail["elapsed_ms"], "label": f"HTTP {detail.get('http_status') or '异常'}"}
        for at, detail in probes
        if detail.get("state") == "abnormal" and isinstance(detail.get("elapsed_ms"), (int, float))
    ]

    if not lat_pts:
        raw_probes = (site.data or {}).get("managed_probe_history") or (site.data or {}).get("probe_history") or []
        recent = [p for p in raw_probes if isinstance(p.get("elapsed_ms"), (int, float))
                  and (stamp := _utc_event_time(p.get("collected_at")))
                  and start <= stamp.replace(tzinfo=None) <= end][-40:]
        lat_pts = [[p["collected_at"], p["elapsed_ms"]] for p in recent]
        anomalies = [
            {"at": p["collected_at"], "value": p["elapsed_ms"], "label": f"HTTP {p.get('http_status') or '异常'}"}
            for p in recent if p.get("state") == "abnormal"
        ]

    node = agent_state(site)
    if node.get("online") and isinstance(node.get("metrics"), dict):
        now_iso = node.get("last_heartbeat_at") or event_at(None, end)
        m = node["metrics"]
        if not cpu_pts and isinstance(m.get("cpu_pct"), (int, float)):
            cpu_pts = [[now_iso, m["cpu_pct"]]]
        if not mem_pts and isinstance(m.get("mem_pct"), (int, float)):
            mem_pts = [[now_iso, m["mem_pct"]]]
        if not disk_pts and isinstance(m.get("disk_pct"), (int, float)):
            disk_pts = [[now_iso, m["disk_pct"]]]

    def stats(key):
        row = series.get(key, {})
        return {name: row[name] for name in ("mean", "samples", "gap_starts") if name in row}

    return {
        "site_id": site.id, "range": window, "source": "live", "demo": False,
        "from": event_at(None, start), "until": event_at(None, end),
        "panels": {
            "cpu": _pack_panel("CPU", "%", [{"name": "CPU使用率 (%)", "color": "#5b5ce6", "points": cpu_pts,
                                             **stats("cpu_pct")}]),
            "memory": _pack_panel("内存", "%", [{"name": "内存使用率 (%)", "color": "#5b5ce6", "points": mem_pts,
                                                **stats("mem_pct")}]),
            "latency": _pack_panel("HTTP 探针延迟", "ms", [
                {"name": "探针响应耗时 (ms)", "color": "#14b8a6", "points": lat_pts, "anomalies": anomalies,
                 **stats("elapsed_ms")},
            ]),
            "disk": _pack_panel("系统盘", "%", [{"name": "磁盘使用率 (%)", "color": "#5b5ce6", "points": disk_pts,
                                               **stats("disk_pct")}]),
        },
    }
