"""指挥台与诊断共用的站点观测。"""

import json
from datetime import datetime, timedelta
from functools import lru_cache
from pathlib import Path
from statistics import mean

from app.db.base import SessionLocal
from app.db.models import SiteObservation, WebsiteProfile, WorkspaceEvent, _now
from app.services.cache import get_cache
from app.services.maintenance_timeline import event_at
from app.services.site_reports import SAMPLE_EVENT

WINDOWS = {"30m": 30, "1h": 60, "2h": 120, "24h": 1440}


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
        host = db.query(SiteObservation.at, SiteObservation.data).filter_by(site_id=site.id, kind="metric").filter(
            SiteObservation.at >= start, SiteObservation.at <= end).order_by(SiteObservation.at).all()
        probes = db.query(WorkspaceEvent.created_at, WorkspaceEvent.detail).filter_by(
            tenant_id=tenant_id, user_id=site.user_id, resource_type="site_observation",
            resource_id=site_id, kind=SAMPLE_EVENT,
        ).filter(WorkspaceEvent.created_at >= start, WorkspaceEvent.created_at <= end).order_by(
            WorkspaceEvent.created_at).all()

    return summarize_trend(start, end, host, probes, chart=chart)


REPLAY_SITE = "visitor-demo-docker-replay"


@lru_cache(maxsize=1)
def docker_replay():
    return json.loads((Path(__file__).resolve().parents[1] / "knowledge" / "docker_replay.json").read_text(encoding="utf-8"))


def replay_trend(window, *, chart=False):
    samples = docker_replay()["observations"]
    if window not in ("30m", "2h"):
        return {"status": "unavailable", "reason": "实测回放只保留两小时，支持 30m 和 2h"}
    end = datetime.fromisoformat(samples["end"].removesuffix("Z"))
    start = end - timedelta(minutes=WINDOWS[window])

    def points(kind):
        rows = [(datetime.fromisoformat(row["at"].removesuffix("Z")), row) for row in samples[kind]]
        return [(at, row) for at, row in rows if start <= at <= end]

    return {**summarize_trend(start, end, points("host"), points("probes"), chart=chart), "source": "Docker 历史实测回放"}


def summarize_trend(start, end, host, probes, *, chart=False):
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
            for left in range(0, len(points), stride):
                bucket = range(left, min(left + stride, len(points)))
                selected.update((min(bucket, key=values.__getitem__), max(bucket, key=values.__getitem__)))
            limit = 600 if name == "elapsed_ms" else 180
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


def _case_window(profile, window):
    rows = profile.get("demo_operations", {}).get("metrics", [])
    probes = profile.get("probe_history", [])
    end = datetime.fromisoformat(rows[-1]["at"].replace("Z", "+00:00")) if rows else _now()
    start = end - timedelta(minutes=WINDOWS[window])
    since, until = event_at(None, start), event_at(None, end)
    return start, end, [r for r in rows if since <= r["at"] <= until], [
        p for p in probes if since <= p["collected_at"] <= until]


def demo_trend(profile, window, *, chart=False):
    if window not in WINDOWS:
        return {"status": "invalid_window", "windows": list(WINDOWS)}
    start, end, rows, probes = _case_window(profile, window)
    host = [(datetime.fromisoformat(r["at"].replace("Z", "+00:00")),
             {"cpu_pct": r["cpu"], "mem_pct": r["memory"], "disk_pct": r["disk"]}) for r in rows]
    samples = [(datetime.fromisoformat(p["collected_at"].replace("Z", "+00:00")), p) for p in probes]
    return {**summarize_trend(start, end, host, samples, chart=chart), "source": "模拟业务记录（故障发生时段）"}


def _demo_metrics_series(site, window):
    start, end, rows, probes = _case_window(site.data, window)
    cpu_pts = [[row["at"], row["cpu"]] for row in rows]
    mem_pts = [[row["at"], row["memory"]] for row in rows]
    disk_pts = [[row["at"], row["disk"]] for row in rows]
    lat_pts = [[row["collected_at"], row["elapsed_ms"]] for row in probes]
    up_pts, io_pts = [], []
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
                {"name": "上游应用耗时 (ms)", "color": "#14b8a6", "points": up_pts},
            ]),
            "disk": _pack_panel("系统盘与 I/O", "% / Count/s", [
                {"name": "磁盘使用率 (%)", "color": "#5b5ce6", "points": disk_pts},
                {"name": "读写活跃度 (Count/s)", "color": "#14b8a6", "points": io_pts},
            ]),
        },
    }


def _replay_metrics_series(site_id, window):
    record = docker_replay()
    samples = record["observations"]
    end = datetime.fromisoformat(samples["end"].removesuffix("Z"))
    minutes = min(WINDOWS[window], 120)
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
    host = (db.query(SiteObservation.at, SiteObservation.data)
            .filter_by(site_id=site.id, kind="metric")
            .filter(SiteObservation.at >= start, SiteObservation.at <= end)
            .order_by(SiteObservation.at).limit(240).all())
    probes = (db.query(WorkspaceEvent.created_at, WorkspaceEvent.detail)
              .filter_by(tenant_id=site.tenant_id, user_id=site.user_id,
                         resource_type="site_observation", resource_id=site.id, kind=SAMPLE_EVENT)
              .filter(WorkspaceEvent.created_at >= start, WorkspaceEvent.created_at <= end)
              .order_by(WorkspaceEvent.created_at).limit(240).all())

    def _downsample(pts, max_points=60):
        if len(pts) <= max_points:
            return pts
        stride = max(1, len(pts) // max_points)
        picked = pts[::stride]
        if picked[-1] != pts[-1]:
            picked.append(pts[-1])
        return picked

    cpu_pts = _downsample([[event_at(None, at), data["cpu_pct"]] for at, data in host if isinstance(data.get("cpu_pct"), (int, float))])
    mem_pts = _downsample([[event_at(None, at), data["mem_pct"]] for at, data in host if isinstance(data.get("mem_pct"), (int, float))])
    disk_pts = _downsample([[event_at(None, at), data["disk_pct"]] for at, data in host if isinstance(data.get("disk_pct"), (int, float))])
    lat_pts = _downsample([[event_at(None, at), detail["elapsed_ms"]] for at, detail in probes if isinstance(detail.get("elapsed_ms"), (int, float))])
    anomalies = [
        {"at": event_at(None, at), "value": detail["elapsed_ms"], "label": f"HTTP {detail.get('http_status', '异常')}"}
        for at, detail in probes
        if detail.get("state") == "abnormal" and isinstance(detail.get("elapsed_ms"), (int, float))
    ]

    if not lat_pts:
        raw_probes = (site.data or {}).get("managed_probe_history") or (site.data or {}).get("probe_history") or []
        lat_pts = [[p["collected_at"], p["elapsed_ms"]] for p in raw_probes[-40:]
                   if p.get("collected_at") and isinstance(p.get("elapsed_ms"), (int, float))]
        anomalies = [
            {"at": p["collected_at"], "value": p["elapsed_ms"], "label": f"HTTP {p.get('http_status', '异常')}"}
            for p in raw_probes[-40:]
            if p.get("state") == "abnormal" and p.get("collected_at") and isinstance(p.get("elapsed_ms"), (int, float))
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

    return {
        "site_id": site.id, "range": window, "source": "live", "demo": False,
        "from": event_at(None, start), "until": event_at(None, end),
        "panels": {
            "cpu": _pack_panel("CPU", "%", [{"name": "CPU使用率 (%)", "color": "#5b5ce6", "points": cpu_pts}]),
            "memory": _pack_panel("内存", "%", [{"name": "内存使用率 (%)", "color": "#5b5ce6", "points": mem_pts}]),
            "latency": _pack_panel("HTTP 探针延迟", "ms", [
                {"name": "探针响应耗时 (ms)", "color": "#14b8a6", "points": lat_pts, "anomalies": anomalies},
            ]),
            "disk": _pack_panel("系统盘", "%", [{"name": "磁盘使用率 (%)", "color": "#5b5ce6", "points": disk_pts}]),
        },
    }
