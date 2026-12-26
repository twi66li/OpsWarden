"""历史试算与在线告警使用相同的窗口和阈值。"""

import math
from datetime import timedelta

from sqlalchemy import case, func, update

from app.db.base import SessionLocal
from app.db.models import (
    ApprovalTicket,
    Incident,
    IncidentNotification,
    SiteAlertRule,
    SiteObservation,
    WebsiteProfile,
    _now,
)
from app.services.incident_notifications import enqueue
from app.services.incident_service import lock_site
from app.services.maintenance_timeline import event_at
from app.services.site_history import _stamp, query

ROUTE_METRICS = ("http_5xx", "latency_p95")
CONDITION_FIELDS = ("metric", "path", "window_minutes", "min_samples", "threshold", "recover_below")
INTERVAL = timedelta(seconds=30)


def evaluate(db, site_id, config, end):
    start = end - timedelta(minutes=config["window_minutes"])
    metric = config["metric"]
    path = config.get("path") or ""
    sampling = {}
    if metric in ROUTE_METRICS:
        rows = query(db, site_id, start, end, kind="log", path=path)
        if metric == "http_5xx":
            count, bad = rows.filter(SiteObservation.status.is_not(None)).with_entities(
                func.count(), func.sum(case((SiteObservation.status >= 500, 1), else_=0)),
            ).one()
            value = 100 * bad / count if count else None
        else:
            rows = rows.filter(SiteObservation.elapsed_ms.is_not(None))
            count = rows.count()
            value = rows.with_entities(SiteObservation.elapsed_ms).order_by(SiteObservation.elapsed_ms).offset(
                math.ceil(.95 * count) - 1,
            ).limit(1).scalar() if count else None
    else:
        rows = query(db, site_id, start, end, kind="metric").limit(1500).all()
        values = [row.data[metric] for row in rows if row.data.get(metric) is not None]
        count, value = len(values), max(values, default=None)
        if metric == "mem_pct" and count:
            latest = max(row.at for row in rows if row.data.get(metric) is not None)
            sampling["last_sample_at"] = event_at(None, latest)
    status = "insufficient"
    if value is not None and count >= config["min_samples"]:
        status = "firing" if value >= config["threshold"] else "recovered" if value <= config["recover_below"] else "between"
    return {"status": status, "value": round(value, 2) if value is not None else None, "samples": count,
            "from": event_at(None, start), "until": event_at(None, end), "metric": metric, "path": path, **sampling}


def _advance_rule(db, site, rule, now):
    result = evaluate(db, site.id, rule.data, now)
    rule.last_evaluated_at = now
    current = db.query(Incident).filter_by(site_id=site.id, tenant_id=site.tenant_id,
                                           fingerprint="rule:" + rule.id).filter(Incident.resolved_at.is_(None)).first()
    until = _stamp(rule.data.get("muted_until"))
    silenced = bool(until and until > now)
    if current:
        previously_silenced = bool(current.data.get("stream_silenced"))
        if previously_silenced != silenced:
            current.data = {**current.data, "stream_silenced": silenced}
        # 旧版允许在告警期间改规则，其他条件下的观测不能推进原告警。
        expected = current.data.get("rule_condition") or {}
        if any(rule.data.get(key) != value for key, value in expected.items()):
            return result
        if previously_silenced and not silenced and result["status"] == "firing":
            enqueue(db, current, "initial", f"{current.severity} · {current.data['rule_name']}")
        if result["metric"] == "mem_pct":
            since = _stamp(current.data.get("memory_below_since"))
            if result["status"] == "recovered":
                sampled = _stamp(result["last_sample_at"])
                if not since:
                    current.data = {**current.data, "memory_below_since": result["last_sample_at"]}
                if not since or sampled - since < timedelta(minutes=rule.data["window_minutes"]):
                    return result
            elif since:
                current.data = {**current.data, "memory_below_since": None}
        if result["status"] != "recovered":
            return result
        if current.status == "awaiting_approval":
            expired = db.execute(update(ApprovalTicket).where(
                ApprovalTicket.incident_id == current.id, ApprovalTicket.status == "pending",
            ).values(status="stale", result={"trace": [{"phase": "stale", "at": event_at(None, now),
                                                        "message": "规则已恢复，原待审批方案失效"}]})).rowcount
            if not expired:
                return result
        awaiting = db.query(ApprovalTicket).filter_by(tenant_id=site.tenant_id, incident_id=current.id,
                                                     status="awaiting_metric").first()
        if awaiting:
            executed = next((_stamp(step.get("at")) for step in awaiting.result.get("trace", [])
                             if step.get("phase") == "execution"), None)
            if not executed or _stamp(result["from"]) < executed:
                return result
            awaiting.status = "succeeded"
            awaiting.result = {**awaiting.result, "trace": [*awaiting.result.get("trace", []),
                               {"phase": "metric_recovered", "at": event_at(None, now), "metric_result": result,
                                "message": f"原规则窗口已恢复：{result['metric']} = {result['value']}，{result['samples']} 条样本"}]}
        current.status, current.resolved_at = "resolved", now
        if db.get(IncidentNotification, (current.id, "initial")):
            enqueue(db, current, "recovery", "规则已恢复，观测值回到恢复阈值。")
        return result
    if result["status"] != "firing":
        return result
    name = rule.data["name"]
    row = Incident(tenant_id=site.tenant_id, site_id=site.id, fingerprint="rule:" + rule.id,
                   kind="rule", severity="P1", data={
                       "rule_id": rule.id, "rule_name": name, "rule_result": result,
                       "rule_condition": {key: rule.data.get(key) for key in CONDITION_FIELDS},
                       "endpoint": rule.data.get("path") or "", "stream_silenced": silenced,
                       "skill": rule.data.get("skill"), "target": rule.data.get("target"),
                   })
    db.add(row)
    db.flush()
    enqueue(db, row, "initial", f"P1 · {name}\n观测值 {result['value']}，样本 {result['samples']} 条。")
    return result


def run_due_rules():
    now = _now()
    with SessionLocal() as db:
        ids = db.query(SiteAlertRule.id, SiteAlertRule.site_id).join(
            WebsiteProfile, WebsiteProfile.id == SiteAlertRule.site_id,
        ).filter(SiteAlertRule.enabled.is_(True), WebsiteProfile.deleted_at.is_(None)).filter(
            (SiteAlertRule.last_evaluated_at.is_(None)) | (SiteAlertRule.last_evaluated_at <= now - INTERVAL),
        ).order_by(SiteAlertRule.last_evaluated_at.asc().nulls_first()).limit(24).all()
    for rule_id, site_id in ids:
        with SessionLocal() as db:
            site = lock_site(db, site_id)
            rule = db.get(SiteAlertRule, rule_id)
            if not site or site.deleted_at or not rule or not rule.enabled:
                continue
            if rule.last_evaluated_at and rule.last_evaluated_at > now - INTERVAL:
                continue
            _advance_rule(db, site, rule, now)
            db.commit()
