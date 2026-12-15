"""记录本次故障附近的脱敏证据与采集缺口。"""

import asyncio
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from fastapi import HTTPException

from app.auth.deps import USER_ROLE, AuthUser
from app.db.base import SessionLocal
from app.db.models import Incident, IncidentEvidence, SiteObservation, WebsiteProfile, _now
from app.executor import NodeUnavailable
from app.executor.wss import executor
from app.services.http_incident_evidence import (
    HTTP_CODES,
    coverage,
    gateway_has_502_or_504,
    legacy_http_scope,
    prepare_http_evidence,
)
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


def window_logs(source, result, start, end, zone=None, *, limit=20):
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
    return {"source": source, "status": status, "reason": reason, "lines": lines[-limit:]}


def _snapshot_source(incident_id):
    with SessionLocal() as db:
        incident = db.get(Incident, incident_id)
        if incident is None or db.get(IncidentEvidence, incident_id):
            return None
        site = db.get(WebsiteProfile, incident.site_id)
        return incident.tenant_id, site.id, incident.opened_at, incident.status, incident.data


def _save(incident_id, start, end, logs, captured, *, approval_precheck=None, http_evidence=None):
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
            **({"approval_precheck": approval_precheck} if approval_precheck else {}),
            **({"http_evidence": http_evidence} if http_evidence else {}),
            **({"rule": incident.data["rule_result"]} if incident.data.get("rule_result") else {}),
        }))
        db.commit()


def _rule_logs(site_id, start, end, path, *, gateway_only=False):
    with SessionLocal() as db:
        base = query(db, site_id, start.replace(tzinfo=None), end.replace(tzinfo=None))
        if gateway_only:
            base = base.filter_by(source="nginx_access")
        log_query = base.filter(SiteObservation.kind == "log")
        if path:
            log_query = log_query.filter((SiteObservation.path == path) | (SiteObservation.path == ""))
        limit = 200 if gateway_only else 100
        rows = log_query.order_by(SiteObservation.at.desc()).limit(limit).all()
        sources = {}
        for row in reversed(rows):
            sources.setdefault(row.source, []).append({"at": event_at(None, row.at), "text": row.text})
        gaps = base.filter(SiteObservation.kind == "gap").limit(10).all()
        reasons = {row.source: row.text for row in gaps}
        if gateway_only and len(rows) == limit:
            reasons["nginx_access"] = "；".join(filter(None, (
                reasons.get("nginx_access"), "窗口内网关历史只取最近 200 条样本",
            )))
        return [{
            "source": name, "status": "available" if sources.get(name) else "unconfirmed",
            "reason": reasons.get(name, ""), "lines": sources.get(name, [])[-(limit if gateway_only else 20):],
        } for name in sorted(sources.keys() | reasons.keys())]


async def _read(tenant_id, site_id, name, params):
    try:
        return await executor.execute_readonly(tenant_id, site_id, name, params)
    except (NodeUnavailable, TimeoutError):
        return None


async def _capture_http(tenant_id, site_id, path, start, end, history=None):
    if history is None:
        history = await asyncio.to_thread(_rule_logs, site_id, start, end, path, gateway_only=True)
    access = history[0] if history else {}
    if not access.get("lines"):
        result = await _read(tenant_id, site_id, "tail_log", {"source_id": "nginx_access", "lines": 200})
        reason = "仅从 Agent 返回的最近日志回查，较早记录可能未保留" if result else "Agent 未能读取网关日志"
        access = {"lines": [{"text": redact(line[:2048])["text"]} for line in (result or {}).get("text", "").splitlines()],
                  "reason": "；".join(filter(None, (access.get("reason"), reason)))}

    scope, lines = await asyncio.to_thread(prepare_http_evidence, site_id, path, start, end, access)
    instance = scope["instance"]
    app = {"lines": [], "reason": "网关告警未能关联到唯一容器实例"}
    if instance:
        result = await _read(tenant_id, site_id, "tail_container_logs", {
            "target": instance["name"], "window": scope["window"], "instance_id": instance["instance_id"], "lines": 200,
        })
        if result and (result.get("instance_id"), result.get("image_id")) == (instance["instance_id"], instance["image_id"]):
            app = window_logs("application", result, start, end, limit=200)
            created = _utc_event_time(instance["created_at"])
            app["lines"] = [line for line in app["lines"] if created <= _utc_event_time(line["at"]) < end]
            if result.get("truncated") or result.get("lines", 0) >= 200:
                app["reason"] = "；".join(filter(None, (app["reason"], "达到容器日志行数或长度上限，较早日志可能未返回")))
        else:
            app["reason"] = "未读取到告警实例的日志，实例可能已被替换或旧版 Agent 未返回实例标记"
    scope["application"] = coverage(
        app["lines"], scope["window"], instance, [app["reason"]] if app["reason"] else [],
    )
    logs = []
    for category, source, entries in (
        ("gateway", "nginx_access", lines), ("application", "application", app["lines"][-20:]),
    ):
        section = scope[category]
        logs.append({**section, "source": source, "status": "available" if entries else "unavailable",
                     "reason": "；".join(section["gaps"]), "lines": entries})
    return scope, logs


async def capture(incident_id):
    source = await asyncio.to_thread(_snapshot_source, incident_id)
    if not source:
        return
    tenant_id, site_id, opened, status, data = source
    rule = data.get("rule_result")
    probe = data.get("opening_probe") or data.get("probe", {})
    opened = _utc_event_time(opened)
    start = opened - timedelta(minutes=10)
    captured = _now()
    end = min(_utc_event_time(captured), opened + timedelta(minutes=5))
    if rule:
        start, end = _utc_event_time(rule["from"]), _utc_event_time(rule["until"])
    path = (rule or {}).get("path") or data.get("endpoint") or (
        (urlsplit(probe["source_url"]).path or "/") if probe.get("source_url") else ""
    )
    metric = (rule or {}).get("metric")
    http_alert = metric == "http_5xx" or (not metric and probe.get("http_status") in HTTP_CODES)
    history = None
    if metric == "latency_p95" and path:
        history = await asyncio.to_thread(_rule_logs, site_id, start, end, path, gateway_only=True)
        http_alert = gateway_has_502_or_504(history, path, start, end)
    if http_alert:
        if not rule:
            end = opened
        scope, logs = await _capture_http(tenant_id, site_id, path, start, end, history)
        approval_precheck = None
        if status == "open" and rule and not data.get("skill") and (instance := scope["instance"]) and path:
            current = await _read(tenant_id, site_id, "inspect_site_topology", {"route_path": path})
            latest = scope["containers"]["states"][-1]
            if current and (current.get("instance_id"), current.get("image_id"), current.get("status"), current.get("target")) == (
                instance["instance_id"], instance["image_id"], latest["status"], instance["name"],
            ):
                # 审批复核的当前状态只供审批使用。
                approval_precheck = current
        await asyncio.to_thread(
            _save, incident_id, start, end, logs, captured, approval_precheck=approval_precheck, http_evidence=scope,
        )
        return
    if rule:
        logs = await asyncio.to_thread(_rule_logs, site_id, start, end, rule["path"])
        await asyncio.to_thread(_save, incident_id, start, end, logs, captured)
        return

    async def collect(name):
        return await _read(tenant_id, site_id, "tail_log", {"source_id": name, "lines": 200})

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
    incident = db.get(Incident, incident_id)
    data = snapshot_view(snapshot.data, incident.data, kind=incident.kind)
    if guest and data.get("demo") is not True:
        return {**{key: value for key, value in data.items() if key != "http_evidence"}, "logs": [
            {"source": name, "status": "unavailable", "reason": "访客仅可查看演示日志", "lines": []} for name in SOURCES
        ]}
    return data


def snapshot_view(data, incident_data, *, kind=None):
    data = {key: value for key, value in data.items() if key != "approval_precheck"}
    if data.get("http_evidence") or data.get("demo") is True or kind == "agent_offline":
        return data
    probe = incident_data.get("opening_probe") or incident_data.get("probe", {})
    rule = data.get("rule") or incident_data.get("rule_result") or {}
    metric = rule.get("metric")
    # 只有缺少触发探针的旧快照才从窗口内的历史采样推断告警类型。
    http_alert = metric == "http_5xx"
    if not metric:
        candidates = (probe,) if probe else data.get("probes", ())
        http_alert = any(point.get("http_status") in HTTP_CODES for point in candidates)
    if metric == "latency_p95" and rule.get("path"):
        start, end = _utc_event_time(rule["from"]), _utc_event_time(rule["until"])
        http_alert = gateway_has_502_or_504(data.get("logs", []), rule["path"], start, end)
    if http_alert:
        scope = legacy_http_scope({**data, "rule": rule})
        scope["path"] = scope["path"] or incident_data.get("endpoint") or (
            (urlsplit(probe["source_url"]).path or "/") if probe.get("source_url") else ""
        )
        return {**{key: value for key, value in data.items() if key != "route_runtime"},
                "logs": [], "http_evidence": scope}
    return data


def case_evidence(snapshot):
    result = []
    if scope := snapshot.get("http_evidence"):
        parts = [f"告警窗口 {scope['window']['from']} 至 {scope['window']['until']}，路由 {scope['path']}"]
        if instance := scope["instance"]:
            parts.append(f"{instance['name']} 实例 {instance['instance_id']}，镜像 {instance['image_id']}")
        for key, label in (("gateway", "网关统计"), ("application", "应用日志"), ("containers", "容器状态")):
            section = scope[key]
            parts.append(f"{label} {section['from'] or '无样本'} 至 {section['until'] or '无样本'}，"
                         f"{section['samples']} 条，{'；'.join(section['gaps']) or '未记录采集缺口'}")
        if scope["gateway"].get("status_codes"):
            parts.append(f"网关状态码 {scope['gateway']['status_codes']}")
            if scope["gateway"]["p95_ms"] is not None:
                parts.append(f"P95 {scope['gateway']['p95_ms']} ms（{scope['gateway']['latency_samples']} 条耗时样本）")
        result.append({"id": "http-window", "kind": "initial", "source_kind": "site_event",
                       "label": "按告警窗口和实例归属的证据", "text": "\n".join(parts), "collected_at": scope["window"]["until"]})
        if instance:
            facts = "\n".join(f"{state['at']} " + " ".join(f"{key}={value}" for key, value in state.items() if key != "at")
                              for state in scope["containers"]["states"])
            result.append({"id": "route-runtime", "kind": "initial", "source_kind": "site_event", "label": "告警实例状态",
                           "text": f"target={instance['name']}\nimage_id={instance['image_id']}\n"
                                   f"created_at={instance['created_at']}\n{facts}",
                           "collected_at": scope["containers"]["until"]})
    elif (runtime := snapshot.get("route_runtime")) and runtime.get("target"):
        facts = "\n".join(f"{key}={runtime[key]}" for key in
                          ("path", "upstream", "target", "status", "image", "created_at", "stable_image") if key in runtime)
        result.append({"id": "route-runtime", "kind": "initial", "source_kind": "site_event", "label": "业务路由与运行版本",
                       "text": facts, "collected_at": snapshot["captured_at"]})
    if rule := snapshot.get("rule"):
        result.append({"id": "rule-window", "kind": "initial", "source_kind": "site_event",
                       "label": "告警规则触发记录（按原规则聚合）" if scope else "告警规则观测",
                       "text": f"{rule['metric']} = {rule['value']}，{rule['samples']} 条样本",
                       "collected_at": rule["until"]})
    probes = snapshot["probes"] if not scope else ()
    if probes:
        probe_lines = [
            f"{point['collected_at']} "
            + (f"HTTP/1.1 {point['http_status']}" if point.get("http_status") else point.get("state", "unknown"))
            + (f" ({point['elapsed_ms']}ms)" if point.get("elapsed_ms") is not None else "")
            for point in probes
        ]
        result.append({"id": "probe-1", "kind": "initial", "source_kind": "managed_http_probe",
                       "label": "纳管站点外部探针", "text": "\n".join(probe_lines),
                       "collected_at": probes[-1]["collected_at"]})
    for log in snapshot["logs"]:
        if not log["lines"]:
            continue
        result.append({"id": log["source"], "kind": "initial", "source_kind": "remote_agent_log",
                       "label": log["source"], "text": "\n".join(line["text"] for line in log["lines"]),
                       "collected_at": log["lines"][0]["at"]})
    for event in snapshot["items"][-10:] if not scope else ():
        detail = event.get("detail")
        if isinstance(detail, dict):
            extra = " · ".join(
                f"{k}={v}" if k not in ("version", "actor", "source", "label", "note") else str(v)
                for k, v in detail.items()
                if v and k not in ("title", "incident_id") and str(v) != event.get("title")
            )
        else:
            extra = str(detail or "").strip()
        summary_line = f"{event['at']} {event['title']}" + (f"（{extra}）" if extra else "")
        result.append({"id": event["id"], "kind": "initial", "source_kind": "site_event",
                       "label": event["title"], "text": summary_line,
                       "collected_at": event["at"]})
    return [{**item, "endpoint": scope["path"]} for item in result] if scope else result
