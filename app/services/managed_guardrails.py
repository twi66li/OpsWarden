"""站点处置策略与租户急停。"""

from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import select, update

from app.db.base import SessionLocal
from app.db.models import ApprovalTicket, Incident, Tenant, TenantSettings, WebsiteProfile, _now
from app.services.maintenance_timeline import _utc_event_time

READONLY_REASON = "租户已开启全局只读急停，站点变更已锁定"
DEFAULTS = {"global_readonly": False, "daily_token_limit": 0, "max_diagnosis_rounds": 5}


def settings_view(db, tenant_id):
    row = db.get(TenantSettings, tenant_id)
    return {key: getattr(row, key) if row else default for key, default in DEFAULTS.items()}


def lock_tenant(db, tenant_id):
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(Tenant).where(Tenant.id == tenant_id).values(id=Tenant.id))
    else:
        db.execute(select(Tenant.id).where(Tenant.id == tenant_id).with_for_update())


def update_settings(db, tenant_id, changes):
    lock_tenant(db, tenant_id)
    row = db.get(TenantSettings, tenant_id)
    if row is None:
        row = TenantSettings(tenant_id=tenant_id, **DEFAULTS)
        db.add(row)
    for key, value in changes.items():
        setattr(row, key, value)
    db.commit()
    return settings_view(db, tenant_id)


def site_policy(site):
    data = site.data
    return {"autonomy_level": data.get("autonomy_level", "L2"),
            "mute_until": data.get("mute_until"), "ops_notes": data.get("ops_notes", "")}


def is_muted(site):
    end = _utc_event_time(site.data.get("mute_until"))
    return bool(end and end.replace(tzinfo=None) > _now())


def automatic_policy(site):
    if is_muted(site):
        return "muted"
    return site_policy(site)["autonomy_level"]


def update_site(db, site, changes):
    from app.services.support_evidence import redact

    if "mute_minutes" in changes:
        minutes = changes.pop("mute_minutes")
        changes["mute_until"] = (_now() + timedelta(minutes=minutes)).isoformat() + "Z" if minutes else None
    if "ops_notes" in changes:
        changes["ops_notes"] = redact(changes["ops_notes"].strip())["text"][:1200]
    site.data = {**site.data, **changes}
    db.commit()
    return site_policy(site)


def require_writes(db, tenant_id):
    if settings_view(db, tenant_id)["global_readonly"]:
        raise HTTPException(423, READONLY_REASON)


def check_dispatch(tenant_id, site_id, cleanup_ticket_id=None):
    with SessionLocal() as db:
        site = db.get(WebsiteProfile, site_id)
        if not site or site.tenant_id != tenant_id or site.deleted_at:
            raise HTTPException(404, "站点不存在")
        require_writes(db, tenant_id)
        if cleanup_ticket_id is not None:
            from app.services.managed_approval import require_automatic_policy

            ticket = db.get(ApprovalTicket, cleanup_ticket_id)
            if not ticket or ticket.tenant_id != tenant_id or ticket.status != "running":
                raise HTTPException(423, "清理工单已失效")
            incident = db.get(Incident, ticket.incident_id)
            if not incident or incident.site_id != site_id:
                raise HTTPException(423, "清理工单与站点不匹配")
            require_automatic_policy(db, ticket, incident, site)
