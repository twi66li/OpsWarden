"""公开只读体验账号；示例记录只属于专用租户，不读取或复制日常数据。"""

from app.auth.security import hash_password
from app.config import get_settings
from app.db.models import ChatSession, SupportCase, Tenant, User, WebsiteProfile, WorkspaceEvent

VISITOR_ID = "opspilot-public-visitor"
VISITOR_TENANT = "opspilot-public-demo"
VISITOR_USERNAME = "visitor"
VISITOR_COOKIE = "opspilot_visitor"
DEMO_RECORD_PREFIX = "visitor-demo-"
DEMO_DRILL_PREFIX = DEMO_RECORD_PREFIX + "drill-"


def _retire_previous_seed(db):
    """仅撤下旧版本预置编号，共用演示账号手工创建的记录不在此清单。"""
    from app.db.models import (
        AgentRun,
        AgentRunEvent,
        ApprovalRequest,
        ApprovalTicket,
        Incident,
        RemediationRequest,
        Ticket,
        _now,
    )
    from app.services.visitor_drills import DRILLS

    old_keys = (
        "catalog",
        "receipt",
        "stock",
        "session",
        "queue",
        "report",
        "payment",
        "search",
        "shipment",
        "promotion",
        "checkout",
        "export",
    )
    roots = [DEMO_RECORD_PREFIX + key for key in old_keys]
    cases = [root + "-case" for root in roots] + ["visitor-example-502", "visitor-example-pool"]
    incidents = [DEMO_RECORD_PREFIX + "ops-" + key for key in ("checkout", "billing", "staging")]
    drills = [DEMO_DRILL_PREFIX + item.key for item in DRILLS]
    sessions = cases + [root + "-chat" for root in roots] + [i + "-audit" for i in incidents] + drills
    runs = [i + "-run" for i in incidents + drills]
    db.query(RemediationRequest).filter_by(tenant_id=VISITOR_TENANT).filter(
        RemediationRequest.run_id.in_(runs)
    ).delete()
    db.query(AgentRunEvent).filter_by(tenant_id=VISITOR_TENANT).filter(AgentRunEvent.run_id.in_(runs)).delete()
    db.query(AgentRun).filter_by(tenant_id=VISITOR_TENANT).filter(AgentRun.id.in_(runs)).delete()
    db.query(ApprovalTicket).filter_by(tenant_id=VISITOR_TENANT).filter(
        ApprovalTicket.incident_id.in_(incidents)
    ).delete()
    db.query(Incident).filter_by(tenant_id=VISITOR_TENANT).filter(Incident.id.in_(incidents)).delete()
    for model in (Ticket, ApprovalRequest):
        db.query(model).filter_by(tenant_id=VISITOR_TENANT).filter(model.session_id.in_(cases)).delete()
    db.query(SupportCase).filter_by(tenant_id=VISITOR_TENANT, user_id=VISITOR_ID).filter(
        SupportCase.session_id.in_(cases)
    ).delete()
    db.query(ChatSession).filter_by(tenant_id=VISITOR_TENANT, user_id=VISITOR_ID).filter(
        ChatSession.id.in_(sessions), ChatSession.deleted_at.is_(None)
    ).update({"deleted_at": _now()})
    retired_sites = ["visitor-demo-site-staging", "visitor-demo-site-test", "visitor-demo-docker-replay"]
    db.query(WebsiteProfile).filter_by(tenant_id=VISITOR_TENANT, user_id=VISITOR_ID).filter(
        WebsiteProfile.id.in_(retired_sites), WebsiteProfile.deleted_at.is_(None)
    ).update({"deleted_at": _now()})
    events = db.query(WorkspaceEvent).filter_by(tenant_id=VISITOR_TENANT, user_id=VISITOR_ID)
    events.filter(WorkspaceEvent.resource_id.in_(sessions + retired_sites)).delete()
    events.filter(
        WorkspaceEvent.resource_id.in_(["visitor-example-site", "visitor-demo-site-billing"]),
        (WorkspaceEvent.detail["incident_id"].as_string().in_(incidents))
        | (WorkspaceEvent.detail["source"].as_string().in_(["预置演示历史", "预置教学示例"])),
    ).delete(synchronize_session=False)


def ensure_visitor(db):
    from app.services.visitor_handbooks import ensure_visitor_handbooks
    from app.services.visitor_history import HISTORY_VERSION, ensure_visitor_history
    from app.services.visitor_operations import ensure_sites, ensure_visitor_operations, refresh_demo_operations

    existing = db.query(User).filter_by(username=VISITOR_USERNAME).first()
    if existing and existing.id != VISITOR_ID:
        raise RuntimeError("visitor 名称已被普通账号使用，不能覆盖为演示源账号")
    if not db.get(Tenant, VISITOR_TENANT):
        db.add(Tenant(id=VISITOR_TENANT, name="公开教学示例"))
        db.flush()
    if not existing:
        existing = User(
            id=VISITOR_ID, tenant_id=VISITOR_TENANT, username=VISITOR_USERNAME, password_hash="", role="user"
        )
        db.add(existing)
        db.flush()
    if existing.role == "guest":
        existing.role = "user"
        existing.password_hash = ""
    password = get_settings().demo_source_password.get_secret_value()
    if password and not existing.password_hash:
        existing.password_hash = hash_password(password)
    site = db.get(WebsiteProfile, "visitor-example-site")
    if not site or site.data.get("curated_version") != HISTORY_VERSION:
        _retire_previous_seed(db)
        ensure_sites(db)
        ensure_visitor_history(db)
        db.flush()
        ensure_visitor_operations(db)
        primary = db.get(WebsiteProfile, "visitor-example-site")
        primary.data = {**primary.data, "curated_version": HISTORY_VERSION}
        db.flush()
    ensure_visitor_handbooks(db)
    db.flush()
    refresh_demo_operations(db)
    db.commit()
