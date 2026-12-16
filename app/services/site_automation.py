"""站点技能、持久化调度与受控执行。"""

import asyncio
import hashlib
import logging
import time
from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import update

from app.db.base import SessionLocal
from app.db.models import SiteOperationRun, SiteSchedule, WebsiteProfile, _now
from app.executor.wss import executor
from app.services.incident_service import lock_site
from app.services.maintenance_timeline import event_at
from app.services.site_cron import next_occurrence
from app.services.site_mcp import available as mcp_available
from app.services.support_evidence import redact

logger = logging.getLogger(__name__)
READ_SKILLS = {
    "get_host_metrics": "读取主机指标", "list_containers": "检查容器",
    "inspect_site_topology": "查看站点拓扑", "query_nginx_slow_summary": "查看慢请求",
    "probe": "外部 HTTP 探测", "daily_report": "生成日报",
    "weekly_report": "生成周报", "backup": "备份站点数据", "mcp_read": "读取 MCP 数据源",
}
WRITE_SKILLS = {
    "restart_container": "重启容器", "reload_nginx_safe": "安全重载 Nginx",
    "rollback_container": "回退容器镜像", "cleanup_temp_logs": "隔离过期归档日志",
}
RULE_SKILLS = {*WRITE_SKILLS, "get_host_metrics", "list_containers", "inspect_site_topology", "query_nginx_slow_summary"}


def available_for_site(site_id, skill):
    return skill != "mcp_read" or mcp_available(site_id)


def catalog(site_id):
    return [{"id": key, "title": name, "approval": key in WRITE_SKILLS,
             "needs_target": key in ("restart_container", "rollback_container"),
             "scheduled": key in READ_SKILLS, "rule": key in RULE_SKILLS}
            for key, name in {**READ_SKILLS, **WRITE_SKILLS}.items() if available_for_site(site_id, key)]


def run_dict(row):
    return {"id": row.id, "site_id": row.site_id, "schedule_id": row.schedule_id, "status": row.status,
            "scheduled_at": event_at(None, row.scheduled_at), "skill": row.data["skill"], "result": row.result,
            "started_at": event_at(None, row.started_at) if row.started_at else None,
            "finished_at": event_at(None, row.finished_at) if row.finished_at else None}


def enqueue_run(db, site_id, skill, **params):
    row = SiteOperationRun(site_id=site_id, data={"skill": skill, **params})
    db.add(row)
    db.commit()
    return run_dict(row)


def _schedule_due():
    now = _now()
    with SessionLocal() as db:
        due = db.query(SiteSchedule.id, SiteSchedule.site_id).filter(
            SiteSchedule.next_at <= now,
        ).order_by(SiteSchedule.next_at).limit(20).all()
    for schedule_id, site_id in due:
        with SessionLocal() as db:
            site = lock_site(db, site_id)
            row = db.get(SiteSchedule, schedule_id)
            if not row or row.next_at is None or row.next_at > now:
                continue
            if not site or site.deleted_at:
                row.next_at = None
            else:
                db.add(SiteOperationRun(site_id=site_id, schedule_id=row.id, scheduled_at=row.next_at,
                                        data={"skill": row.data["skill"]}))
                row.next_at = next_occurrence(row.data["expression"], row.data["timezone"], now)
            db.commit()


def _claim():
    with SessionLocal() as db:
        now = _now()
        db.execute(update(SiteOperationRun).where(
            SiteOperationRun.status == "running", SiteOperationRun.started_at < now - timedelta(minutes=10),
        ).values(status="interrupted", finished_at=now, result={"message": "执行中断，可重新发起"}))
        row = db.query(SiteOperationRun).filter_by(status="queued").order_by(
            SiteOperationRun.scheduled_at, SiteOperationRun.id,
        ).first()
        if row is None:
            db.commit()
            return None
        changed = db.execute(update(SiteOperationRun).where(
            SiteOperationRun.id == row.id, SiteOperationRun.status == "queued",
        ).values(status="running", started_at=now)).rowcount
        db.commit()
        return (row.id, row.site_id, row.data) if changed else None


def _finish(run_id, status, result):
    with SessionLocal() as db:
        db.execute(update(SiteOperationRun).where(
            SiteOperationRun.id == run_id, SiteOperationRun.status == "running",
        ).values(status=status, finished_at=_now(), result=result))
        db.commit()


def _target(site_id):
    with SessionLocal() as db:
        row = db.get(WebsiteProfile, site_id)
        if not row or row.deleted_at:
            raise ValueError("站点已删除")
        return row.tenant_id, row.data.get("url", "")


def _report(site_id, period):
    from app.services.site_reports import generate

    with SessionLocal() as db:
        site = lock_site(db, site_id)
        return generate(db, site, period)


async def _execute(run_id, site_id, data):
    skill = data["skill"]
    tenant_id, url = await asyncio.to_thread(_target, site_id)
    if skill == "probe":
        from app.services.http_probe import probe_url

        result = await asyncio.to_thread(probe_url, url)
        return {key: result[key] for key in ("state", "http_status", "elapsed_ms") if key in result}
    if skill in ("daily_report", "weekly_report"):
        return await asyncio.to_thread(_report, site_id, skill.removesuffix("_report"))
    if skill in ("backup", "restore_check"):
        from app.services import site_backup

        if skill == "backup":
            return await asyncio.to_thread(site_backup.export_site, site_id, run_id)
        return await asyncio.to_thread(site_backup.rehearse, site_id, data["backup_id"], run_id)
    if skill == "mcp_read":
        from app.services.site_mcp import execute

        return await execute(tenant_id, site_id)
    if skill not in READ_SKILLS:
        raise ValueError("该技能需要走故障审批")
    result = await executor.execute_readonly(tenant_id, site_id, skill, {})
    return result


def _record_rule_run(site_id, incident_id, skill):
    key = hashlib.sha256(("rule-skill:" + incident_id).encode()).hexdigest()
    with SessionLocal() as db:
        lock_site(db, site_id)
        if db.get(SiteOperationRun, key) is None:
            db.add(SiteOperationRun(id=key, site_id=site_id, data={"skill": skill, "incident_id": incident_id}))
            db.commit()


async def run_rule_skill(container, incident_id, tenant_id, site_id, data):
    skill = data["skill"]
    if skill in WRITE_SKILLS:
        from app.services.managed_approval import _find, request_action

        if not data.get("endpoint"):
            return None
        existing = await asyncio.to_thread(_find, incident_id)
        if existing:
            return existing
        target = data.get("target")
        params = {"target": target} if target else {"use_previous": True} if skill == "reload_nginx_safe" else {}
        try:
            return await request_action(container, incident_id, tenant_id, site_id, skill, params, automatic=True)
        except HTTPException as error:
            if error.status_code not in (409, 423):
                raise
    elif skill in RULE_SKILLS:
        await asyncio.to_thread(_record_rule_run, site_id, incident_id, skill)
    return None


async def run_operations():
    from app.services.site_backup import expire_one
    from app.services.site_rules import run_due_rules

    next_cleanup = 0.0
    while True:
        try:
            await asyncio.to_thread(run_due_rules)
            await asyncio.to_thread(_schedule_due)
            if time.monotonic() >= next_cleanup:
                await asyncio.to_thread(expire_one, _now())
                next_cleanup = time.monotonic() + 60
            job = await asyncio.to_thread(_claim)
            if job:
                run_id, site_id, data = job
                try:
                    result = await asyncio.wait_for(_execute(run_id, site_id, data), timeout=180)
                    await asyncio.to_thread(_finish, run_id, "succeeded", result)
                except Exception as error:
                    detail = redact(str(error)[:200])["text"] if isinstance(error, ValueError) else type(error).__name__
                    result = {"message": detail}
                    if data["skill"] == "backup":
                        from app.notify.smtp import notifier

                        try:
                            tenant_id, _ = await asyncio.to_thread(_target, site_id)
                            sent = await asyncio.wait_for(notifier.send(
                                tenant_id, "OpsPilot 站点备份失败", f"运行编号 {run_id}\n请在站点任务中查看详情。",
                            ), timeout=15)
                            result["notification"] = "smtp_accepted" if sent else "unconfigured"
                        except Exception:
                            result["notification"] = "unconfirmed"
                    await asyncio.to_thread(_finish, run_id, "failed", result)
                continue
        except Exception:
            logger.exception("site_operation_tick_failed")
        await asyncio.sleep(2)
