"""站点助手的请求去重、断线恢复与会话持久化。"""

import asyncio
import hashlib
import logging
from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import update
from sqlalchemy.exc import SQLAlchemyError
from starlette.concurrency import run_in_threadpool

from app.config import get_settings
from app.db.base import SessionLocal
from app.db.models import AgentRun, AgentRunEvent, ApprovalTicket, ChatSession, Incident, Message, User, _now, _uuid
from app.services.assistant_quota import admit_chat
from app.services.chat_service import get_history, get_session
from app.services.support_evidence import redact

ASSIST_QUESTION_LIMIT = 2000
_STREAM_TIMEOUT = timedelta(minutes=2)
logger = logging.getLogger(__name__)


def _renew_assist(assist_attempt):
    run_id, attempt = assist_attempt
    with SessionLocal() as db:
        updated = db.execute(update(AgentRun).where(
            AgentRun.id == run_id, AgentRun.attempt == attempt,
            AgentRun.mode == "site_assist", AgentRun.status == "streaming",
        ).values(updated_at=_now())).rowcount
        db.commit()
        return bool(updated)


async def assist_heartbeat(assist_attempt, stop):
    # 模型等待首个 token 时也要续期；已被接管的旧协程不能续期新一轮。
    interval = min(get_settings().task_heartbeat_interval_seconds, _STREAM_TIMEOUT.total_seconds() / 3)
    while True:
        await asyncio.sleep(interval)
        try:
            # 复用接口的数据库线程池，避免长模型调用占满 asyncio 默认线程池时续租排队。
            if not await run_in_threadpool(_renew_assist, assist_attempt):
                stop.set()
                return
        except SQLAlchemyError as exc:
            logger.warning("assist_heartbeat_failed run_id=%s type=%s", assist_attempt[0], type(exc).__name__)


def _assist_tickets(db, run, site_name):
    from app.services.managed_approval import ticket_dict

    tickets = []
    for ticket_id in run.data.get("approval_ids", []):
        ticket = db.get(ApprovalTicket, ticket_id)
        incident = db.get(Incident, ticket.incident_id)
        tickets.append({**ticket_dict(ticket), "site_id": incident.site_id, "site_name": site_name,
                        "reason": incident.data["classification"]})
    return tickets


def save_assist(user, site_id, body, assist_attempt, site_name, output, steps, hits, summary):
    """失去写入权时返回 None，正常完成但未建单时返回空列表。"""
    from app.services.managed_approval import lock_assist_run

    with SessionLocal() as db:
        if body.session_id:
            thread = db.query(ChatSession).filter_by(
                id=body.session_id, tenant_id=user.tenant_id, user_id=user.user_id, deleted_at=None, assistant_chat=True,
            ).with_for_update().first()
            if not thread:
                return None
        run_id, attempt = assist_attempt
        run = lock_assist_run(db, run_id)
        if (not run or run.status != "streaming" or run.attempt != attempt or run.tenant_id != user.tenant_id
                or run.session_id != (body.session_id or "") or run.data["managed_site_id"] != site_id):
            return None
        return _finish_assist(db, run, body, site_name, output, steps, hits, summary)


def _finish_assist(db, run, body, site_name, output, steps, hits, summary):
    site_id = run.data["managed_site_id"]
    approval_tickets = _assist_tickets(db, run, site_name)
    run.updated_at = _now()
    run.status = summary.get("status", "completed")
    if not output and not approval_tickets:
        run.status = "interrupted"
    if not body.session_id or (not output and not approval_tickets):
        db.commit()
        return approval_tickets
    output = output or "已提交受控运维审批工单，请核对下方工单卡片后决定是否执行。"
    incident_id = body.incident_id or next((t.get("incident_id") for t in approval_tickets if t.get("incident_id")), None)
    run.data = {**run.data, "incident_id": incident_id}
    run.event_seq = len(steps)
    for index, step in enumerate(steps, 1):
        db.add(AgentRunEvent(run_id=run.id, tenant_id=run.tenant_id, seq=index, kind=step["type"], detail=step))
    observations = [step.get("message") or " · ".join(filter(None, [step.get("name"), step.get("summary")]))
                    for step in steps if step["type"] in ("phase", "tool")]
    trace = {
        **summary,
        "steps": [step for step in steps if step["type"] in ("phase", "plan_round", "plan_round_end", "tool_plan")],
        "tools": [step for step in steps if step["type"] == "tool"],
    }
    assistant_meta = {
        "run_id": run.id, "incident_id": incident_id, "incident_snapshot": bool(body.incident_id),
        "managed_site_id": site_id, "observations": observations, "hits": hits, "trace": trace,
        "allow_actions": body.allow_actions,
    }
    if approval_tickets:
        assistant_meta["approval_tickets"] = list(approval_tickets)
    db.add_all([Message(tenant_id=run.tenant_id, session_id=run.session_id, role="user", content=redact(body.question)["text"],
                        meta={"managed_site_id": site_id}),
                Message(tenant_id=run.tenant_id, session_id=run.session_id, role="assistant", content=output,
                        meta=assistant_meta)])
    db.commit()
    return approval_tickets


def has_active_assist(db, tenant_id, session_id):
    """持有会话锁时调用。让过期任务失去续租及写入权，原请求重试时仍可补存工单。"""
    streams = db.query(AgentRun).filter_by(
        tenant_id=tenant_id, session_id=session_id, mode="site_assist", status="streaming",
    ).with_for_update().all()
    for stream in streams:
        if stream.updated_at > _now() - _STREAM_TIMEOUT:
            return True
        stream.status = "interrupted"
        if stream.data.get("approval_ids"):
            stream.data = {**stream.data, "pending_ticket_replay": True}
    return False


def _replay_events(run, tickets):
    if not run.session_id and not tickets:
        text = "该请求已结束。无会话模式不保存回答，无法回放，请使用新的请求编号重新提问。"
        return [
            {"type": "token", "text": text, "delta": text},
            {"type": "done", "summary": {"status": run.status, "replayed": True, "answer_available": False}},
        ]
    return [{"type": "approval_ticket", "ticket": ticket} for ticket in tickets] + [{"type": "done"}]


def reserve_assist(db, user, site_id, body, site_name, *, greeting):
    """返回本轮执行编号、历史和回放事件。回放列表非 None 时无需再次调用模型。"""
    if user.is_guest or not body.request_id:
        raise HTTPException(403, "该会话无法保存站点诊断")
    session_id, request_id = body.session_id or "", body.request_id
    if session_id:
        if not greeting:
            admit_chat(db, user, session_id)
        # 问候语也要去重，但不占新会话额度。
        db.execute(update(ChatSession).where(
            ChatSession.id == session_id, ChatSession.tenant_id == user.tenant_id, ChatSession.user_id == user.user_id,
        ).values(id=ChatSession.id))
        thread = get_session(db, user.tenant_id, session_id, user.user_id)
        if not thread or not thread.assistant_chat:
            raise HTTPException(404, "会话不存在")
    else:
        # 无会话时仅登记请求与工单，不创建对话或保存问答。按用户隔离空会话下的唯一键。
        db.execute(update(User).where(User.id == user.user_id, User.tenant_id == user.tenant_id).values(id=User.id))
        request_id = hashlib.sha256(f"{user.tenant_id}:{user.user_id}:{request_id}".encode()).hexdigest()
    # 未指定回放阶段的请求沿用旧摘要，支持升级前的同号重试。
    excluded = {"history"} if body.preapproval else {"history", "preapproval"}
    if body.log_selection is None:
        excluded.add("log_selection")
    digest = hashlib.sha256(body.model_dump_json(exclude=excluded).encode()).hexdigest()
    run = db.query(AgentRun).filter_by(tenant_id=user.tenant_id, session_id=session_id,
                                      request_id=request_id).with_for_update().first()
    if run:
        if (run.mode != "site_assist" or run.data.get("managed_site_id") != site_id
                or run.data.get("request_digest", digest) != digest):
            raise HTTPException(409, "请求编号已用于其他问题")
        if run.status == "streaming" and run.updated_at > _now() - _STREAM_TIMEOUT:
            raise HTTPException(409, "该请求正在处理中，请稍后查看会话")
        saved_ticket = run.status == "interrupted" and run.data.get("approval_ids") and not run.data.get("pending_ticket_replay")
        if saved_ticket or run.status not in ("streaming", "interrupted"):
            return None, [], _replay_events(run, _assist_tickets(db, run, site_name))
    if session_id:
        active = db.query(AgentRun.id).filter_by(tenant_id=user.tenant_id, session_id=session_id).filter(
            AgentRun.status.in_(("running", "cancel_requested")),
        ).first()
        if active or has_active_assist(db, user.tenant_id, session_id):
            raise HTTPException(409, "本会话已有执行中的请求，请稍后重试")
    if run:
        if run.data.get("approval_ids"):
            # 补写也会改变历史。先确认会话空闲，再在原事务内补写消息并恢复状态。
            run.data = {k: v for k, v in run.data.items() if k != "pending_ticket_replay"}
            tickets = _finish_assist(db, run, body, site_name, "", [], [], {"status": "interrupted"})
            return None, [], _replay_events(run, tickets)
        run.attempt += 1
    else:
        run = AgentRun(
            id=_uuid(), tenant_id=user.tenant_id, session_id=session_id, request_id=request_id,
            mode="site_assist", attempt=1,
            data={"managed_site_id": site_id, "incident_id": body.incident_id, "request_digest": digest},
        )
        db.add(run)
    run.status = "streaming"
    run.updated_at = _now()
    assist_attempt = (run.id, run.attempt)
    history = []
    if session_id:
        history = [{"role": row["role"], "content": redact(row["content"])["text"][:2400]}
                   for row in get_history(db, session_id, limit=6, managed_site_id=site_id, generic_chat=site_id is None)]
    db.commit()
    return assist_attempt, history, None
