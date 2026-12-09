"""故障通知各阶段独立排队，数据库状态用于领取、重试与展示。"""

import asyncio
import logging
from datetime import timedelta

from aiosmtplib.errors import SMTPServerDisconnected
from fastapi import HTTPException
from sqlalchemy import and_, exists, or_, select, update
from sqlalchemy.orm import aliased

from app.db.base import SessionLocal
from app.db.models import Incident, IncidentNotification, WebsiteProfile, _now
from app.notify import site_webhook
from app.notify.smtp import notifier

logger = logging.getLogger(__name__)
WAITING = ("pending", "retry")
MAX_ATTEMPTS = 3
SUBJECTS = {"initial": "站点告警", "analysis": "研判更新", "recovery": "站点恢复", "outcome": "处置结果"}


def enqueue(db, incident, phase, body):
    from app.services.managed_guardrails import is_muted, site_policy

    if (incident.data or {}).get("stream_silenced"):
        return
    phases = [phase]
    site = db.get(WebsiteProfile, incident.site_id)
    if site and (is_muted(site) or (phase != "initial" and site_policy(site)["autonomy_level"] == "L0")):
        return
    if site and site.data.get("notification_webhook_enabled"):
        phases.append("webhook_" + phase)
    for name in phases:
        if db.get(IncidentNotification, (incident.id, name)) is None:
            db.add(IncidentNotification(incident_id=incident.id, phase=name, body=body))


def list_notices(db, incident_id):
    rows = db.query(IncidentNotification).filter_by(incident_id=incident_id).order_by(IncidentNotification.updated_at).all()
    return [{"phase": row.phase, "status": row.status, "attempts": row.attempts, "error": row.error,
             "updated_at": row.updated_at.isoformat() + "Z"} for row in rows]


def retry(db, incident_id, phase):
    changed = db.execute(update(IncidentNotification).where(
        IncidentNotification.incident_id == incident_id, IncidentNotification.phase == phase,
        IncidentNotification.status.in_(("failed", "skipped", "unknown")),
    ).values(status="pending", attempts=0, next_at=_now(), updated_at=_now(), error="")).rowcount
    if not changed:
        raise HTTPException(409, "该通知当前无需重试")
    db.commit()


def _claim(session_factory):
    from app.services.managed_guardrails import is_muted

    now = _now()
    initial = aliased(IncidentNotification)
    with session_factory() as db:
        db.execute(update(IncidentNotification).where(
            IncidentNotification.status == "sending", IncidentNotification.next_at <= now
        ).values(status="unknown", error="发送中断，请核对接收箱", updated_at=now))
        blocked = exists(select(initial.incident_id).where(
            initial.incident_id == IncidentNotification.incident_id,
            or_(and_(initial.phase == "initial", ~IncidentNotification.phase.startswith("webhook_")),
                and_(initial.phase == "webhook_initial", IncidentNotification.phase.startswith("webhook_"))),
            initial.status.in_((*WAITING, "sending")),
        ))
        found = (db.query(IncidentNotification, Incident, WebsiteProfile)
                 .join(Incident, Incident.id == IncidentNotification.incident_id)
                 .join(WebsiteProfile, WebsiteProfile.id == Incident.site_id)
                 .filter(IncidentNotification.status.in_(WAITING), IncidentNotification.next_at <= now,
                         WebsiteProfile.deleted_at.is_(None),
                         or_(IncidentNotification.phase.in_(("initial", "webhook_initial")), ~blocked))
                 .order_by(IncidentNotification.next_at, IncidentNotification.incident_id).first())
        if found is None:
            db.commit()
            return None
        row, incident, site = found
        if is_muted(site):
            row.status, row.error, row.updated_at = "skipped", "维护静默", now
            db.commit()
            return None
        job = (row.incident_id, row.phase, row.attempts + 1, incident.tenant_id, site.id,
               str(site.data.get("name") or "站点"), row.body)
        claimed = db.execute(update(IncidentNotification).where(
            IncidentNotification.incident_id == row.incident_id, IncidentNotification.phase == row.phase,
            IncidentNotification.status.in_(WAITING), IncidentNotification.next_at <= now,
        ).values(status="sending", attempts=job[2], updated_at=now, next_at=now + timedelta(minutes=2))).rowcount
        db.commit()
        return job if claimed else None


def _finish(session_factory, incident_id, phase, attempt, status, error):
    now = _now()
    if status == "failed" and attempt < MAX_ATTEMPTS:
        status = "retry"
    with session_factory() as db:
        db.execute(update(IncidentNotification).where(
            IncidentNotification.incident_id == incident_id, IncidentNotification.phase == phase,
            IncidentNotification.status == "sending", IncidentNotification.attempts == attempt,
        ).values(status=status, error=error, updated_at=now, next_at=now + timedelta(seconds=30 * attempt)))
        db.commit()


async def dispatch_one(settings, session_factory=SessionLocal, send=notifier.send, send_webhook=site_webhook.send):
    job = await asyncio.to_thread(_claim, session_factory)
    if not job:
        return False
    incident_id, phase, attempt, tenant_id, site_id, name, body = job
    stage = phase.removeprefix("webhook_")
    webhook = phase != stage
    subject = "待审批" if stage == "analysis" and body.startswith("待审批动作") else SUBJECTS[stage]
    url = f"{settings.managed_console_url.rstrip('/')}/managed?incident={incident_id}"
    try:
        task = send_webhook(tenant_id, site_id, {
            "event_id": f"{incident_id}:{stage}", "title": f"{subject} {name}", "text": body, "incident_url": url,
        }) if webhook else send(tenant_id, f"{subject} {name}", f"{body}\n{url}")
        sent = await asyncio.wait_for(task, timeout=20)
        status, error = ("sent", "") if sent else ("skipped", "通知渠道未启用")
    except (TimeoutError, SMTPServerDisconnected):
        status, error = "unknown", "通知未确认接收，请核对接收方"
    except Exception as exc:
        status, error = "failed", type(exc).__name__
    await asyncio.to_thread(_finish, session_factory, incident_id, phase, attempt, status, error)
    return True


async def run_notifications(settings):
    while True:
        try:
            if await dispatch_one(settings):
                continue
        except Exception:
            logger.exception("incident_notification_worker_failed")
        await asyncio.sleep(2)
