"""租户站点的事件视图和只读审计。"""

from collections import defaultdict
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import or_

from app.db.models import (
    AgentRun,
    AgentRunEvent,
    ApprovalTicket,
    ChatSession,
    Incident,
    SupportCase,
    User,
    WebsiteProfile,
    WorkspaceEvent,
)
from app.services.maintenance_timeline import _utc_event_time, event_at, event_dict
from app.services.support_evidence import redact

SITE_EVENTS = {
    "site_change": ("site_change", "站点变更"),
    "http_incident": ("probe", "HTTP 巡检异常"),
    "http_probe_normal": ("probe", "HTTP 巡检恢复"),
    "managed_probe": ("probe", "HTTP 探针状态变化"),
    "container_exited": ("container", "容器退出"),
    "container_oom": ("container", "容器内存不足"),
    "webhook_alert": ("webhook", "Webhook 告警"),
}
APPROVAL_PHASES = {"precheck": "现场重检", "execution": "下发修复", "retest": "复测", "rollback": "回滚",
                   "stale": "拦截过期工单", "error": "执行异常", "interrupted": "运行中断"}


def owned_sites(db, user):
    return db.query(WebsiteProfile).filter_by(tenant_id=user.tenant_id, user_id=user.user_id, deleted_at=None)


def tickets(db, user):
    return (db.query(ApprovalTicket, Incident, WebsiteProfile)
            .join(Incident, Incident.id == ApprovalTicket.incident_id).join(WebsiteProfile, WebsiteProfile.id == Incident.site_id)
            .filter(ApprovalTicket.tenant_id == user.tenant_id, Incident.tenant_id == user.tenant_id,
                    WebsiteProfile.tenant_id == user.tenant_id, WebsiteProfile.user_id == user.user_id,
                    WebsiteProfile.deleted_at.is_(None)))


def events(db, user, site_id, hours, outcome, query, *, now=None, since=None):
    now = now or datetime.now(timezone.utc)
    cutoff = since or now - timedelta(hours=hours)
    sites = {row.id: row for row in owned_sites(db, user).all()}
    if site_id and site_id not in sites:
        raise HTTPException(404, "站点不存在")
    selected = [site_id] if site_id else list(sites)
    result = []

    def add(key, site, category, label, stamp, status, detail=None, incident_id=None):
        at = _utc_event_time(stamp)
        if not at or not cutoff <= at <= now or (outcome and status != outcome):
            return
        name = sites[site].data.get("name", "站点")
        detail = detail or {}
        if query and query.casefold() not in f"{name} {label} {status} {detail}".casefold():
            return
        result.append({"id": key, "site_id": site, "site_name": name, "category": category, "title": label,
                       "at": at.isoformat(), "status": status, "detail": detail, "incident_id": incident_id})

    rows = (db.query(WorkspaceEvent).filter_by(tenant_id=user.tenant_id, user_id=user.user_id, resource_type="site")
            .filter(WorkspaceEvent.resource_id.in_(selected), WorkspaceEvent.kind.in_(SITE_EVENTS),
                    or_(WorkspaceEvent.kind == "site_change", WorkspaceEvent.created_at >= cutoff.replace(tzinfo=None)))
            .order_by(WorkspaceEvent.created_at.desc(), WorkspaceEvent.id.desc()).limit(1000))
    for row in rows:
        entry = event_dict(row)
        category, label = SITE_EVENTS[row.kind]
        safe = {key: redact(str(row.detail[key])[:500])["text"] for key in ("title", "note", "target", "http_status") if key in row.detail}
        status = row.detail.get("state") or ("normal" if row.kind == "http_probe_normal" else "abnormal" if category != "site_change" else "recorded")
        add(f"event-{row.id}", row.resource_id, category, safe.get("title", label), entry["at"], status, safe,
            incident_id=row.detail.get("incident_id"))

    incidents = (db.query(Incident).filter(Incident.tenant_id == user.tenant_id, Incident.site_id.in_(selected),
                 Incident.opened_at >= cutoff.replace(tzinfo=None)).order_by(Incident.opened_at.desc()).limit(500))
    for row in incidents:
        if row.kind == "agent_offline":
            add(f"offline-{row.id}", row.site_id, "container", "Agent 离线", row.opened_at, "abnormal", incident_id=row.id)
        elif row.kind == "unreachable":
            add(f"unreachable-{row.id}", row.site_id, "probe", "HTTP 与 Agent 均失联", row.opened_at, "abnormal", incident_id=row.id)
    for ticket, incident, _site in tickets(db, user).filter(Incident.site_id.in_(selected)).order_by(ApprovalTicket.created_at.desc()).limit(250):
        payload = ticket.result or {}
        add(f"ticket-{ticket.id}", incident.site_id, "remediation", "发起自愈审批", ticket.created_at, "recorded",
            {"action": ticket.action}, incident.id)
        add(f"vote-{ticket.id}", incident.site_id, "remediation", "记录审批决定", payload.get("decision_at"),
            "abnormal" if ticket.status == "rejected" else "recorded", {"action": ticket.action}, incident.id)
        for index, step in enumerate(payload.get("trace", [])):
            phase = step.get("phase")
            if phase in APPROVAL_PHASES:
                add(f"step-{ticket.id}-{index}", incident.site_id, "remediation", APPROVAL_PHASES[phase], step.get("at"),
                    "abnormal" if phase in ("stale", "error", "interrupted") else "recorded", {"action": ticket.action}, incident.id)
    result.sort(key=lambda item: (item["at"], item["id"]))
    return {"items": result[-500:], "from": cutoff.isoformat(), "until": now.isoformat()}


def _runs(db, user):
    return (db.query(AgentRun).join(ChatSession, ChatSession.id == AgentRun.session_id)
            .filter(AgentRun.tenant_id == user.tenant_id, ChatSession.tenant_id == user.tenant_id,
                    ChatSession.user_id == user.user_id, ChatSession.deleted_at.is_(None)))


def _run_rows(db, user, runs):
    observations = defaultdict(list)
    for entry in (db.query(AgentRunEvent).filter(AgentRunEvent.tenant_id == user.tenant_id,
                  AgentRunEvent.run_id.in_([row.id for row in runs]),
                  AgentRunEvent.kind.in_(("tool", "model_call"))).all()):
        observations[entry.run_id].append(entry)
    return [{"id": row.id, "kind": "run", "mode": row.mode, "status": row.status, "demo": row.data.get("demo") is True,
             "at": event_at(None, row.created_at),
             "phase": row.data.get("phase") if row.data.get("demo") else None,
             "tools": sum(event.kind == "tool" and event.detail.get("executed", True) is True for event in observations[row.id]),
             "tokens": _run_tokens(observations[row.id])}
            for row in runs]


def _run_tokens(events):
    tokens = [_tokens(event.detail) for event in events if event.kind == "model_call"]
    return sum(tokens) if tokens and all(value is not None for value in tokens) else None


def _tokens(detail):
    tokens = (detail.get("usage") or {}).get("total_tokens")
    return tokens if type(tokens) is int and tokens >= 0 else None


def _approval(row, incident, site, approver=None):
    return {"id": row.id, "kind": "approval", "mode": row.action, "status": row.status,
            "at": event_at(None, row.created_at), "site_id": site.id, "site_name": site.data.get("name", "站点"),
            "incident_id": incident.id, "approver": approver, "target": row.params.get("target"),
            "demo": incident.data.get("demo") is True,
            "expected_state_hash": row.expected_state_hash}


def _probe_details(probe):
    return {key: probe[key] for key in ("state", "status", "timeout") if key in probe}


def _approval_step(step):
    row = {key: redact(value)["text"] if isinstance(value, str) else value
           for key, value in step.items() if key in ("phase", "at", "state_hash", "snapshot_id", "containers_healthy",
                                                      "restored", "type", "message")
           and isinstance(value, (str, int, bool))}
    if isinstance(step.get("probe"), dict):
        row["probe"] = _probe_details(step["probe"])
    if isinstance(step.get("samples"), list):
        row["samples"] = [_probe_details(sample) for sample in step["samples"] if isinstance(sample, dict)]
    return row


def audit_list(db, user, kind, site_id, status, page, size):
    if site_id and not owned_sites(db, user).filter_by(id=site_id).first():
        raise HTTPException(404, "站点不存在")
    if kind == "approval":
        statement = tickets(db, user)
        if site_id:
            statement = statement.filter(Incident.site_id == site_id)
        if status:
            statement = statement.filter(ApprovalTicket.status == status)
        count = statement.count()
        rows = statement.order_by(ApprovalTicket.created_at.desc()).offset((page - 1) * size).limit(size).all()
        people = {row.id: row.username for row in db.query(User).filter(User.tenant_id == user.tenant_id,
                  User.id.in_([ticket.decided_by for ticket, _, _ in rows if ticket.decided_by])).all()}
        return {"items": [_approval(a, i, s, people.get(a.decided_by)) for a, i, s in rows], "total": count}
    statement = _runs(db, user)
    if site_id:
        statement = statement.outerjoin(SupportCase, SupportCase.session_id == AgentRun.session_id).filter(
            or_(SupportCase.site_id == site_id, AgentRun.data["managed_site_id"].as_string() == site_id))
    if status:
        statement = statement.filter(AgentRun.status == status)
    return {"total": statement.count(), "items": _run_rows(db, user, statement.order_by(
        AgentRun.created_at.desc()).offset((page - 1) * size).limit(size).all())}


def audit_detail(db, user, kind, identifier):
    if kind == "approval":
        result = tickets(db, user).filter(ApprovalTicket.id == identifier).first()
        if not result:
            raise HTTPException(404, "审批记录不存在")
        ticket, incident, site = result
        person = db.query(User).filter_by(id=ticket.decided_by, tenant_id=user.tenant_id).first() if ticket.decided_by else None
        trace = [_approval_step(step) for step in (ticket.result or {}).get("trace", [])]
        return {**_approval(ticket, incident, site, person.username if person else None), "trace": trace}
    run = _runs(db, user).filter(AgentRun.id == identifier).first()
    if not run:
        raise HTTPException(404, "运行记录不存在")
    rows = (db.query(AgentRunEvent).filter_by(run_id=identifier, tenant_id=user.tenant_id)
            .order_by(AgentRunEvent.seq).limit(500).all())
    trace = []
    for row in rows:
        detail = {key: row.detail[key] for key in ("name", "kind", "status", "phase", "duration_ms", "end_reason", "executed")
                  if key in row.detail and isinstance(row.detail[key], (str, int, float, bool))}
        if row.kind == "model_call":
            detail["tokens"] = _tokens(row.detail)
        trace.append({**detail, "kind": row.kind, "at": event_at(None, row.created_at)})
    result = {**_run_rows(db, user, [run])[0], "trace": trace}
    if result["demo"]:
        link = (owned_sites(db, user).join(Incident, Incident.site_id == WebsiteProfile.id)
                .filter(WebsiteProfile.id == run.data.get("managed_site_id"), Incident.tenant_id == user.tenant_id,
                        Incident.id == run.data.get("incident_id")).first())
        if link:
            result.update(site_id=link.id, site_name=link.data["name"], incident_id=run.data["incident_id"],
                          session_id=run.session_id)
    return result
