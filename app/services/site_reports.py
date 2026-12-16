"""以站点探针和故障记录生成可复查的日/周巡检报告。"""

from datetime import timedelta, timezone
from math import ceil

from sqlalchemy import or_

from app.db.base import SessionLocal
from app.db.models import Incident, WebsiteProfile, WorkspaceEvent, _now
from app.services.incident_service import lock_site
from app.services.maintenance_timeline import _utc_event_time, event_at, record_event

ZONE = timezone(timedelta(hours=8))
PERIODS = {"daily": 1, "weekly": 7}
SAMPLE_MINUTES = 5
SAMPLE_EVENT = "inspection_probe_sample"


def record_sample(db, site, result, online):
    now = _now()
    last = _utc_event_time(site.data.get("inspection_sample_at"))
    if last and now - last.replace(tzinfo=None) < timedelta(minutes=SAMPLE_MINUTES):
        return
    state = result.get("state", "unknown")
    elapsed = result.get("elapsed_ms")
    record_event(db, site.tenant_id, site.user_id, "site_observation", site.id, SAMPLE_EVENT,
                 {"state": state, "elapsed_ms": elapsed, "http_status": result.get("http_status"), "agent_online": online})
    site.data = {**site.data, "inspection_sample_at": event_at(None, now)}


def _samples(db, site, start, end):
    rows = db.query(WorkspaceEvent.detail).filter_by(
        tenant_id=site.tenant_id, user_id=site.user_id, resource_type="site_observation", resource_id=site.id, kind=SAMPLE_EVENT,
    ).filter(WorkspaceEvent.created_at >= start, WorkspaceEvent.created_at < end).all()
    return [row.detail for row in rows]


def _p95(samples):
    values = sorted(row["elapsed_ms"] for row in samples
                    if row.get("state", "normal") == "normal" and isinstance(row.get("elapsed_ms"), (int, float)))
    return round(values[ceil(len(values) * .95) - 1], 1) if values else None


def generate(db, site, period, end=None):
    end = end or _now().replace(second=0, microsecond=0)
    report_id = f"{period}:{end.isoformat()}"
    saved = site.data.get("inspection_reports", [])
    existing = next((row for row in saved if row["id"] == report_id), None)
    if existing:
        return existing
    span = timedelta(days=PERIODS[period])
    start = end - span
    samples = _samples(db, site, start, end)
    p95, previous = _p95(samples), _p95(_samples(db, site, start - span, start))
    incidents = db.query(Incident).filter_by(site_id=site.id, tenant_id=site.tenant_id)
    new_incidents = incidents.filter(Incident.opened_at >= start, Incident.opened_at < end)
    still_open = incidents.filter(Incident.opened_at < end, or_(Incident.resolved_at.is_(None), Incident.resolved_at >= end))
    report = {
        "id": report_id, "period": period, "from": event_at(None, start), "until": event_at(None, end),
        "created_at": event_at(None, _now()), "p95_ms": p95, "previous_p95_ms": previous,
        "samples": len(samples), "unknown": sum(row.get("state") == "unknown" for row in samples),
        "agent_missing": sum(row.get("agent_online") is False for row in samples),
        "expected_samples": max(0, int((end - max(start, site.created_at)).total_seconds()) // (SAMPLE_MINUTES * 60)),
        "new_count": new_incidents.count(), "open_count": still_open.count(),
        "new_incidents": _incident_links(new_incidents), "open_incidents": _incident_links(still_open),
    }
    site.data = {**site.data, "inspection_reports": [report, *saved][:30]}
    db.commit()
    return report


def _incident_links(query):
    return [{"id": row.id, "kind": row.kind, "severity": row.severity, "at": event_at(None, row.opened_at)}
            for row in query.order_by(Incident.opened_at.desc()).limit(20)]


def _period_end(period, now):
    local = now.replace(tzinfo=timezone.utc).astimezone(ZONE).replace(hour=0, minute=0, second=0, microsecond=0)
    if period == "weekly":
        local -= timedelta(days=local.weekday())
    return local.astimezone(timezone.utc).replace(tzinfo=None)


def run_due_reports():
    now = _now()
    with SessionLocal() as db:
        site_ids = [row.id for row in db.query(WebsiteProfile.id).filter(
            WebsiteProfile.deleted_at.is_(None), WebsiteProfile.data["inspection_schedule"].as_string().in_(PERIODS),
        )]
    for site_id in site_ids:
        with SessionLocal() as db:
            site = lock_site(db, site_id)
            period = site.data.get("inspection_schedule") if site and not site.deleted_at else None
            if period not in PERIODS:
                continue
            end = _period_end(period, now)
            if site.data.get("inspection_last_scheduled") == end.isoformat():
                continue
            site.data = {**site.data, "inspection_last_scheduled": end.isoformat()}
            generate(db, site, period, end)
            db.commit()
