"""双通道观测、持久化问题及自动证据诊断。"""

import asyncio
import hashlib
import json
import logging
import time
from datetime import timedelta
from urllib.parse import urlsplit

from fastapi import HTTPException

from app.api.router_node import drain_node_events, online_key
from app.api.schemas import ChatIn
from app.auth.deps import USER_ROLE, AuthUser
from app.db.base import SessionLocal
from app.db.models import (
    AgentRun,
    ApprovalTicket,
    Incident,
    IncidentEvidence,
    IncidentNotification,
    SiteTopology,
    SupportCase,
    WebsiteProfile,
    _now,
)
from app.executor import NodeUnavailable
from app.executor.wss import executor
from app.services import background_runs
from app.services.case_service import create_case_record
from app.services.http_probe import probe_url
from app.services.incident_evidence import capture, case_evidence, snapshot_view
from app.services.incident_notifications import enqueue
from app.services.incident_service import lock_site
from app.services.maintenance_timeline import _utc_event_time, record_event
from app.services.site_reports import record_sample, run_due_reports
from app.services.support_evidence import alert_case_profile, redact

logger = logging.getLogger(__name__)
CLASSIFICATIONS = {"application": "站点 HTTP 异常，Agent 在线",
                   "unreachable": "HTTP 与 Agent 均失联，需核查主机或网络",
                   "agent_offline": "站点 HTTP 正常，Agent 离线", "rule": "站点规则告警"}
PROBE_PERIOD = 5
REPORT_PERIOD = 60
AGGREGATION_SECONDS = 60


def _agg_key(site_id):
    return f"opspilot:incident:agg:{site_id}"


def classify(success, consecutive, online, previously_online):
    if consecutive >= 3:
        return "application" if online else "unreachable"
    if success and not online and previously_online:
        return "agent_offline"
    return None


def observe(container, site_id, result):
    cache = container.cache
    fail_key = f"opspilot:probe:fail:{site_id}"
    success = result.get("state") == "normal"
    if success:
        cache.clear_counter(fail_key)
        consecutive = 0
    else:
        consecutive = cache.incr_with_ttl(fail_key, 45)
    with SessionLocal() as db:
        site = lock_site(db, site_id)
        if site is None or site.deleted_at or not site.agent_token_hash:
            return
        _record_probe(db, site, result)
        online = bool(cache.get(online_key(site_id)))
        record_sample(db, site, result, online)
        rows = db.query(Incident).filter(
            Incident.tenant_id == site.tenant_id, Incident.site_id == site.id,
            Incident.status.in_(("open", "awaiting_approval", "needs_review")),
            Incident.kind.in_(("application", "unreachable", "agent_offline")),
        ).with_for_update().all()
        for row in rows:
            recovered = online if row.kind == "agent_offline" else success
            if not recovered:
                continue
            now = _now()
            if row.status == "awaiting_approval":
                if row.kind != "application":
                    continue
                # 审批事务先锁工单再更新故障，遇到正在决策的工单留待下一轮探测。
                ticket = db.query(ApprovalTicket).filter_by(
                    tenant_id=row.tenant_id, incident_id=row.id, status="pending",
                ).with_for_update(skip_locked=True).first()
                if ticket is None:
                    continue
                ticket.status = "expired" if ticket.expires_at <= now else "stale"
                ticket.result = {**ticket.result, "trace": [*ticket.result.get("trace", []), {
                    "phase": ticket.status, "at": now.isoformat() + "Z", "message": "HTTP 探针已恢复，原待审批方案失效",
                }]}
            row.status = "resolved"
            row.resolved_at = now
            if db.get(IncidentNotification, (row.id, "initial")) or row.data.get("email_sent"):
                enqueue(db, row, "recovery", f"{CLASSIFICATIONS[row.kind]}\n观测已恢复。")
        kind = classify(success, consecutive, online, site.last_heartbeat_at is not None)
        if kind:
            current = next((row for row in rows if row.kind == kind and row.status != "resolved"), None)
            fingerprint = hashlib.sha256(f"{site.id}:{kind}".encode()).hexdigest()
            recent = [json.loads(item) for item in cache.recent(_agg_key(site.id))]
            events = [item["event"] for item in recent if time.time() - item["received_at"] <= AGGREGATION_SECONDS]
            observation = {"probe": result, "agent_online": online, "events": events, "consecutive_failures": consecutive}
            if current:
                current.data = {**current.data, **observation}
            else:
                stamp = _utc_event_time(result.get("collected_at")) or _utc_event_time(_now())
                opening = {**result, "collected_at": stamp.isoformat()}
                row = Incident(tenant_id=site.tenant_id, site_id=site.id, fingerprint=fingerprint, kind=kind,
                               severity="P0" if kind == "unreachable" else "P1" if kind == "application" else "P2",
                               data={**observation, "opening_probe": opening})
                db.add(row)
                db.flush()
                _first_notice(db, row, site)
        db.commit()


def _record_probe(db, site, result):
    history = site.data.get("managed_probe_history", [])
    previous = history[-1] if history else {}
    at = _utc_event_time(result.get("collected_at")) or _utc_event_time(_now())
    last = _utc_event_time(previous.get("collected_at"))
    state = result.get("state", "unknown")
    changed = bool(previous) and previous.get("state") != state
    if last and not changed and (at - last).total_seconds() < 30:
        return
    point = {"collected_at": at.isoformat(), "state": state, "source_kind": "managed_http_probe",
             **{key: result[key] for key in ("http_status", "elapsed_ms", "timed_out") if key in result}}
    site.data = {**site.data, "managed_probe_history": [*history, point][-48:]}
    if changed:
        record_event(db, site.tenant_id, site.user_id, "site", site.id, "managed_probe", point)


def _record_node_event(tenant_id, site_id, event):
    if event["kind"] not in ("container_exited", "container_oom"):
        return
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        if site is None or site.tenant_id != tenant_id or site.deleted_at:
            return
        target = redact(event["target"])["text"]
        record_event(db, tenant_id, site.user_id, "site", site_id, event["kind"], {"target": target})
        db.commit()


def _target_urls():
    with SessionLocal() as db:
        sites = db.query(WebsiteProfile).filter(WebsiteProfile.agent_token_hash.is_not(None),
                                                WebsiteProfile.deleted_at.is_(None)).all()
        return [(site.id, site.data["url"]) for site in sites if site.data.get("url")]


def _sites_with_work(after=""):
    with SessionLocal() as db:
        rows = (
            db.query(Incident.id, WebsiteProfile.id, WebsiteProfile.tenant_id,
                     WebsiteProfile.data["name"].as_string(), Incident.kind)
            .join(WebsiteProfile, WebsiteProfile.id == Incident.site_id)
            .filter(Incident.id > after, Incident.status.in_(("open", "awaiting_approval", "resolved")),
                    Incident.data["notified"].as_boolean().is_not(True),
                    Incident.data["analysis_complete"].as_boolean().is_not(True),
                    (Incident.status != "resolved") | (Incident.kind == "rule") |
                    Incident.data["opening_probe"].as_string().not_in(("", "{}", "null")),
                    Incident.kind.in_(CLASSIFICATIONS), WebsiteProfile.deleted_at.is_(None))
            .order_by(Incident.id).limit(128)
        )
        return [(incident, site, tenant, name or "站点", kind) for incident, site, tenant, name, kind in rows]


def _attach_case(incident_id):
    with SessionLocal() as db:
        incident = db.get(Incident, incident_id, with_for_update=True)
        if incident.case_id:
            return
        site = db.get(WebsiteProfile, incident.site_id)
        snapshot = db.get(IncidentEvidence, incident_id)
        if snapshot is None:
            return
        snapshot = snapshot_view(snapshot.data, incident.data, kind=incident.kind)
        scope = snapshot.get("http_evidence")
        probe = incident.data.get("opening_probe") or incident.data.get("probe", {})
        at = probe.get("collected_at") or _now().isoformat() + "Z"
        endpoint = incident.data.get("endpoint") or (urlsplit(site.data.get("url", "")).path or "/")
        if scope:
            at, endpoint = scope["window"]["from"], scope["path"]
        evidence = [{**item, "endpoint": endpoint} for item in case_evidence(snapshot)]
        title = f"{site.data.get('name', '站点')} · 纳管告警"
        case = create_case_record(db, site.tenant_id, site.user_id, title, {
            "symptom": incident.data.get("rule_name") or CLASSIFICATIONS[incident.kind], "endpoint": endpoint, "started_at": at,
        }, actor="纳管站点监控", site=site, evidence=evidence)
        profile = {k: v for k, v in case.data["profile"].items() if k != "webhook"}
        if scope:
            profile = alert_case_profile(profile)
        else:
            topology = db.get(SiteTopology, site.id)
            if topology and topology.tenant_id == site.tenant_id:
                profile["topology"] = topology.data
        case.data = {**case.data, "profile": profile}
        case.severity = incident.severity
        db.flush()
        incident.case_id = case.session_id
        db.commit()


def _case_state(incident_id, container):
    with SessionLocal() as db:
        incident = db.get(Incident, incident_id)
        if incident is None or incident.status not in ("open", "awaiting_approval", "resolved"):
            return None
        case = db.get(SupportCase, incident.case_id) if incident.case_id else None
        if case is None:
            return {"needs_case": incident.kind in ("application", "rule"), "data": incident.data, "status": incident.status}
        request_id = "managed-incident-diagnosis"
        run = db.query(AgentRun).filter_by(
            session_id=case.session_id, tenant_id=case.tenant_id, request_id=request_id,
        ).first()
        if run is not None and run.status not in background_runs.ACTIVE:
            report = case.data.get("report") or {}
            if case.data.get("last_run_id") != run.id or case.data.get("last_error") or run.status not in ("answered", "completed"):
                report = {}
            return {"report": report, "data": incident.data, "status": incident.status}
        if run is not None:
            return None
        user = AuthUser(case.user_id, "", case.tenant_id, USER_ROLE)
        body = ChatIn(session_id=case.session_id, request_id=request_id, workflow="diagnose",
                      message="请结合纳管站点的外部探针、容器和网关证据排查本次故障。")
    try:
        background_runs.enqueue(container, user, body)
    except HTTPException as exc:
        if exc.status_code not in (409, 429, 503):
            raise
    return None


async def _read(tenant_id, site_id, action, params):
    try:
        return await executor.execute_readonly(tenant_id, site_id, action, params)
    except NodeUnavailable:
        return {}


def _first_notice(db, incident, site):
    from app.services.managed_guardrails import site_policy

    text = f"{incident.severity} · {CLASSIFICATIONS[incident.kind]}"
    if site_policy(site)["autonomy_level"] != "L0":
        text += "\n证据采集与研判将在详情页更新。"
    enqueue(db, incident, "initial", text)


def _ensure_initial(incident_id):
    from app.services.managed_guardrails import automatic_policy, settings_view

    with SessionLocal() as db:
        row = db.get(Incident, incident_id, with_for_update=True)
        site = db.get(WebsiteProfile, row.site_id)
        policy = "muted" if row.data.get("stream_silenced") else automatic_policy(site)
        _first_notice(db, row, site)
        db.commit()
        return policy, settings_view(db, site.tenant_id)["global_readonly"]


def _finish_analysis(incident_id, body):
    with SessionLocal() as db:
        row = db.get(Incident, incident_id, with_for_update=True)
        if body:
            enqueue(db, row, "analysis", redact(body[:2000])["text"])
        row.data = {**row.data, "analysis_complete": True}
        db.commit()


def _pending_rule_proposal(incident_id):
    from app.db.models import SiteAlertRule
    from app.services.site_automation import WRITE_SKILLS
    from app.services.site_rules import evaluate

    with SessionLocal() as db:
        incident = db.get(Incident, incident_id)
        if not incident.case_id or incident.status != "open" or incident.data.get("skill") not in WRITE_SKILLS:
            return None
        rule = db.get(SiteAlertRule, incident.data.get("rule_id"))
        if not rule or not rule.enabled or rule.site_id != incident.site_id:
            return None
        if any(rule.data.get(k) != v for k, v in (incident.data.get("rule_condition") or {}).items()):
            return None
        if evaluate(db, incident.site_id, rule.data, _now())["status"] == "firing":
            return incident.data
        return None


async def _advance(container, item):
    incident_id, site_id, tenant_id, _name, kind = item
    policy, readonly = await asyncio.to_thread(_ensure_initial, incident_id)
    if policy == "muted":
        return
    if policy == "L0":
        await asyncio.to_thread(_finish_analysis, incident_id, "")
        return
    await capture(incident_id)
    if kind == "rule" and policy == "L2" and not readonly:
        proposal = await asyncio.to_thread(_pending_rule_proposal, incident_id)
        if proposal:
            from app.services.site_automation import run_rule_skill

            await run_rule_skill(container, incident_id, tenant_id, site_id, proposal)
    state = await asyncio.to_thread(_case_state, incident_id, container)
    if state is None:
        return
    if state.get("needs_case"):
        await asyncio.to_thread(_attach_case, incident_id)
        await asyncio.to_thread(_case_state, incident_id, container)
        return
    from app.services.managed_approval import suggest

    ticket = None
    try:
        if policy in ("L2", "L3") and not readonly:
            if kind == "application" and state["status"] in ("open", "awaiting_approval"):
                ticket = await suggest(container, incident_id, tenant_id, site_id, state["data"])
            if kind == "rule" and state["status"] == "open" and state["data"].get("skill"):
                from app.services.site_automation import WRITE_SKILLS, run_rule_skill

                if policy != "L2" or state["data"]["skill"] not in WRITE_SKILLS:
                    ticket = await run_rule_skill(container, incident_id, tenant_id, site_id, state["data"])
            elif kind == "rule" and state["status"] == "open":
                from app.services.managed_approval import propose_from_report

                try:
                    ticket = await propose_from_report(container, incident_id, tenant_id, site_id, state.get("report", {}))
                except NodeUnavailable:
                    pass
    except HTTPException as exc:
        if exc.status_code != 423:
            raise
    summary = state.get("report", {}).get("summary", "")
    if state["status"] == "resolved" and summary:
        summary = "研判期间站点已恢复。\n" + summary
    if ticket:
        stage = "已排队自动处置" if ticket["status"] == "queued" else "待审批动作"
        summary = f"{stage} {ticket['action']}\n{summary}"
    await asyncio.to_thread(_finish_analysis, incident_id, summary)


async def _begin_window(container, key, ttl):
    return not container.settings.needs_wss_relay or await asyncio.to_thread(container.cache.begin_window, key, ttl)


async def _poll_site(container, site_id, url, slots):
    async with slots:
        if not await _begin_window(container, f"opspilot:monitor:probe:{site_id}", PROBE_PERIOD - 1):
            return
        try:
            result = await asyncio.to_thread(probe_url, url)
        except (ValueError, OSError):
            result = {"state": "unknown", "note": "探针未取得有效响应"}
        await asyncio.to_thread(observe, container, site_id, result)
        if result.get("state") == "normal":
            await refresh_topology(site_id)


def _refresh_target(site_id):
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        row = db.get(SiteTopology, site_id)
        if site and (row is None or row.updated_at < _now() - timedelta(seconds=60)):
            return site.tenant_id
        return None


def _save_topology(site_id, tenant_id, topology):
    with SessionLocal() as db:
        row = db.get(SiteTopology, site_id)
        if row is None:
            row = SiteTopology(site_id=site_id, tenant_id=tenant_id)
            db.add(row)
        row.state_hash = str(topology.get("state_hash", ""))[:80]
        row.data = topology
        row.updated_at = _now()
        db.commit()


async def refresh_topology(site_id):
    tenant_id = await asyncio.to_thread(_refresh_target, site_id)
    if not tenant_id:
        return
    topology, stats = await asyncio.gather(
        _read(tenant_id, site_id, "inspect_site_topology", {"capture_healthy": True}),
        _read(tenant_id, site_id, "query_nginx_slow_summary", {}),
    )
    if topology:
        await asyncio.to_thread(_save_topology, site_id, tenant_id, {**topology, "http": stats})


async def run_monitor(container):
    slots = asyncio.Semaphore(8)
    next_report_check = 0.0
    after = ""
    while True:
        try:
            async for tenant_id, site_id, event in drain_node_events(container.cache):
                value = json.dumps({"event": event, "received_at": time.time()})
                await asyncio.to_thread(container.cache.append_recent, _agg_key(site_id), value, AGGREGATION_SECONDS)
                await asyncio.to_thread(_record_node_event, tenant_id, site_id, event)
            sites = await asyncio.to_thread(_target_urls)
            await asyncio.gather(*(_poll_site(container, site_id, url, slots) for site_id, url in sites))
            work = await asyncio.to_thread(_sites_with_work, after)
            after = work[-1][0] if len(work) == 128 else ""
            for item in work:
                try:
                    if await _begin_window(container, f"opspilot:monitor:incident:{item[0]}", PROBE_PERIOD - 1):
                        await _advance(container, item)
                except Exception as exc:
                    logger.warning("managed_incident_processing_failed incident_id=%s type=%s", item[0], type(exc).__name__)
            if time.monotonic() >= next_report_check:
                next_report_check = time.monotonic() + REPORT_PERIOD
                if await _begin_window(container, "opspilot:monitor:reports", REPORT_PERIOD - 1):
                    await asyncio.to_thread(run_due_reports)
        except Exception as exc:
            logger.warning("managed_monitor_tick_failed type=%s", type(exc).__name__)
        await asyncio.sleep(PROBE_PERIOD)
