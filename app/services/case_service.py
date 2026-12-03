"""问题状态与归档分开；旧版saved只表示归档，不推断已解决。"""

from fastapi import HTTPException
from sqlalchemy import update

from app.db.models import ApprovalTicket, ChatSession, Incident, SupportCase, WebsiteProfile

CASE_STATUSES = {
    "investigating",
    "needs_information",
    "awaiting_results",
    "evidence_submitted",
    "sample_recovered",
    "user_resolved",
}


def is_archived(case):
    return bool(case.data.get("archived") or case.data.get("saved") or case.status == "saved")


def case_status(case):
    if case.status == "saved":
        verdict = (
            case.data.get("report", {}).get("verification", {}).get("verdict") if case.data.get("report") else None
        )
        return "sample_recovered" if verdict == "sample_recovered" else "investigating"
    return case.status


def assert_editable(case):
    if is_archived(case):
        raise HTTPException(409, "记录已归档，请在问题中心重新打开后继续")
    if case_status(case) == "user_resolved":
        raise HTTPException(409, "问题已由用户确认解决，请重新打开后继续排查")


def lock_case(db, session_id, tenant_id, user_id):
    conditions = (SupportCase.session_id == session_id, SupportCase.tenant_id == tenant_id,
                  SupportCase.user_id == user_id)
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(SupportCase).where(*conditions).values(updated_at=SupportCase.updated_at))
    return db.query(SupportCase).filter(*conditions).populate_existing().with_for_update().first()


def create_case_record(db, tenant_id, user_id, title, problem, *, actor, site=None, kind="problem", evidence=()):
    from app.services.maintenance_service import record_event

    session = ChatSession(tenant_id=tenant_id, user_id=user_id, title=title[:200])
    db.add(session)
    db.flush()
    case = SupportCase(
        session_id=session.id, tenant_id=tenant_id, user_id=user_id, site_id=site.id if site else None,
        status="evidence_submitted" if evidence else "investigating",
        data={"profile": site.data if site else {}, "evidence": list(evidence),
              "revision": 0, "kind": kind, "problem": problem},
    )
    db.add(case)
    record_event(db, tenant_id, user_id, "case", session.id, "case_created",
                 {"title": session.title, "kind": kind, "actor": actor})
    return case


def case_recoveries(db, user, case_ids):
    """展示关联告警的最新监控结局，个人复盘状态仍由维护者确认。"""
    if not case_ids:
        return {}
    rows = (db.query(Incident.case_id, Incident.id, Incident.status, Incident.resolved_at, ApprovalTicket.status)
            .join(WebsiteProfile, WebsiteProfile.id == Incident.site_id)
            .outerjoin(ApprovalTicket, ApprovalTicket.incident_id == Incident.id)
            .filter(Incident.tenant_id == user.tenant_id, WebsiteProfile.user_id == user.user_id,
                    WebsiteProfile.deleted_at.is_(None), Incident.case_id.in_(case_ids))
            .order_by(Incident.opened_at.desc(), Incident.id.desc()).all())
    latest = {}
    for case_id, incident_id, status, resolved_at, ticket_status in rows:
        if case_id not in latest:
            latest[case_id] = {
                "incident_id": incident_id, "verified": ticket_status == "succeeded",
                "at": resolved_at.isoformat() + "Z" if resolved_at else None,
            } if status == "resolved" else None
    return latest


def list_cases(db, user, site_id=None, kind=None, status=None, archived=None):
    query = (
        db.query(SupportCase, ChatSession)
        .join(ChatSession, SupportCase.session_id == ChatSession.id)
        .filter(
            SupportCase.tenant_id == user.tenant_id,
            SupportCase.user_id == user.user_id,
            ChatSession.deleted_at.is_(None),
        )
    )
    if site_id:
        query = query.filter(SupportCase.site_id == site_id)
    rows = query.order_by(SupportCase.created_at.desc()).all()
    recoveries = case_recoveries(db, user, [c.session_id for c, _ in rows])
    return [
        {**case_item(c, s), "recovery": recoveries.get(c.session_id)}
        for c, s in rows
        if (not kind or c.data.get("kind", "problem") == kind)
        and (kind != "problem" or not c.data.get("draft"))
        and (not status or case_status(c) == status)
        and (archived is None or is_archived(c) == archived)
    ]


def case_item(c, s):
    return {
        "id": c.session_id,
        "title": s.title,
        "status": case_status(c),
        "site_id": c.site_id,
        "site_name": c.data.get("profile", {}).get("name", "未关联网站"),
        "kind": c.data.get("kind", "problem"),
        "archived": is_archived(c),
        "saved": is_archived(c),
        "severity": c.severity,
        "labels": c.labels,
        "problem": c.data.get("problem", {}),
        "solution": c.data.get("solution", ""),
        "summary": (c.data.get("report") or {}).get("summary", ""),
        "created_at": c.created_at.isoformat(),
        "updated_at": c.updated_at.isoformat(),
    }


def reopen(case):
    case.status = "investigating"
    case.data = {**case.data, "archived": False, "saved": False, "user_confirmed_resolved": False}
