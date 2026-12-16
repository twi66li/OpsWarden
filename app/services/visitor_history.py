"""保存公开演示的合成记录，已有部署按稳定 ID 更新。"""

from datetime import datetime, timedelta

from app.db.models import (
    ApprovalRequest,
    ChatSession,
    Message,
    SupportCase,
    Ticket,
    WebsiteProfile,
    WorkspaceEvent,
)
from app.services.visitor_examples import INCIDENTS
from app.services.visitor_service import DEMO_RECORD_PREFIX, VISITOR_ID, VISITOR_TENANT

HISTORY_VERSION = 5


def stamp(value: str) -> datetime:
    return datetime.fromisoformat(f"2026-{value}") - timedelta(hours=8)


def save_demo_session(db, session_id, title, turns, *, assistant_chat=False, run_id=None):
    session = db.get(ChatSession, session_id)
    if session is not None:
        if (session.tenant_id, session.user_id) != (VISITOR_TENANT, VISITOR_ID):
            raise RuntimeError("演示会话 ID 已被其他账号使用")
        session.title = title
        session.created_at = stamp(turns[0].asked_at)
    else:
        db.add(ChatSession(id=session_id, tenant_id=VISITOR_TENANT, user_id=VISITOR_ID, title=title,
                           assistant_chat=assistant_chat, created_at=stamp(turns[0].asked_at)))
        db.flush()
    messages = db.query(Message).filter_by(session_id=session_id, tenant_id=VISITOR_TENANT).order_by(Message.id).all()
    entries = [(role, content, at) for turn in turns for role, content, at in (
        ("user", turn.question, turn.asked_at), ("assistant", turn.answer, turn.answered_at))]
    for position, (role, content, at) in enumerate(entries):
        if position < len(messages):
            message = messages[position]
        else:
            message = Message(session_id=session_id, tenant_id=VISITOR_TENANT)
            db.add(message)
        message.role, message.content, message.created_at = role, content, stamp(at)
        message.meta = {"run_id": run_id} if run_id and position == len(entries) - 1 else {}


def case_event(db, case_id, title, at):
    existing = db.query(WorkspaceEvent).filter_by(
        tenant_id=VISITOR_TENANT, user_id=VISITOR_ID, resource_type="case", resource_id=case_id, kind="case_created",
    ).first()
    if existing:
        existing.created_at = at
    else:
        db.add(WorkspaceEvent(tenant_id=VISITOR_TENANT, user_id=VISITOR_ID, resource_type="case", resource_id=case_id,
                              kind="case_created", detail={"title": title}, created_at=at))


def ensure_visitor_history(db):
    tenant, owner = VISITOR_TENANT, VISITOR_ID
    for example in INCIDENTS:
        root = DEMO_RECORD_PREFIX + example.key
        case_id, chat_id, approval_id = root + "-case", root + "-chat", root + "-approval"
        previous = db.get(SupportCase, case_id)
        if previous and previous.data.get("demo_history_version") == HISTORY_VERSION:
            continue
        title = example.title
        example_site = db.get(WebsiteProfile, example.site_id)
        save_demo_session(db, case_id, title, example.turns)
        save_demo_session(db, chat_id, example.title, example.turns, assistant_chat=True)
        at, updated_at = stamp(example.turns[0].asked_at), stamp(example.turns[-1].answered_at)
        initial_at = stamp(example.turns[1].asked_at).isoformat()
        evidence = [{"id": "E1", "label": "异常窗口", "kind": "initial", "text": example.evidence,
                     "collected_at": initial_at + "Z", "submitted_at": initial_at}]
        observations = [{"evidence_id": "E1", "line_start": 1, "line_end": len(example.evidence.splitlines()),
                         "quote": example.evidence, "meaning": example.turns[1].answer}]
        if example.verification:
            checked_at = stamp(example.turns[-1].asked_at).isoformat()
            evidence.append({"id": "E2", "label": "处理后复测", "kind": "check_result", "text": example.verification,
                             "collected_at": checked_at + "Z", "submitted_at": checked_at})
            observations.append({"evidence_id": "E2", "line_start": 1, "line_end": len(example.verification.splitlines()),
                                 "quote": example.verification, "meaning": example.turns[-1].answer})
        outcome = example.turns[-1].answer
        report = {"workflow": "diagnose", "summary": outcome, "observations": observations,
                  "hypotheses": [], "missing_info": [], "references": [], "steps": [],
                  "verification": {"verdict": "sample_recovered" if example.verification else "inconclusive",
                                   "evidence_ids": [e["id"] for e in evidence], "reason": outcome}}
        db.merge(SupportCase(session_id=case_id, tenant_id=tenant, user_id=owner, site_id=example_site.id,
                             status="user_resolved" if example.verification else "investigating", severity=example.severity,
                             labels=["模拟业务记录"], created_at=at, updated_at=updated_at,
                             data={"kind": "problem", "profile": example_site.data, "revision": 1, "archived": False,
                                   "impact": example.impact,
                                   "problem": {"symptom": example.title, "endpoint": example.endpoint},
                                   "report": report, "report_hits": [], "evidence": evidence,
                                   "solution": outcome if example.verification else "",
                                   "demo_history_version": HISTORY_VERSION}))
        case_event(db, case_id, title, at)
        review = example.review
        decided = stamp(review.decided_at) if review.decided_at else None
        db.merge(ApprovalRequest(id=approval_id, tenant_id=tenant, session_id=case_id, requested_by=review.requester,
                                 ticket_draft={"title": example.title + "跟进", "description": example.follow_up,
                                               "severity": example.severity, "impact": example.impact,
                                               "change_window": example.change_window, "rollback": example.rollback,
                                               "acceptance": example.acceptance}, status=review.status, created_at=stamp(review.requested_at),
                                 decided_at=decided, decided_by=review.reviewer, comment=review.comment))
        if review.status == "approved":
            db.merge(Ticket(id=root + "-ticket", tenant_id=tenant, session_id=case_id, approval_id=approval_id,
                            title=example.title + "跟进", description=example.follow_up + "\n进展：" + outcome,
                            severity=example.severity, status="resolved" if example.verification else "open",
                            created_by=review.requester, approver=review.reviewer, decision_comment=review.comment,
                            created_at=decided, decided_at=decided))


# 后续批次保留前期基准题，新增当月已出现的故障场景。失败回答保留实际遗漏点。
EVAL_BATCHES = {12: ("12-02 16:00", len(INCIDENTS), {})}
DEMO_RUNS = [{"id":"visitor-eval-2026-12","label":"三站业务案例复核（模拟）","category":"evaluation",
              "question_count":len(INCIDENTS)}]


def visitor_eval_report(run):
    if not any(meta["id"] == run for meta in DEMO_RUNS):
        return None
    at, count, failures = EVAL_BATCHES[int(run[-2:])]
    questions = []
    for example in INCIDENTS[:count]:
        failure = failures.get(example.key)
        questions.append({"id": example.key, "question": example.turns[0].question,
                          "answer": failure or example.turns[1].answer, "status": "failed" if failure else "passed",
                          "evidence": [example.evidence], "program_checks": {"uses_observed_evidence": not failure},
                          "usage": {}})
    return {"id": run, "summary": {"口径": "合成演示样本", "评测时间（北京时间）": f"2026-{at}",
                                   "通过": count - len(failures), "样本": count, "需复核": list(failures)},
            "questions": questions}
