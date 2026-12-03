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

WINDOWS = {"30m": 30, "2h": 120, "24h": 1440}


def agent_state(site):
    raw = get_cache().get(f"opspilot:agent:online:{site.id}") if site.agent_token_hash else None
    return {"online": bool(raw), "provisioned": bool(site.agent_token_hash),
            "last_heartbeat_at": event_at(None, site.last_heartbeat_at) if site.last_heartbeat_at else None,
            **(json.loads(raw) if raw else {})}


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
