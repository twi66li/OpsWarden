"""保存公开演示的合成记录，已有部署按稳定 ID 更新。"""

import hashlib
from datetime import datetime, timedelta

from app.db.models import (
    ApprovalRequest,
    ChatSession,
    Document,
    DocumentChunk,
    DocumentParent,
    DocumentVersion,
    Message,
    SupportCase,
    Tenant,
    Ticket,
    WebsiteProfile,
    WorkspaceEvent,
)
from app.services.knowledge_access import personal_namespace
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


DEMO_DOCS = (
    (
        "visitor-demo-doc-nginx",
        "商城网关与上游发布清单 v2",
        "mall-nginx-upstream-v2.md",
        "08-05 14:20",
        "## 1. 上游端口与健康检查\n"
        "- 主站 API 容器监听 `8000`，宿主机回环映射 `127.0.0.1:18000`，Nginx 统一代理 `/api/` 与前端静态页。\n"
        "- 发布前先执行 `curl -fsS http://127.0.0.1:18000/ready` 确认数据库、Milvus 与缓存全绿，再切流量。\n\n"
        "## 2. 502 / 504 快速排查顺序\n"
        "- 若 Nginx error.log 报 `111: Connection refused`，优先核对容器在线状态与监听端口，不盲目拉大 `proxy_read_timeout`。\n"
        "- SSE 接口必须保留 `proxy_buffering off` 与 `proxy_read_timeout 300s`。\n\n"
        "## 3. 回滚与复测核对\n"
        "- 回滚后对 `/orders` 与 `/ready` 连续发起 3 次只读探针，确认状态码 200 且耗时回落至 120 ms 内。",
    ),
    (
        "visitor-demo-doc-postgres",
        "PostgreSQL 连接池与慢查询巡检手册",
        "postgres-pool-runbook.md",
        "09-12 11:10",
        "## 1. 连接池配额基线\n"
        "- 本地/演示库 `max_connections=30`，单副本业务池 `5+3=8` + LangGraph 检查点池 `4`，合计不超过 12，给管理连接预留 6。\n"
        "- 遇到 `QueuePool limit reached` 时，先查异常分支是否未归还 Session，再核对慢 SQL。\n\n"
        "## 2. 活动会话与长事务检查\n"
        "- 使用只读 SQL 检查 `pg_stat_activity` 中 `idle in transaction` 数量与持续时间。\n"
        "- 未定位泄漏前禁止直接加倍连接池上限，防止耗尽数据库总连接。\n\n"
        "## 3. 恢复验收标准\n"
        "- 同并发复测 30 笔请求全部 200，压测结束后 3 分钟内活跃连接回落到基线水位。",
    ),
    (
        "visitor-demo-doc-export",
        "报表导出与对账任务值班 SOP",
        "billing-export-sop.md",
        "10-18 16:40",
        "## 1. 大报表队列隔离原则\n"
        "- 导出超过 5 万行的账单任务走独立异步队列，避免占用短请求 worker 导致接口整体排队。\n"
        "- 监控按文件尺寸分组记录 P95，不能用小报表样本代替全队列结论。\n\n"
        "## 2. 外部对账接口限流处理\n"
        "- 渠道返回 HTTP 429 时严格遵循响应头 `Retry-After` 退避，禁止高频重试放大错误率。\n\n"
        "## 3. 值班交接清单\n"
        "- 每次处理完导出积压后，将异常窗口日志、审批记录和 3 次复测结果归档至对应问题记录。",
    ),
)


def _ensure_visitor_docs(db) -> None:
    ns = personal_namespace(VISITOR_ID)
    if not db.get(Tenant, ns):
        db.add(Tenant(id=ns, name="公开演示私有资料"))
        db.flush()
    for doc_id, title, filename, created_str, content in DEMO_DOCS:
        ver_id = doc_id + "-v1"
        at = stamp(created_str)
        sections = [part.strip() for part in content.split("\n\n") if part.strip()]
        digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
        doc = db.get(Document, doc_id)
        if doc is None:
            db.add(
                Document(
                    id=doc_id,
                    tenant_id=ns,
                    title=title,
                    source=f"demo/{filename}",
                    content=content,
                    chunk_count=len(sections),
                    active_version_id=ver_id,
                    created_by=VISITOR_ID,
                    created_at=at,
                )
            )
            db.flush()
        elif doc.active_version_id != ver_id or doc.chunk_count != len(sections):
            doc.title, doc.content, doc.chunk_count, doc.active_version_id = title, content, len(sections), ver_id

        ver = db.get(DocumentVersion, ver_id)
        pages = [{"page": 1, "text": content}]
        if ver is None:
            db.add(
                DocumentVersion(
                    id=ver_id,
                    tenant_id=ns,
                    doc_id=doc_id,
                    number=1,
                    filename=filename,
                    content_hash=digest,
                    original_path="",
                    parser="markdown",
                    status="ready",
                    progress=100,
                    pages=pages,
                    warnings=["公开演示预置手册，仅用于只读浏览与排查对照。"],
                    index_config={"demo": True},
                    created_at=at,
                    updated_at=at,
                )
            )
            db.flush()

        for idx, section in enumerate(sections):
            parent_id = f"{ver_id}:p{idx}"
            chunk_id = f"{ver_id}:c{idx}"
            heading = section.splitlines()[0].lstrip("# ").strip()
            location = {"heading_path": [heading], "page_start": 1, "page_end": 1}
            if db.get(DocumentParent, parent_id) is None:
                db.add(
                    DocumentParent(
                        id=parent_id,
                        tenant_id=ns,
                        doc_id=doc_id,
                        version_id=ver_id,
                        text=section,
                        location=location,
                    )
                )
            if db.get(DocumentChunk, chunk_id) is None:
                db.add(
                    DocumentChunk(
                        id=chunk_id,
                        tenant_id=ns,
                        doc_id=doc_id,
                        version_id=ver_id,
                        parent_id=parent_id,
                        payload={
                            "chunk_id": chunk_id,
                            "doc_id": doc_id,
                            "doc_title": title,
                            "source": f"demo/{filename}",
                            "source_name": filename,
                            "text": section,
                            "chunk_index": idx,
                            "version_id": ver_id,
                            "version": 1,
                            "parent_id": parent_id,
                            "content_type": "text",
                            "parser": "markdown",
                            **location,
                        },
                    )
                )


def ensure_visitor_history(db):
    tenant, owner = VISITOR_TENANT, VISITOR_ID
    _ensure_visitor_docs(db)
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
