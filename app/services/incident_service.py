"""归并网站自动观测，并补投已落库问题的诊断。"""

import json
import logging
from datetime import timedelta
from urllib.parse import urlsplit

from fastapi import HTTPException
from sqlalchemy import func, update

from app.api.schemas import ChatIn
from app.auth.deps import AuthUser
from app.db.base import SessionLocal
from app.db.models import AgentRun, ChatSession, SupportCase, User, WebsiteProfile, _now
from app.services.case_service import create_case_record

logger = logging.getLogger(__name__)
AUTO_DIAGNOSIS_REQUEST_ID = "monitoring-diagnosis"
_COLLECTION_DELAY = timedelta(seconds=15)


def lock_site(db, site_id):
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(WebsiteProfile).where(WebsiteProfile.id == site_id).values(id=WebsiteProfile.id))
    return db.get(WebsiteProfile, site_id, populate_existing=True, with_for_update=True)


def alert_endpoint(value, site_url):
    value = value.strip()
    if not value:
        return ""
    try:
        url = urlsplit(value)
        site = urlsplit(site_url)
    except ValueError:
        return ""
    if url.scheme in ("http", "https") and url.hostname:
        path = url.path or "/"
        return path if url.hostname == site.hostname else url.hostname + path
    return value.split("?", 1)[0].split("#", 1)[0]


def open_incident_case(db, site, endpoint, signal, *, lock=False, monitor_key=None, recovered=False):
    key = json.dumps([endpoint, signal], ensure_ascii=False)
    query = (
        db.query(SupportCase)
        .join(ChatSession, ChatSession.id == SupportCase.session_id)
        .filter(
            SupportCase.site_id == site.id,
            SupportCase.tenant_id == site.tenant_id,
            SupportCase.user_id == site.user_id,
            SupportCase.data["incident_open"].as_boolean().is_(True),
            SupportCase.status.not_in(("saved", "user_resolved")),
            ~func.coalesce(SupportCase.data["archived"].as_boolean(), False),
            ~func.coalesce(SupportCase.data["saved"].as_boolean(), False),
            ChatSession.deleted_at.is_(None),
        )
    )
    if lock:
        query = query.with_for_update(of=SupportCase)
    if monitor_key:
        # 同一监控项的故障码可能变化，恢复通知也通常仅含 200。
        case = query.filter(
            SupportCase.data["problem"]["endpoint"].as_string() == endpoint,
            SupportCase.data["kuma_monitors"][monitor_key].as_boolean().is_(True),
        ).order_by(SupportCase.created_at.desc()).first()
        if case is not None or recovered:
            return key, case
    return key, query.filter(SupportCase.data["incident_key"].as_string() == key).first()


def record_incident(db, site, signal, evidence, *, title, symptom, actor, severity, recovered=False,
                    monitor_key=None, monitor_has_time=False):
    """调用方先锁站点，串行归并同一接口和故障信号。"""
    key, case = open_incident_case(db, site, evidence["endpoint"], signal, lock=True,
                                   monitor_key=monitor_key, recovered=recovered)
    if case is None:
        if recovered:
            return None, False, False
        case = create_case_record(
            db, site.tenant_id, site.user_id, title,
            {"symptom": symptom, "endpoint": evidence["endpoint"], "started_at": evidence["collected_at"]},
            actor=actor, site=site, evidence=[evidence],
        )
        profile = {name: value for name, value in case.data["profile"].items() if name != "webhook"}
        case.data = {**case.data, "profile": profile, "incident_key": key, "incident_open": True}
        if monitor_key:
            case.data = {**case.data, "kuma_monitors": {monitor_key: True}}
        case.severity = severity
        return case, True, True

    items = case.data.get("evidence", [])
    if any(item["id"] == evidence["id"] for item in items):
        # 无时间戳时，恢复后重报可能与上一轮完全相同。只更新成员，不重复追加证据。
        if not monitor_key or monitor_has_time or (not recovered and monitor_key in case.data.get("kuma_monitors", {})):
            return case, False, False
    else:
        items = [*items, evidence][-20:]
    incident_open = not recovered
    if monitor_key:
        monitors = dict(case.data.get("kuma_monitors", {}))
        if recovered:
            monitors.pop(monitor_key)
            incident_open = bool(monitors)  # 同一故障可能还有其他监控项未恢复。
        else:
            monitors[monitor_key] = True
        case.data = {**case.data, "kuma_monitors": monitors}
    case.data = {**case.data, "incident_open": incident_open, "evidence": items}
    if not recovered:
        case.severity = min(case.severity, severity)
    return case, False, True


def dispatch_pending_diagnoses(container):
    from app.services.background_runs import enqueue

    with SessionLocal() as db:
        dispatched = db.query(AgentRun).filter(
            AgentRun.session_id == SupportCase.session_id,
            AgentRun.tenant_id == SupportCase.tenant_id,
            AgentRun.request_id == AUTO_DIAGNOSIS_REQUEST_ID,
        ).exists()
        cases = (
            db.query(SupportCase.session_id, User.id, User.username, User.tenant_id, User.role)
            .join(ChatSession, ChatSession.id == SupportCase.session_id)
            .join(User, (User.id == SupportCase.user_id) & (User.tenant_id == SupportCase.tenant_id))
            .join(WebsiteProfile, WebsiteProfile.id == SupportCase.site_id)
            .filter(
                SupportCase.data["incident_key"].as_string().is_not(None),
                SupportCase.created_at <= _now() - _COLLECTION_DELAY,
                SupportCase.status.not_in(("saved", "user_resolved")),
                ~func.coalesce(SupportCase.data["archived"].as_boolean(), False),
                ~func.coalesce(SupportCase.data["saved"].as_boolean(), False),
                ChatSession.deleted_at.is_(None),
                WebsiteProfile.deleted_at.is_(None),
                ~dispatched,
            )
            .order_by(SupportCase.created_at, SupportCase.session_id)
            .limit(12)
            .all()
        )
    for case_id, user_id, username, tenant_id, role in cases:
        try:
            enqueue(
                container, AuthUser(user_id=user_id, username=username, tenant_id=tenant_id, role=role),
                ChatIn(session_id=case_id, request_id=AUTO_DIAGNOSIS_REQUEST_ID, workflow="diagnose",
                       message="请根据这次网站告警已收集的证据诊断，并指出需要验证的原因。"),
            )
        except HTTPException as exc:
            if exc.status_code in (429, 503):
                return  # 名额或队列暂不可用，问题留待下一轮补投。
            if exc.status_code != 409:
                logger.warning("incident_diagnosis_enqueue_failed case_id=%s status=%s", case_id, exc.status_code)
