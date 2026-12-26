"""站点内的历史、规则、技能、任务和备份。"""

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal
from zoneinfo import ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError, model_validator
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.api.router_managed import ManagedRoute
from app.auth.deps import AuthUser, require_workspace_user
from app.db.base import SessionLocal, get_db
from app.db.models import Incident, SiteAlertRule, SiteObservation, SiteOperationRun, SiteSchedule, _now
from app.executor import NodeUnavailable
from app.executor.wss import executor
from app.notify import site_webhook
from app.services import site_automation, site_backup, site_history, site_mcp, site_rules
from app.services.cache import check_rate_limit, get_cache
from app.services.credentials import read_credential, save_credential
from app.services.incident_service import lock_site
from app.services.maintenance_timeline import event_at
from app.services.site_cron import next_occurrence
from app.services.support_evidence import owned_site, redact

router = APIRouter(prefix="/api/managed/sites/{site_id}/operations", route_class=ManagedRoute, tags=["site-operations"])
TARGET = site_history.SOURCE


def _owner_site(site_id: str, user: AuthUser = Depends(require_workspace_user), db: Session = Depends(get_db)):
    return owned_site(db, user, site_id)


@dataclass(frozen=True)
class _SiteScope:
    id: str
    tenant_id: str
    user_id: str
    agent_token_hash: str | None
    history: dict


def _site_scope(site_id: str, user: AuthUser = Depends(require_workspace_user)):
    with SessionLocal() as db:
        site = owned_site(db, user, site_id)
        return _SiteScope(site.id, site.tenant_id, site.user_id, site.agent_token_hash, site.data.get("history", {}))


class HistoryIn(BaseModel):
    sources: list[str] = Field(max_length=4)


class IngestIn(BaseModel):
    source: str = Field(pattern=TARGET)
    batch: str = Field(pattern=TARGET)
    lines: list[str] = Field(min_length=1, max_length=24)


def _ingest(site_id, token, body):
    import hashlib
    import hmac

    with SessionLocal() as db:
        site = lock_site(db, site_id)
        digest = hashlib.sha256(token.encode()).hexdigest()
        if not site or site.deleted_at or not hmac.compare_digest(site.agent_token_hash or "", digest):
            raise HTTPException(401, "无效站点接入凭据")
        if not check_rate_limit(get_cache(), "site-history:" + site_id, 60):
            raise HTTPException(429, "采集提交频率过高")
        return site_history.append_batch(db, site, body.source, "push:" + body.batch,
                                         [{"text": line} for line in body.lines])


@router.post("/history/ingest")
async def ingest(site_id: str, request: Request):
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not 30 <= len(token) <= 128:
        raise HTTPException(401, "需要站点接入凭据")
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 65_536:
            raise HTTPException(413, "单批最多 64 KiB")
        raw.extend(chunk)
    try:
        body = IngestIn.model_validate_json(raw)
    except ValidationError:
        raise HTTPException(422, "请核对日志来源、批次标识和日志数组") from None
    return {"inserted": await run_in_threadpool(_ingest, site_id, token, body)}


@router.get("/history/sources")
async def get_sources(site: _SiteScope = Depends(_site_scope)):
    config = site.history
    try:
        node = await executor.execute_readonly(site.tenant_id, site.id, "list_log_sources", {})
    except NodeUnavailable:
        node = {}
    return {"selected": config.get("sources", []), "available": node.get("sources", []),
            "agent_accessible": bool(node), "unavailable": config.get("unavailable", {}),
            "retention_days": site_history.RETENTION_DAYS}


def _save_history_sources(scope, requested):
    with SessionLocal() as db:
        site = lock_site(db, scope.id)
        if (not site or site.deleted_at or site.agent_token_hash != scope.agent_token_hash
                or site.tenant_id != scope.tenant_id or site.user_id != scope.user_id):
            raise HTTPException(409, "站点凭据已变化，请刷新")
        history_config = site.data.get("history", {})
        unavailable = {key: value for key, value in history_config.get("unavailable", {}).items() if key in requested}
        site.data = {**site.data, "history": {**history_config, "sources": requested, "unavailable": unavailable}}
        db.commit()
    return {"selected": requested}


@router.put("/history/sources")
async def set_sources(body: HistoryIn, site: _SiteScope = Depends(_site_scope)):
    requested = list(dict.fromkeys(body.sources))
    if requested:
        try:
            node = await executor.execute_readonly(site.tenant_id, site.id, "list_log_sources", {})
        except NodeUnavailable:
            raise HTTPException(409, "请先连接支持历史采集的 Agent") from None
        if not set(requested).issubset(node.get("sources", [])):
            raise HTTPException(422, "只能选择节点本机白名单中的日志源")
    return await run_in_threadpool(_save_history_sources, site, requested)


@router.get("/history")
def history(
    start: datetime | None = None, end: datetime | None = None,
    kind: Literal["log", "metric", "gap"] = "log",
    source: str = Query(default="", max_length=128), path: str = Query(default="", max_length=512),
    status: int | None = Query(default=None, ge=100, le=599),
    keyword: str = Query(default="", max_length=128), limit: int = Query(default=100, ge=1, le=500),
    site=Depends(_owner_site), db: Session = Depends(get_db),
):
    end_at = site_history._stamp(end) or _now()
    start_at = site_history._stamp(start) or end_at - timedelta(hours=2)
    if end_at <= start_at or end_at - start_at > timedelta(days=site_history.RETENTION_DAYS):
        raise HTTPException(422, "查询时间窗须在七天以内")
    rows = site_history.query(db, site.id, start_at, end_at, kind=kind, source=source,
                              path=path, status=status, keyword=keyword)
    total = rows.count()
    items = rows.order_by(SiteObservation.at.desc(), SiteObservation.id.desc()).limit(limit).all()
    return {"from": event_at(None, start_at), "until": event_at(None, end_at), "total": total,
            "items": [site_history.observation_dict(row) for row in items]}


class RuleIn(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=100)
    metric: Literal["http_5xx", "latency_p95", "cpu_pct", "mem_pct", "disk_pct"]
    threshold: float = Field(gt=0, le=86_400_000)
    recover_below: float = Field(ge=0)
    window_minutes: int = Field(default=5, ge=1, le=60)
    min_samples: int = Field(default=3, ge=1, le=10_000)
    enabled: bool = True
    path: str = Field(default="", pattern=r"^(?:/[A-Za-z0-9/_~.%+-]*)?$", max_length=512)
    muted_until: datetime | None = None
    skill: str | None = None
    target: str | None = Field(default=None, pattern=TARGET)

    @model_validator(mode="after")
    def thresholds(self):
        if self.path.startswith("//"):
            raise ValueError("请输入站点内路径")
        if self.recover_below >= self.threshold or (self.metric != "latency_p95" and self.threshold > 100):
            raise ValueError("恢复阈值必须低于触发阈值，比例最多 100")
        if self.path and self.metric not in site_rules.ROUTE_METRICS:
            raise ValueError("主机规则无需填写路由")
        if self.skill is not None and self.skill not in site_automation.RULE_SKILLS:
            raise ValueError("请选择支持规则触发的技能")
        if self.skill in site_automation.WRITE_SKILLS and (not self.path or self.metric not in site_rules.ROUTE_METRICS):
            raise ValueError("写技能需要可复测的站点业务路径")
        if self.skill in ("restart_container", "rollback_container") and not self.target:
            raise ValueError("请选择目标容器")
        if self.skill not in ("restart_container", "rollback_container") and self.target:
            raise ValueError("该技能无需容器目标")
        return self


def _rule_view(row):
    return {"id": row.id, **row.data, "enabled": row.enabled,
            "last_evaluated_at": event_at(None, row.last_evaluated_at) if row.last_evaluated_at else None}


@router.get("/rules")
def rules(site=Depends(_owner_site), db: Session = Depends(get_db)):
    return [_rule_view(row) for row in db.query(SiteAlertRule).filter_by(site_id=site.id).order_by(SiteAlertRule.id)]


@router.post("/rules/preview")
def preview(body: RuleIn, end: datetime | None = None, site=Depends(_owner_site), db: Session = Depends(get_db)):
    return site_rules.evaluate(db, site.id, body.model_dump(mode="json"), site_history._stamp(end) or _now())


@router.post("/rules")
@router.put("/rules/{rule_id}")
def save_rule(body: RuleIn, rule_id: str | None = None, site=Depends(_owner_site), db: Session = Depends(get_db)):
    site = lock_site(db, site.id)
    if not site or site.deleted_at:
        raise HTTPException(404, "站点不存在")
    if rule_id:
        row = db.get(SiteAlertRule, rule_id)
        if not row or row.site_id != site.id:
            raise HTTPException(404, "规则不存在")
        condition = {key: getattr(body, key) for key in site_rules.CONDITION_FIELDS}
        if any(row.data.get(key) != value for key, value in condition.items()):
            active = db.query(Incident.data).filter_by(
                tenant_id=site.tenant_id, site_id=site.id, fingerprint="rule:" + rule_id, resolved_at=None,
            ).first()
            if active and condition != active.data.get("rule_condition"):
                raise HTTPException(409, "告警尚未恢复，只能还原告警触发时的指标、路径、阈值和采样条件")
    else:
        if db.query(SiteAlertRule.id).filter_by(site_id=site.id).count() >= 40:
            raise HTTPException(409, "每站最多 40 条规则")
        row = SiteAlertRule(site_id=site.id)
        db.add(row)
    row.data = {**body.model_dump(mode="json", exclude={"enabled"}), "name": redact(body.name)["text"]}
    row.enabled, row.last_evaluated_at = body.enabled, None
    db.commit()
    return _rule_view(row)


class WebhookIn(BaseModel):
    enabled: bool = True
    url: SecretStr | None = Field(default=None, max_length=2048)
    token: SecretStr | None = Field(default=None, max_length=512)


@router.get("/notification-webhook")
def webhook_status(site=Depends(_owner_site)):
    return {"enabled": bool(site.data.get("notification_webhook_enabled"))}


@router.put("/notification-webhook")
def configure_webhook(body: WebhookIn, site=Depends(_owner_site), db: Session = Depends(get_db)):
    prior = read_credential(db, site.tenant_id, site_webhook.WEBHOOK_CREDENTIAL, site.id) or {}
    url = body.url.get_secret_value() if body.url else prior.get("url", "")
    token = body.token.get_secret_value() if body.token else prior.get("token", "")
    if body.enabled:
        try:
            site_webhook.validate(url)
            if "\r" in token or "\n" in token:
                raise ValueError
        except (ValueError, UnicodeError):
            raise HTTPException(422, "请检查公开 HTTPS 通知地址和令牌") from None
    site = lock_site(db, site.id)
    if not site or site.deleted_at:
        raise HTTPException(404, "站点不存在")
    save_credential(db, site.tenant_id, site_webhook.WEBHOOK_CREDENTIAL,
                    {"url": url, "token": token, "enabled": body.enabled}, site.id)
    site.data = {**site.data, "notification_webhook_enabled": body.enabled}
    db.commit()
    return {"enabled": body.enabled}


class SkillIn(BaseModel):
    skill: str = Field(max_length=60)
    incident_id: str | None = Field(default=None, max_length=64)
    target: str | None = Field(default=None, pattern=TARGET)


@router.get("/skills")
def skills(site=Depends(_owner_site)):
    return site_automation.catalog(site.id)


class MCPTokenIn(BaseModel):
    token: SecretStr = Field(max_length=512)


@router.put("/skills/mcp-token")
def save_mcp_token(body: MCPTokenIn, site=Depends(_owner_site), db: Session = Depends(get_db)):
    token = body.token.get_secret_value()
    if "\r" in token or "\n" in token:
        raise HTTPException(422, "请检查 MCP 令牌格式")
    if not site_mcp.available(site.id):
        raise HTTPException(404, "本站点未登记 MCP 服务")
    save_credential(db, site.tenant_id, site_mcp.CREDENTIAL, {"token": token}, site.id)
    db.commit()
    return {"saved": True}


def _enqueue_site_skill(site_id, skill):
    if not site_automation.available_for_site(site_id, skill):
        raise HTTPException(409, "本站点未启用该技能")
    with SessionLocal() as db:
        return site_automation.enqueue_run(db, site_id, skill)


def _run_approval_inputs(site_id, body):
    from app.container import get_container

    with SessionLocal() as db:
        incident = db.get(Incident, body.incident_id) if body.incident_id else None
        if (not incident or incident.site_id != site_id or incident.status != "open"
                or not (incident.kind == "application" or incident.data.get("endpoint"))):
            raise HTTPException(409, "请选择本站点有复测入口的待处置故障")
        incident_id = incident.id
    if body.skill in ("restart_container", "rollback_container") and not body.target:
        raise HTTPException(422, "请选择目标容器")
    if body.skill not in ("restart_container", "rollback_container") and body.target:
        raise HTTPException(422, "该技能无需容器目标")
    params = {"target": body.target} if body.target else {"use_previous": True} if body.skill == "reload_nginx_safe" else {}
    return get_container(), incident_id, params


@router.post("/runs", status_code=202)
async def start_run(body: SkillIn, site: _SiteScope = Depends(_site_scope)):
    from app.services.managed_approval import request_action

    if body.skill in site_automation.READ_SKILLS:
        return await run_in_threadpool(_enqueue_site_skill, site.id, body.skill)
    if body.skill not in site_automation.WRITE_SKILLS:
        raise HTTPException(422, "未知站点技能")
    container, incident_id, params = await run_in_threadpool(_run_approval_inputs, site.id, body)
    ticket = await request_action(container, incident_id, site.tenant_id, site.id, body.skill, params)
    return {"approval": ticket, "incident_id": incident_id}


@router.get("/runs")
def runs(site=Depends(_owner_site), db: Session = Depends(get_db)):
    return [site_automation.run_dict(row) for row in db.query(SiteOperationRun).filter_by(site_id=site.id)
            .order_by(SiteOperationRun.scheduled_at.desc()).limit(60)]


@router.post("/runs/{run_id}/retry", status_code=202)
def retry_run(run_id: str, site=Depends(_owner_site), db: Session = Depends(get_db)):
    row = db.get(SiteOperationRun, run_id)
    if not row or row.site_id != site.id:
        raise HTTPException(404, "运行记录不存在")
    if row.status not in ("failed", "interrupted"):
        raise HTTPException(409, "该任务不可重试")
    return site_automation.enqueue_run(db, site.id, **row.data)


class ScheduleIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=100)
    expression: str = Field(min_length=9, max_length=80)
    timezone: str = Field(default="Asia/Shanghai", min_length=1, max_length=64)
    skill: str = Field(max_length=60)
    enabled: bool = True


def _schedule_view(row):
    return {"id": row.id, **row.data, "next_at": event_at(None, row.next_at) if row.next_at else None}


@router.get("/schedules")
def schedules(site=Depends(_owner_site), db: Session = Depends(get_db)):
    return [_schedule_view(row) for row in db.query(SiteSchedule).filter_by(site_id=site.id).order_by(SiteSchedule.id)]


@router.post("/schedules")
@router.put("/schedules/{schedule_id}")
def save_schedule(body: ScheduleIn, schedule_id: str | None = None, site=Depends(_owner_site), db: Session = Depends(get_db)):
    if body.skill not in site_automation.READ_SKILLS or not site_automation.available_for_site(site.id, body.skill):
        raise HTTPException(422, "该技能无法定时执行")
    try:
        due = next_occurrence(body.expression, body.timezone, _now())
    except (ValueError, ZoneInfoNotFoundError):
        raise HTTPException(422, "请输入有效的五段 Cron 和 IANA 时区") from None
    site = lock_site(db, site.id)
    if not site or site.deleted_at:
        raise HTTPException(404, "站点不存在")
    if schedule_id:
        row = db.get(SiteSchedule, schedule_id)
        if not row or row.site_id != site.id:
            raise HTTPException(404, "定时任务不存在")
    else:
        if db.query(SiteSchedule.id).filter_by(site_id=site.id).count() >= 40:
            raise HTTPException(409, "每站最多 40 个定时任务")
        row = SiteSchedule(site_id=site.id)
        db.add(row)
    row.data = {**body.model_dump(), "name": redact(body.name)["text"]}
    row.next_at = due if body.enabled else None
    db.commit()
    return _schedule_view(row)


@router.post("/schedules/{schedule_id}/run", status_code=202)
def run_now(schedule_id: str, site=Depends(_owner_site), db: Session = Depends(get_db)):
    row = db.get(SiteSchedule, schedule_id)
    if not row or row.site_id != site.id:
        raise HTTPException(404, "定时任务不存在")
    return site_automation.enqueue_run(db, site.id, row.data["skill"])


class RetentionIn(BaseModel):
    days: int = Field(ge=1, le=30)


@router.get("/backups/retention")
def get_retention(site=Depends(_owner_site)):
    return {"days": site.data.get("backup_retention_days", 14)}


@router.put("/backups/retention")
def set_retention(body: RetentionIn, site=Depends(_owner_site), db: Session = Depends(get_db)):
    site = lock_site(db, site.id)
    if not site or site.deleted_at:
        raise HTTPException(404, "站点不存在")
    site.data = {**site.data, "backup_retention_days": body.days}
    db.commit()
    return {"days": body.days}


@router.get("/backups/{backup_id}/download")
def download(backup_id: str, site=Depends(_owner_site), db: Session = Depends(get_db)):
    try:
        path, _ = site_backup.get_archive(db, site.id, backup_id)
    except ValueError as error:
        raise HTTPException(404, str(error)) from None
    return FileResponse(path, filename=f"opspilot-{backup_id}.zip", media_type="application/zip",
                        headers={"Cache-Control": "private, no-store"})


@router.post("/backups/{backup_id}/restore-check", status_code=202)
def restore_check(backup_id: str, site=Depends(_owner_site), db: Session = Depends(get_db)):
    try:
        site_backup.get_archive(db, site.id, backup_id)
    except ValueError as error:
        raise HTTPException(404, str(error)) from None
    return site_automation.enqueue_run(db, site.id, "restore_check", backup_id=backup_id)
