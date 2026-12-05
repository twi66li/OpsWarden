"""记录本次故障附近的脱敏证据与采集缺口。"""

import asyncio
import re
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

from app.auth.deps import USER_ROLE, AuthUser
from app.db.base import SessionLocal
from app.db.models import Incident, IncidentEvidence, SiteObservation, WebsiteProfile, _now
from app.executor import NodeUnavailable
from app.executor.wss import executor
from app.services.maintenance_timeline import _utc_event_time, event_at
from app.services.managed_activity import events
from app.services.site_history import query
from app.services.support_evidence import redact

SOURCES = ("nginx_access", "nginx_error")
ACCESS_TIME = re.compile(r"\[(\d{2}/[A-Za-z]{3}/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4})\]")
ERROR_TIME = re.compile(r"^\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}")
ISO_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})")


def _log_time(line, local_zone=None):
    access = ACCESS_TIME.search(line)
    error = ERROR_TIME.match(line)
    stamp = ISO_TIME.match(line)
    try:
        if access:
            return datetime.strptime(access[1], "%d/%b/%Y:%H:%M:%S %z")
        if error and local_zone:
            return datetime.strptime(error[0], "%Y/%m/%d %H:%M:%S").replace(tzinfo=local_zone)
        if stamp:
            return _utc_event_time(stamp[0])
    except ValueError:
        pass
    return None


def window_logs(source, result, start, end, zone=None):
    if result is None:
        return {"source": source, "status": "unavailable", "reason": "Agent 未能读取该日志源", "lines": []}
    lines = []
    unparsed = 0
    for line in result.get("text", "").splitlines():
        at = _log_time(line, zone)
        if at is None:
            unparsed += 1
        elif start <= at <= end:
            lines.append({"at": event_at(at, at), "text": redact(line[:1000])["text"]})
    status = "available" if lines else "unconfirmed" if unparsed else "empty"
    reason = f"有 {unparsed} 行无法确定发生时间" if unparsed else ""
    if not lines and not unparsed:
        reason = "最近读取的日志中没有该时间窗的记录"
    return {"source": source, "status": status, "reason": reason, "lines": lines[-20:]}


def _snapshot_source(incident_id):
    with SessionLocal() as db:
        incident = db.get(Incident, incident_id)
        if incident is None or db.get(IncidentEvidence, incident_id):
            return None
        site = db.get(WebsiteProfile, incident.site_id)
        return incident.tenant_id, site.id, incident.opened_at, incident.data.get("rule_result"), incident.data.get("skill")


def _save(incident_id, start, end, logs, captured, runtime=None):
    with SessionLocal() as db:
        incident = db.get(Incident, incident_id, with_for_update=True)
        if db.get(IncidentEvidence, incident_id):
            return
        site = db.get(WebsiteProfile, incident.site_id)
        if site is None or site.deleted_at:
            return
        owner = AuthUser(site.user_id, "", site.tenant_id, USER_ROLE)
        timeline = events(db, owner, site.id, 1, "", "", now=end, since=start)
        samples = []
        probe_values = [incident.data.get("opening_probe") or incident.data.get("probe") or {},
                        *site.data.get("managed_probe_history", [])]
        seen = set()
        for point in probe_values:
            at = _utc_event_time(point.get("collected_at"))
            if at and start <= at <= end and at not in seen:
                seen.add(at)
                samples.append({key: point[key] for key in ("collected_at", "state", "http_status", "elapsed_ms", "timed_out")
                                if key in point})
        samples.sort(key=lambda row: _utc_event_time(row["collected_at"]))
        db.add(IncidentEvidence(incident_id=incident_id, data={
            **timeline, "captured_at": event_at(None, captured), "opened_at": event_at(None, incident.opened_at),
            "site_id": site.id, "incident_id": incident.id, "probes": samples[-20:], "logs": logs,
            **({"route_runtime": runtime} if runtime else {}),
            **({"rule": incident.data["rule_result"]} if incident.data.get("rule_result") else {}),
        }))
        db.commit()


def _rule_logs(site_id, start, end, path):
    with SessionLocal() as db:
        base = query(db, site_id, start.replace(tzinfo=None), end.replace(tzinfo=None))
        log_query = base.filter(SiteObservation.kind == "log")
        if path:
            log_query = log_query.filter((SiteObservation.path == path) | (SiteObservation.path == ""))
        rows = log_query.order_by(SiteObservation.at.desc()).limit(100).all()
        sources = {}
        for row in reversed(rows):
            sources.setdefault(row.source, []).append({"at": event_at(None, row.at), "text": row.text})
        gaps = base.filter(SiteObservation.kind == "gap").limit(10).all()
        reasons = {row.source: row.text for row in gaps}
        return [{
            "source": name, "status": "available" if sources.get(name) else "unconfirmed",
            "reason": reasons.get(name, ""), "lines": sources.get(name, [])[-20:],
        } for name in sorted(sources.keys() | reasons.keys())]


async def capture(incident_id):
    source = await asyncio.to_thread(_snapshot_source, incident_id)
    if not source:
        return
    tenant_id, site_id, opened, rule, skill = source
    opened = _utc_event_time(opened)
    start = opened - timedelta(minutes=10)
    captured = _now()
    end = min(_utc_event_time(captured), opened + timedelta(minutes=5))
    if rule:
        start, end = _utc_event_time(rule["from"]), _utc_event_time(rule["until"])
        logs = await asyncio.to_thread(_rule_logs, site_id, start, end, rule["path"])
        runtime = None
        if not skill and rule.get("path") and rule.get("metric") == "http_5xx":
            try:
                runtime = await executor.execute_readonly(tenant_id, site_id, "inspect_site_topology",
                                                          {"route_path": rule["path"]})
            except (NodeUnavailable, TimeoutError):
                pass
        await asyncio.to_thread(_save, incident_id, start, end, logs, captured, runtime)
        return

    async def collect(name):
        try:
            return await executor.execute_readonly(tenant_id, site_id, "tail_log", {"source_id": name, "lines": 200})
        except (NodeUnavailable, TimeoutError):
            return None

    access, error = await asyncio.gather(*(collect(name) for name in SOURCES))
    timestamps = [_log_time(line) for line in (access or {}).get("text", "").splitlines()]
    # 两类 Nginx 日志来自同一站点；只有访问日志提供了唯一偏移时才定位无偏移的错误日志。
    offsets = {stamp.utcoffset() for stamp in timestamps if stamp}
    zone = timezone(next(iter(offsets))) if len(offsets) == 1 else None
    logs = [window_logs("nginx_access", access, start, end), window_logs("nginx_error", error, start, end, zone)]
    await asyncio.to_thread(_save, incident_id, start, end, logs, captured)


def get_snapshot(db, incident_id, site_id=None, *, guest=False):
    snapshot = db.get(IncidentEvidence, incident_id)
    if snapshot is None or (site_id and snapshot.data.get("site_id") != site_id):
        raise HTTPException(404, "故障证据尚未采集")
    if guest and snapshot.data.get("demo") is not True:
        return {**snapshot.data, "logs": [
            {"source": name, "status": "unavailable", "reason": "访客仅可查看演示日志", "lines": []} for name in SOURCES
        ]}
    return snapshot.data


def case_evidence(snapshot):
    result = []
    if (runtime := snapshot.get("route_runtime")) and runtime.get("target"):
        facts = "\n".join(f"{key}={runtime[key]}" for key in
                          ("path", "upstream", "target", "status", "image", "created_at", "stable_image") if key in runtime)
        result.append({"id": "route-runtime", "kind": "initial", "source_kind": "site_event", "label": "业务路由与运行版本",
                       "text": facts, "collected_at": snapshot["captured_at"]})
    if rule := snapshot.get("rule"):
        result.append({"id": "rule-window", "kind": "initial", "source_kind": "site_event", "label": "告警规则观测",
                       "text": f"{rule['metric']} = {rule['value']}，{rule['samples']} 条样本",
                       "collected_at": rule["until"]})
    for index, point in enumerate(snapshot["probes"], 1):
        status = f"HTTP/1.1 {point['http_status']}" if point.get("http_status") else point.get("state", "unknown")
        result.append({"id": f"probe-{index}", "kind": "initial", "source_kind": "managed_http_probe",
                       "label": "纳管站点外部探针", "text": f"{point['collected_at']} {status}",
                       "collected_at": point["collected_at"]})
    for log in snapshot["logs"]:
        if not log["lines"]:
            continue
        result.append({"id": log["source"], "kind": "initial", "source_kind": "remote_agent_log",
                       "label": log["source"], "text": "\n".join(line["text"] for line in log["lines"]),
                       "collected_at": log["lines"][0]["at"]})
    for event in snapshot["items"][-10:]:
        result.append({"id": event["id"], "kind": "initial", "source_kind": "site_event",
                       "label": event["title"], "text": f"{event['at']} {event['title']} {event['detail']}",
                       "collected_at": event["at"]})
    return result
