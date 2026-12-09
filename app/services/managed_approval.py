"""审批状态机、执行前重检和操作后复测。"""

import asyncio
import logging
from datetime import timedelta
from typing import TypedDict
from urllib.parse import urlsplit, urlunsplit

from fastapi import HTTPException
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt
from sqlalchemy import update

from app.config import get_settings
from app.db.base import SessionLocal
from app.db.models import ApprovalTicket, Incident, IncidentEvidence, SiteAlertRule, WebsiteProfile, _now, _uuid
from app.executor import NodeUnavailable
from app.executor.approval import sign_approval
from app.executor.wss import executor
from app.services.credentials import SITE_CREDENTIAL, read_credential
from app.services.http_probe import probe_url
from app.services.incident_notifications import enqueue
from app.services.managed_guardrails import automatic_policy, check_dispatch, require_writes

logger = logging.getLogger(__name__)


class ApprovalState(TypedDict, total=False):
    ticket_id: str
    approved: bool


def _wait_for_decision(state):
    return {"approved": bool(interrupt({"ticket_id": state["ticket_id"]}))}


def _graph(container):
    builder = StateGraph(ApprovalState)
    builder.add_node("approval_gate", _wait_for_decision)
    builder.add_edge(START, "approval_gate")
    builder.add_edge("approval_gate", END)
    return builder.compile(checkpointer=container.graph.checkpointer)


def ticket_dict(ticket):
    return {
        "id": ticket.id, "incident_id": ticket.incident_id, "action": ticket.action,
        "params": ticket.params, "expected_state_hash": ticket.expected_state_hash, "status": ticket.status,
        "decided_by": ticket.decided_by, "expires_at": ticket.expires_at.isoformat() + "Z", "result": ticket.result,
    }


def _find(incident_id):
    with SessionLocal() as db:
        incident = db.get(Incident, incident_id)
        if not incident:
            return None
        ticket = db.query(ApprovalTicket).filter_by(tenant_id=incident.tenant_id, incident_id=incident.id).first()
        return ticket_dict(ticket) if ticket else None


def _proposal_allowed(db, incident, site):
    from app.services.site_history import _stamp

    rule = db.get(SiteAlertRule, incident.data.get("rule_id"))
    if not rule or rule.site_id != site.id or not rule.enabled:
        return False
    muted_until = _stamp(rule.data.get("muted_until"))
    return (automatic_policy(site) in ("L2", "L3") and not (muted_until and muted_until > _now())
            and not rule.data.get("skill") and all(rule.data.get(k) == v for k, v in
                                                   incident.data.get("rule_condition", {}).items()))


def _create(container, incident_id, action, params, state_hash, *, automatic=False, proposal=None):
    with SessionLocal() as db:
        incident = db.get(Incident, incident_id, with_for_update=True)
        if not incident or incident.status != "open" or incident.data.get("demo") is True:
            return None
        require_writes(db, incident.tenant_id)
        site = db.get(WebsiteProfile, incident.site_id)
        if not site or site.deleted_at:
            return None
        policy = automatic_policy(site)
        if proposal and not _proposal_allowed(db, incident, site):
            return None
        if automatic and policy not in ("L2", "L3"):
            return None
        ticket_id = _uuid()
        thread_id = "managed-" + ticket_id
        ticket = ApprovalTicket(id=ticket_id, tenant_id=incident.tenant_id, incident_id=incident.id,
                                action=action, params=params, expected_state_hash=state_hash,
                                thread_id=thread_id, expires_at=_now() + timedelta(hours=24))
        config = {"configurable": {"thread_id": thread_id}}
        _graph(container).invoke({"ticket_id": ticket.id}, config)
        if automatic and policy == "L3" and action == "cleanup_temp_logs":
            _graph(container).invoke(Command(resume=True), config)
            ticket.status = "queued"
            ticket.result = {"automatic": True, "decision_at": _now().isoformat() + "Z"}
        db.add(ticket)
        if proposal:
            ticket.result = {"proposal": proposal}
        incident.status = "awaiting_approval"
        incident.data = {**incident.data, "notified": False}
        db.commit()
        return ticket_dict(ticket)


ACTION_LABELS = {
    "restart_container": "重启容器",
    "reload_nginx_safe": "安全重载 Nginx",
    "rollback_container": "回滚容器版本",
    "cleanup_temp_logs": "清理临时日志",
}


def _create_chat_incident(tenant_id, site_id, action, target, reason, session_id=None):
    with SessionLocal() as db:
        label = ACTION_LABELS.get(action, action)
        title = (reason or "").strip()[:160] or (f"对话提议：{label} ({target})" if target else f"对话提议：{label}")
        incident = Incident(
            tenant_id=tenant_id,
            site_id=site_id,
            fingerprint=f"chat:{site_id}:{_uuid()[:12]}",
            kind="chat_action",
            severity="P2",
            status="open",
            data={
                "source": "assistant_chat",
                "classification": title,
                "reason": (reason or "").strip()[:240],
                "session_id": session_id,
                "notified": True,
                "analysis_complete": True,
                "allow_healthy_precheck": True,
            },
        )
        db.add(incident)
        db.commit()
        return incident.id, title


async def request_chat_action(container, tenant_id, site_id, action, target=None, *, reason="", session_id=None):
    if action not in ACTION_LABELS:
        raise HTTPException(422, "不支持的白名单动作")
    if action in ("restart_container", "rollback_container") and not target:
        raise HTTPException(422, "重启或回滚容器必须提供白名单目标容器")
    if action not in ("restart_container", "rollback_container") and target:
        raise HTTPException(422, "该动作不需要指定目标容器")
    await asyncio.to_thread(check_dispatch, tenant_id, site_id)
    params = ({"target": target} if target else
              {"use_previous": True} if action == "reload_nginx_safe" else {})
    checked = await action_state(tenant_id, site_id, action, params)
    if not checked.get("state_hash"):
        raise HTTPException(409, "站点 Agent 未确认该动作或目标不在白名单内")
    incident_id, title = await asyncio.to_thread(_create_chat_incident, tenant_id, site_id, action, target, reason, session_id)
    ticket = await asyncio.to_thread(_create, container, incident_id, action, params, checked["state_hash"], automatic=False)
    if ticket is None:
        raise HTTPException(409, "创建审批工单失败，请稍后重试")
    return {**ticket, "site_id": site_id, "reason": title}


async def request_action(container, incident_id, tenant_id, site_id, action, params, *, automatic=False):
    await asyncio.to_thread(check_dispatch, tenant_id, site_id)
    checked = await action_state(tenant_id, site_id, action, params)
    if not checked.get("state_hash"):
        raise HTTPException(409, "站点 Agent 未确认该动作及目标")
    ticket = await asyncio.to_thread(_create, container, incident_id, action, params, checked["state_hash"],
                                     automatic=automatic)
    if ticket is None:
        raise HTTPException(409, "当前问题已有工单或已关闭")
    return ticket


async def propose_from_report(container, incident_id, tenant_id, site_id, report):
    from app.services.maintenance_timeline import _utc_event_time

    proposal = report.get("repair_proposal")
    if not proposal:
        return None
    with SessionLocal() as db:
        snap = db.get(IncidentEvidence, incident_id)
        if not snap or snap.data.get("site_id") != site_id:
            return None
        runtime, rule = snap.data.get("route_runtime", {}), snap.data.get("rule", {})
        if (not runtime.get("target") or proposal["target"] != runtime["target"] or not rule.get("path")
                or runtime.get("path") != rule["path"] or rule.get("samples", 0) < 2):
            return None
        action = proposal["action"]
        if action == "restart_container" and runtime.get("status") in ("dead", "exited"):
            expected = runtime.get("restart_hash")
        elif action == "rollback_container" and runtime.get("status") == "running":
            created, alarm = _utc_event_time(runtime.get("created_at")), _utc_event_time(rule.get("until"))
            if (not runtime.get("stable_image") or runtime["stable_image"] == runtime.get("image") or not created
                    or not alarm or not timedelta(0) <= alarm - created <= timedelta(minutes=10)):
                return None
            expected = runtime.get("rollback_hash")
        else:
            return None
    live = await executor.execute_readonly(tenant_id, site_id, "inspect_site_topology", {"route_path": rule["path"]})
    key = "restart_hash" if action == "restart_container" else "rollback_hash"
    if not expected or live.get("target") != proposal["target"] or live.get(key) != expected:
        return None
    return await asyncio.to_thread(_create, container, incident_id, action, {"target": proposal["target"]},
                                   expected, proposal={**proposal, "path": rule["path"]})


async def suggest(container, incident_id, tenant_id, site_id, observation):
    previous = await asyncio.to_thread(_find, incident_id)
    if previous:
        return previous
    for event in observation.get("events", []):
        if event["kind"] not in ("container_exited", "container_oom"):
            continue
        params = {"target": event["target"]}
        state = await action_state(tenant_id, site_id, "restart_container", params)
        if state.get("container", {}).get("status") in ("exited", "dead"):
            return await asyncio.to_thread(_create, container, incident_id, "restart_container", params,
                                           state["state_hash"], automatic=True)
    params = {"use_previous": True}
    state = await action_state(tenant_id, site_id, "reload_nginx_safe", params)
    if state.get("has_previous") and state.get("config_changed"):
        return await asyncio.to_thread(_create, container, incident_id, "reload_nginx_safe", params,
                                       state["state_hash"], automatic=True)
    return None


async def action_state(tenant_id, site_id, action, params):
    try:
        return await executor.execute_readonly(tenant_id, site_id, "get_action_state", {"action": action, "params": params})
    except NodeUnavailable:
        return {}


def decide(container, db, ticket_id, user, approved):
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(ApprovalTicket).where(ApprovalTicket.id == ticket_id).values(id=ApprovalTicket.id))
    result = (
        db.query(ApprovalTicket, Incident)
        .join(Incident, ApprovalTicket.incident_id == Incident.id)
        .join(WebsiteProfile, WebsiteProfile.id == Incident.site_id)
        .filter(ApprovalTicket.id == ticket_id, ApprovalTicket.tenant_id == user.tenant_id,
                Incident.tenant_id == user.tenant_id, WebsiteProfile.tenant_id == user.tenant_id,
                WebsiteProfile.user_id == user.user_id, WebsiteProfile.deleted_at.is_(None))
        .with_for_update(of=ApprovalTicket)
        .first()
    )
    if result is None:
        raise HTTPException(404, "审批单不存在")
    ticket, incident = result
    if incident.data.get("demo") is True:
        raise HTTPException(403, "演示审批仅供查看")
    if approved:
        require_writes(db, user.tenant_id)
    if ticket.status != "pending":
        if ticket.decided_by and approved != (ticket.status != "rejected"):
            raise HTTPException(409, "已有审批决定，请刷新工单")
        return ticket_dict(ticket)
    if ticket.expires_at <= _now():
        ticket.status = "expired"
        incident.status = "needs_review"
        db.commit()
        return ticket_dict(ticket)
    graph = _graph(container)
    config = {"configurable": {"thread_id": ticket.thread_id}}
    snapshot = graph.get_state(config)
    decision = graph.invoke(Command(resume=approved), config) if snapshot.next else snapshot.values
    if not snapshot.next and "approved" not in decision:
        raise HTTPException(409, "审批挂起检查点已失效，请重新发起审批工单")
    if decision.get("approved") is not approved:
        raise HTTPException(409, "已有审批决定，请刷新工单")
    ticket.status = "queued" if approved else "rejected"
    ticket.decided_by = user.user_id
    ticket.result = {**ticket.result, "decision_at": _now().isoformat() + "Z"}
    if not approved:
        incident.status = "needs_review"
    db.commit()
    return ticket_dict(ticket)


def _pending():
    with SessionLocal() as db:
        return [row.id for row in db.query(ApprovalTicket).filter_by(status="queued").limit(8)]


def _claim(ticket_id):
    with SessionLocal() as db:
        won = db.execute(update(ApprovalTicket).where(ApprovalTicket.id == ticket_id, ApprovalTicket.status == "queued")
                         .values(status="running")).rowcount
        if not won:
            return None
        ticket = db.get(ApprovalTicket, ticket_id)
        incident = db.get(Incident, ticket.incident_id)
        site = db.get(WebsiteProfile, incident.site_id)
        if site.deleted_at or ticket.expires_at <= _now():
            ticket.status = "expired"
            incident.status = "needs_review"
            db.commit()
            return None
        try:
            require_writes(db, ticket.tenant_id)
            if ticket.result.get("proposal") and not _proposal_allowed(db, incident, site):
                raise HTTPException(423, "站点策略或告警规则已变更，请重新核对提案")
            if ticket.result.get("automatic") and automatic_policy(site) != "L3":
                raise HTTPException(423, "站点已静默或自动处置权限已变更")
        except HTTPException as exc:
            ticket.status = "blocked"
            ticket.result = {**ticket.result, "trace": [
                {"phase": "blocked", "at": _now().isoformat() + "Z", "message": exc.detail},
            ]}
            incident.status = "needs_review"
            db.commit()
            return None
        health_url = site.data.get("url", "")
        url = health_url
        if incident.kind == "rule" and (endpoint := incident.data.get("endpoint")):
            parts = urlsplit(url)
            url = urlunsplit((parts.scheme, parts.netloc, endpoint, "", ""))
        record = {**ticket_dict(ticket), "tenant_id": site.tenant_id, "site_id": site.id,
                  "url": url, "health_url": health_url, "metric": (incident.data.get("rule_result") or {}).get("metric"),
                  "rule_id": incident.data.get("rule_id"), "rule_condition": incident.data.get("rule_condition"),
                  "aggregate_rule": not incident.data.get("endpoint"), "site_name": site.data.get("name", "站点"),
                  "allow_healthy_precheck": bool(incident.data.get("allow_healthy_precheck"))}
        db.commit()
        return record


def _secret(tenant_id, site_id):
    with SessionLocal() as db:
        credential = read_credential(db, tenant_id, SITE_CREDENTIAL, site_id)
    return credential["secret"] if credential else None


def _outcome(ticket_id, status, trace):
    with SessionLocal() as db:
        ticket = db.get(ApprovalTicket, ticket_id, with_for_update=True)
        incident = db.get(Incident, ticket.incident_id)
        ticket.status = status
        ticket.result = {**ticket.result, "trace": trace}
        if status == "succeeded":
            incident.status = "resolved"
            incident.resolved_at = _now()
            enqueue(db, incident, "recovery", "处置成功，外部探针和容器复测通过。")
        elif status == "awaiting_metric":
            incident.status = "needs_review"
            enqueue(db, incident, "outcome", "授权动作已执行，等待原告警规则窗口复测。")
        else:
            incident.status = "needs_review"
            enqueue(db, incident, "outcome", f"处置状态 {status}，请查阅执行轨迹。")
        db.commit()


def reconcile_interrupted():
    with SessionLocal() as db:
        for ticket in db.query(ApprovalTicket).filter_by(status="running"):
            ticket.status = "uncertain"
            ticket.result = {"trace": [{"phase": "interrupted", "message": "控制面重启，请重新核对现场"}]}
            db.get(Incident, ticket.incident_id).status = "needs_review"
        db.commit()


async def _probe(url):
    try:
        result = await asyncio.to_thread(probe_url, url)
        return {"state": result["state"], "status": result.get("http_status"), "timeout": bool(result.get("timed_out"))}
    except (OSError, ValueError):
        return {"state": "unknown"}


def _current_rule(record):
    from app.services.site_rules import evaluate

    with SessionLocal() as db:
        rule = db.get(SiteAlertRule, record.get("rule_id")) if record.get("rule_id") else None
        if not rule or rule.site_id != record["site_id"] or not rule.enabled:
            return {"status": "unavailable"}
        condition = record.get("rule_condition") or {}
        if any(rule.data.get(key) != value for key, value in condition.items()):
            return {"status": "changed"}
        return evaluate(db, rule.site_id, rule.data, _now())


async def _repair(record, trace):
    def note(phase, **detail):
        trace.append({"phase": phase, "at": _now().isoformat() + "Z", **detail})

    tenant, site, action, params = (record[key] for key in ("tenant_id", "site_id", "action", "params"))
    prior, state = await asyncio.gather(_probe(record["url"]), action_state(tenant, site, action, params))
    async def health_comparison():
        url = record.get("health_url")
        if not url or url == record["url"]:
            return {}
        return {"health_path": urlsplit(url).path or "/", "health_probe": await _probe(url)}

    path = urlsplit(record["url"]).path or "/"
    if record.get("result", {}).get("proposal"):
        live = await executor.execute_readonly(tenant, site, "inspect_site_topology", {"route_path": path})
        rule_now = await asyncio.to_thread(_current_rule, record)
        if live.get("target") != params["target"] or rule_now["status"] in ("unavailable", "changed", "recovered"):
            note("stale", message="业务路由、告警规则或故障状态已变化")
            return "stale"
    window_rule = bool(record.get("metric") and (record["metric"] != "http_5xx" or record.get("aggregate_rule")))
    rule_check = await asyncio.to_thread(_current_rule, record) if window_rule else None
    abnormal = rule_check["status"] == "firing" if rule_check else prior["state"] == "abnormal" or prior.get("timeout")
    note("precheck", probe=prior, path=path, state_hash=state.get("state_hash"),
         **({"metric_result": rule_check} if rule_check else {}), **await health_comparison())
    current = state.get("state_hash")
    require_abnormal = not record.get("allow_healthy_precheck")
    if not current or current != record["expected_state_hash"] or (
        require_abnormal and not abnormal
    ):
        note("stale", message="线上状态已变化或无法证实故障仍存在，原方案失效")
        return "stale"
    secret = await asyncio.to_thread(_secret, tenant, site)
    if not secret:
        return "failed"
    token = sign_approval(secret, record["id"], site, action, params, current)
    result = await executor.execute_remediation(tenant, site, action, params, token)
    note("execution", snapshot_id=result.get("snapshot_id"), state_hash=result.get("state_hash"))
    await asyncio.sleep(get_settings().managed_retest_wait_seconds)
    samples = [await _probe(record["url"]), await _probe(record["url"])]
    post = await executor.execute_readonly(tenant, site, "list_containers", {})
    targets = [row for row in post["containers"] if not params.get("target") or row["name"] == params["target"]]
    healthy = bool(targets) and all(row["status"] == "running" for row in targets)
    version = {}
    if action == "rollback_container" and state.get("stable_image"):
        observed = await action_state(tenant, site, action, params)
        actual = observed.get("container", {}).get("image")
        version = {"expected_image": state["stable_image"], "actual_image": actual,
                   "image_verified": actual == state["stable_image"]}
    note("retest", path=path, samples=samples, containers_healthy=healthy, **version, **await health_comparison())
    if healthy and version.get("image_verified", True) and all(item["state"] == "normal" for item in samples):
        # 延迟、水位和全站比例必须等待原规则窗口恢复，HTTP 200 不能替代其阈值。
        if window_rule:
            note("metric_review", message="动作已执行；等待原告警指标达到恢复阈值", metric=record["metric"])
            return "awaiting_metric"
        return "succeeded"
    if result.get("reversible") and result.get("snapshot_id") and result.get("state_hash"):
        rollback = {"snapshot_id": result["snapshot_id"]}
        token = sign_approval(secret, _uuid(), site, "restore_snapshot", rollback, result["state_hash"])
        restored = await executor.execute_remediation(tenant, site, "restore_snapshot", rollback, token)
        note("rollback", restored=restored.get("restored") is True)
        return "rolled_back" if restored.get("restored") else "failed"
    return "failed"


async def process_pending(container):
    for ticket_id in await asyncio.to_thread(_pending):
        record = await asyncio.to_thread(_claim, ticket_id)
        if not record:
            continue
        trace = []
        try:
            status = await _repair(record, trace)
        except HTTPException as exc:
            status = "blocked"
            trace.append({"phase": "blocked", "message": exc.detail})
        except Exception as exc:
            status = "uncertain"
            trace.append({"phase": "error", "type": type(exc).__name__, "message": "请人工核对最终现场"})
        await asyncio.to_thread(_outcome, ticket_id, status, trace)
