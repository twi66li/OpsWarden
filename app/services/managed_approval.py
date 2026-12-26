"""审批状态机、执行前重检和操作后复测。"""

import asyncio
import hashlib
import json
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
from app.db.models import (
    AgentRun,
    ApprovalTicket,
    ChatSession,
    Incident,
    IncidentEvidence,
    Message,
    SiteAlertRule,
    User,
    WebsiteProfile,
    _now,
    _uuid,
)
from app.executor import NodeUnavailable
from app.executor.approval import sign_approval
from app.executor.wss import executor
from app.services.credentials import SITE_CREDENTIAL, read_credential
from app.services.http_probe import probe_url
from app.services.incident_notifications import enqueue
from app.services.managed_guardrails import automatic_policy, check_dispatch, require_writes
from app.services.support_evidence import redact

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
        "decided_by": ticket.decided_by, "expires_at": ticket.expires_at.isoformat() + "Z",
        "result": {k: v for k, v in ticket.result.items() if k != "_lease_until"},
    }


def _find(incident_id):
    with SessionLocal() as db:
        incident = db.get(Incident, incident_id)
        if not incident:
            return None
        ticket = db.query(ApprovalTicket).filter_by(tenant_id=incident.tenant_id, incident_id=incident.id).first()
        return ticket_dict(ticket) if ticket else None


def _proposal_allowed(db, incident, site, *, skill=None, target=None):
    from app.services.site_history import _stamp

    rule = db.get(SiteAlertRule, incident.data.get("rule_id"))
    if not rule or rule.site_id != site.id or not rule.enabled:
        return False
    muted_until = _stamp(rule.data.get("muted_until"))
    return (automatic_policy(site) in ("L2", "L3") and not (muted_until and muted_until > _now())
            and rule.data.get("skill") == skill and rule.data.get("target") == target
            and all(rule.data.get(k) == v for k, v in incident.data.get("rule_condition", {}).items()))


def require_automatic_policy(db, ticket, incident, site):
    if not ticket.result.get("automatic"):
        return
    if automatic_policy(site) != "L3":
        raise HTTPException(423, "站点已静默或自动处置权限已变更")
    if incident.kind == "rule" and not _proposal_allowed(
        db, incident, site, skill=ticket.action, target=ticket.params.get("target"),
    ):
        raise HTTPException(423, "告警规则已停用、静默或变更，自动处置已停止")


def lock_assist_run(db, run_id):
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(AgentRun).where(AgentRun.id == run_id).values(id=AgentRun.id))
    return db.get(AgentRun, run_id, with_for_update=True)


def _existing_chat_ticket(db, incident):
    previous = db.get(Incident, incident.id)
    if not previous:
        return None
    if (previous.tenant_id != incident.tenant_id or previous.site_id != incident.site_id
            or previous.data.get("request_digest") != incident.data["request_digest"]):
        raise HTTPException(409, "请求编号已用于其他提案")
    ticket = db.query(ApprovalTicket).filter_by(tenant_id=incident.tenant_id, incident_id=incident.id).one()
    return ticket_dict(ticket)


def _create(container, incident_id, action, params, state_hash, *, automatic=False, proposal=None,
            chat_incident=None, assist_attempt=None, manual_user_id=None):
    with SessionLocal() as db:
        run = None
        session_id = None
        if chat_incident is not None:
            tenant_id = chat_incident.tenant_id
            session_id = chat_incident.data["session_id"]
            if "request_digest" in chat_incident.data:
                # 与助手首轮登记保持相同锁顺序，覆盖无会话及并发首次提交。
                db.execute(update(User).where(User.id == manual_user_id, User.tenant_id == tenant_id).values(id=User.id))
                if existing := _existing_chat_ticket(db, chat_incident):
                    return existing
            if session_id:
                # 先锁会话再锁运行记录，删除提交后不再允许写入新工单。
                active = update(ChatSession).where(
                    ChatSession.id == session_id, ChatSession.tenant_id == tenant_id,
                    ChatSession.deleted_at.is_(None), ChatSession.assistant_chat.is_(True),
                )
                if manual_user_id:
                    active = active.where(ChatSession.user_id == manual_user_id)
                if not db.execute(active.values(id=ChatSession.id)).rowcount:
                    raise HTTPException(409, "该轮对话已结束，请重新发起提案")
        if assist_attempt:
            run_id, attempt = assist_attempt
            run = lock_assist_run(db, run_id)
            if (not run or run.mode != "site_assist" or run.status != "streaming" or run.attempt != attempt
                    or run.tenant_id != chat_incident.tenant_id or run.session_id != (chat_incident.data["session_id"] or "")
                    or run.data["managed_site_id"] != chat_incident.site_id):
                raise HTTPException(409, "该轮对话已结束，请重新发起提案")
            for previous_id in run.data.get("approval_ids", []):
                previous = db.get(ApprovalTicket, previous_id)
                if previous.action == action and previous.params == params:
                    return ticket_dict(previous)
        if chat_incident is not None:
            incident = chat_incident
            db.add(incident)
        else:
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
        if automatic and incident.kind == "rule" and not _proposal_allowed(
            db, incident, site, skill=action, target=params.get("target"),
        ):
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
        if chat_incident is not None:
            db.flush()
        db.add(ticket)
        if run:
            run.data = {**run.data, "approval_ids": [*run.data.get("approval_ids", []), ticket_id]}
        if proposal:
            if proposal.get("reason"):
                proposal = {**proposal, "reason": redact(proposal["reason"])["text"]}
            ticket.result = {"proposal": proposal}
        incident.status = "awaiting_approval"
        incident.data = {**incident.data, "notified": False}
        if manual_user_id and session_id:
            db.flush()
            payload = {**ticket_dict(ticket), "site_id": site.id, "site_name": site.data.get("name", "站点"),
                       "reason": incident.data["classification"]}
            target = params.get("target")
            desc = f"已提交受控运维审批工单：{ACTION_LABELS[action]}" + (f"（目标：{target}）" if target else "")
            db.add(Message(
                tenant_id=incident.tenant_id, session_id=session_id, role="assistant",
                content=desc + "。请核对现场状态 Hash 后点击「同意并执行自愈」。",
                meta={"managed_site_id": site.id, "approval_tickets": [payload]},
            ))
        db.commit()
        return ticket_dict(ticket)


ACTION_LABELS = {
    "restart_container": "重启容器",
    "reload_nginx_safe": "安全重载 Nginx",
    "rollback_container": "回滚容器版本",
    "cleanup_temp_logs": "清理临时日志",
}


async def request_chat_action(container, tenant_id, site_id, action, target=None, *, reason="", session_id=None,
                              assist_attempt=None, manual_user_id=None, request_id=None):
    if action not in ACTION_LABELS:
        raise HTTPException(422, "不支持的白名单动作")
    if action in ("restart_container", "rollback_container") and not target:
        raise HTTPException(422, "重启或回滚容器必须提供白名单目标容器")
    if action not in ("restart_container", "rollback_container") and target:
        raise HTTPException(422, "该动作不需要指定目标容器")
    await asyncio.to_thread(check_dispatch, tenant_id, site_id)
    params = ({"target": target} if target else
              {"use_previous": True} if action == "reload_nginx_safe" else {})
    label = ACTION_LABELS[action]
    safe_reason = redact(reason or "")["text"].strip()
    title = safe_reason[:160] or (f"对话提议：{label} ({target})" if target else f"对话提议：{label}")
    incident = Incident(
        id=_uuid(), tenant_id=tenant_id, site_id=site_id, fingerprint=f"chat:{site_id}:{_uuid()[:12]}",
        kind="chat_action", severity="P2", status="open",
        data={"source": "assistant_chat", "classification": title, "reason": safe_reason[:240],
              "session_id": session_id, "notified": True, "analysis_complete": True, "allow_healthy_precheck": True},
    )
    if request_id and manual_user_id:
        key = f"chat-approval:{tenant_id}:{manual_user_id}:{request_id}"
        incident.id = hashlib.sha256(key.encode()).hexdigest()[:32]
        content = json.dumps([site_id, session_id, action, target, reason])
        incident.data["request_digest"] = hashlib.sha256(content.encode()).hexdigest()

        def replay():
            with SessionLocal() as db:
                return _existing_chat_ticket(db, incident)

        # 已提交的工单可直接取回，即使此时节点已经离线。
        if existing := await asyncio.to_thread(replay):
            return {**existing, "site_id": site_id, "reason": title}
    checked = await action_state(tenant_id, site_id, action, params)
    if not checked.get("state_hash"):
        # 节点检查期间，同号提案可能已由另一个请求提交。
        if request_id and manual_user_id and (existing := await asyncio.to_thread(replay)):
            return {**existing, "site_id": site_id, "reason": title}
        raise HTTPException(409, "站点 Agent 未确认该动作或目标不在白名单内")
    ticket = await asyncio.to_thread(_create, container, incident.id, action, params, checked["state_hash"],
                                     chat_incident=incident, assist_attempt=assist_attempt, manual_user_id=manual_user_id)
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
        rule = snap.data.get("rule", {})
        runtime = snap.data.get("approval_precheck", {})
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
        busy = db.query(Incident.site_id).join(ApprovalTicket, ApprovalTicket.incident_id == Incident.id).filter(
            ApprovalTicket.status == "running")
        return [row.id for row in db.query(ApprovalTicket.id).join(Incident, Incident.id == ApprovalTicket.incident_id)
                .filter(ApprovalTicket.status == "queued", Incident.site_id.not_in(busy))
                .order_by(ApprovalTicket.created_at, ApprovalTicket.id).limit(8)]


def _lease_until():
    return (_now() + timedelta(seconds=get_settings().task_lease_seconds)).isoformat()


def _claim(ticket_id):
    from app.services.incident_service import lock_site

    with SessionLocal() as db:
        won = db.execute(update(ApprovalTicket).where(ApprovalTicket.id == ticket_id, ApprovalTicket.status == "queued")
                         .values(status="running")).rowcount
        if not won:
            return None
        ticket = db.get(ApprovalTicket, ticket_id)
        incident = db.get(Incident, ticket.incident_id)
        site = lock_site(db, incident.site_id)
        if db.query(ApprovalTicket.id).join(Incident, Incident.id == ApprovalTicket.incident_id).filter(
            Incident.site_id == site.id, ApprovalTicket.status == "running", ApprovalTicket.id != ticket.id,
        ).first():
            return None
        if site.deleted_at or ticket.expires_at <= _now():
            ticket.status = "expired"
            incident.status = "needs_review"
            db.commit()
            return None
        try:
            require_writes(db, ticket.tenant_id)
            if ticket.result.get("proposal") and not _proposal_allowed(db, incident, site):
                raise HTTPException(423, "站点策略或告警规则已变更，请重新核对提案")
            require_automatic_policy(db, ticket, incident, site)
        except HTTPException as exc:
            ticket.status = "blocked"
            ticket.result = {**ticket.result, "trace": [
                {"phase": "blocked", "at": _now().isoformat() + "Z", "message": exc.detail},
            ]}
            incident.status = "needs_review"
            db.commit()
            return None
        ticket.result = {**ticket.result, "_lease_until": _lease_until()}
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


def _running(db, ticket_id):
    # 工单只允许领取一次，任何终态都不能重新进入 running。
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(ApprovalTicket).where(ApprovalTicket.id == ticket_id).values(id=ApprovalTicket.id))
    return db.query(ApprovalTicket).filter_by(id=ticket_id, status="running").with_for_update().first()


def _renew(ticket_id, trace):
    with SessionLocal() as db:
        ticket = _running(db, ticket_id)
        if not ticket or ticket.result["_lease_until"] <= _now().isoformat():
            return False
        ticket.result = {**ticket.result, "_lease_until": _lease_until(), "trace": trace}
        db.commit()
        return True


def _interrupted(message):
    return {"phase": "interrupted", "at": _now().isoformat() + "Z", "message": message}


def _outcome(ticket_id, status, trace):
    with SessionLocal() as db:
        ticket = _running(db, ticket_id)
        if not ticket:
            return
        if ticket.result["_lease_until"] <= _now().isoformat():
            status = "uncertain"
            if not trace or trace[-1]["phase"] != "interrupted":
                trace = [*trace, _interrupted("执行租约已过期，请人工核对现场")]
        incident = db.get(Incident, ticket.incident_id)
        ticket.status = status
        ticket.result = {**ticket_dict(ticket)["result"], "trace": trace}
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
        lease = ApprovalTicket.result["_lease_until"].as_string()
        ids = db.query(ApprovalTicket.id).filter(ApprovalTicket.status == "running",
                                                lease.is_(None) | (lease <= _now().isoformat())).all()
    for (ticket_id,) in ids:
        with SessionLocal() as db:
            ticket = _running(db, ticket_id)
            if not ticket:
                continue
            until = ticket.result.get("_lease_until")
            if until is None:
                # 滚动升级时给旧版执行器留出完成时间。
                ticket.result = {**ticket.result, "_lease_until": (_now() + timedelta(minutes=5)).isoformat()}
                db.commit()
                continue
            if until > _now().isoformat():
                continue
            ticket.status = "uncertain"
            trace = [*ticket.result.get("trace", []), _interrupted("执行中断，请人工核对现场")]
            ticket.result = {**ticket_dict(ticket)["result"], "trace": trace}
            incident = db.get(Incident, ticket.incident_id)
            incident.status = "needs_review"
            enqueue(db, incident, "outcome", trace[-1]["message"])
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
    if not await asyncio.to_thread(_renew, record["id"], trace.copy()):
        return "uncertain"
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
        if not await asyncio.to_thread(_renew, record["id"], trace.copy()):
            return "uncertain"
        rollback = {"snapshot_id": result["snapshot_id"]}
        token = sign_approval(secret, _uuid(), site, "restore_snapshot", rollback, result["state_hash"])
        restored = await executor.execute_remediation(tenant, site, "restore_snapshot", rollback, token)
        note("rollback", restored=restored.get("restored") is True)
        return "rolled_back" if restored.get("restored") else "failed"
    return "failed"


async def _repair_with_heartbeat(record, trace):
    settings = get_settings()
    interval = min(settings.task_heartbeat_interval_seconds, settings.task_lease_seconds / 3)
    task = asyncio.create_task(_repair(record, trace))
    try:
        while not task.done():
            done, _ = await asyncio.wait([task], timeout=interval)
            if not done and not await asyncio.to_thread(_renew, record["id"], trace.copy()):
                return "uncertain"
        return task.result()
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


async def process_pending(container):
    for ticket_id in await asyncio.to_thread(_pending):
        record = await asyncio.to_thread(_claim, ticket_id)
        if not record:
            continue
        trace = []
        try:
            status = await _repair_with_heartbeat(record, trace)
        except asyncio.CancelledError:
            trace.append(_interrupted("执行已中断，请人工核对现场"))
            try:
                await asyncio.to_thread(_outcome, ticket_id, "uncertain", trace)
            except Exception as exc:
                # 保存失败时由过期租约恢复，不能吞掉 Worker 的关停信号。
                logger.warning("approval_cancel_save_failed ticket_id=%s type=%s", ticket_id, type(exc).__name__)
            raise
        except HTTPException as exc:
            status = "blocked"
            trace.append({"phase": "blocked", "at": _now().isoformat() + "Z", "message": exc.detail})
        except Exception as exc:
            status = "uncertain"
            trace.append({"phase": "error", "at": _now().isoformat() + "Z",
                          "type": type(exc).__name__, "message": "请人工核对最终现场"})
        await asyncio.to_thread(_outcome, ticket_id, status, trace)


async def run_approvals(container):
    while True:
        try:
            await asyncio.to_thread(reconcile_interrupted)
            await process_pending(container)
        except Exception as exc:
            logger.warning("managed_approval_tick_failed type=%s", type(exc).__name__)
        await asyncio.sleep(5)
