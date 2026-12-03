"""工作台分页协议；旧列表保留给既有脚本，界面使用服务端分页与搜索。"""

from typing import Generic, TypeVar

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import Text, case, cast, func, literal, or_
from sqlalchemy.orm import Session

from app.auth.deps import AuthUser, authenticated_user, get_current_user, workspace_viewer
from app.config import get_settings
from app.db.base import get_db
from app.db.models import (
    ApprovalRequest,
    ApprovalTicket,
    ChatSession,
    Document,
    Incident,
    RemediationRequest,
    SupportCase,
    Ticket,
    WebsiteProfile,
)
from app.services.case_service import case_item, case_recoveries
from app.services.knowledge_access import personal_read_namespaces
from app.services.visitor_service import DEMO_DRILL_PREFIX, DEMO_RECORD_PREFIX

router = APIRouter(prefix="/api/workspace", tags=["workspace"])
T = TypeVar("T")


class PageResult(BaseModel, Generic[T]):
    items: list[T]
    total: int
    page: int
    page_size: int


class CaseItem(BaseModel):
    model_config = ConfigDict(extra="allow")
    id: str
    title: str
    status: str
    severity: str
    archived: bool
    created_at: str


class SiteItem(BaseModel):
    model_config = ConfigDict(extra="allow")
    id: str
    name: str
    doc_ids: list[str]


class SessionItem(BaseModel):
    id: str
    title: str
    created_at: str


class PageQuery(BaseModel):
    page: int = Field(default=1, ge=1)
    page_size: int = Field(default=20, ge=1, le=100)
    q: str = Field(default="", max_length=200)
    site_id: str | None = None
    status: str | None = None
    case_kind: str | None = None
    archived: bool | None = None
    severity: str | None = None
    environment: str | None = Field(default=None, max_length=30)
    group: str | None = Field(default=None, max_length=80)
    owner: str | None = Field(default=None, max_length=80)


def read_page(kind, params, user, db):
    if kind == "cases":
        query = (
            db.query(SupportCase, ChatSession)
            .join(ChatSession)
            .filter(
                SupportCase.tenant_id == user.tenant_id,
                SupportCase.user_id == user.user_id,
                ChatSession.deleted_at.is_(None),
            )
        )
        if params.site_id:
            query = query.filter(SupportCase.site_id == params.site_id)
        if params.case_kind:
            query = query.filter(func.coalesce(SupportCase.data["kind"].as_string(), "problem") == params.case_kind)
            if params.case_kind == "problem":
                query = query.filter(SupportCase.data["draft"].as_boolean().is_not(True))
        if params.severity:
            query = query.filter(SupportCase.severity == params.severity)
        archived = or_(
            SupportCase.status == "saved",
            SupportCase.data["archived"].as_boolean().is_(True),
            SupportCase.data["saved"].as_boolean().is_(True),
        )
        if params.archived is not None:
            query = query.filter(archived.is_(params.archived))
        normalized = case(
            (
                SupportCase.status == "saved",
                case(
                    (
                        SupportCase.data["report"]["verification"]["verdict"].as_string() == "sample_recovered",
                        "sample_recovered",
                    ),
                    else_="investigating",
                ),
            ),
            else_=SupportCase.status,
        )
        if params.status:
            query = query.filter(normalized == params.status)
        if params.q:
            query = query.filter(
                or_(
                    ChatSession.title.icontains(params.q, autoescape=True),
                    SupportCase.data["problem"]["symptom"].as_string().icontains(params.q, autoescape=True),
                    SupportCase.data["report"]["summary"].as_string().icontains(params.q, autoescape=True),
                    cast(SupportCase.data, Text).icontains(params.q, autoescape=True),
                    cast(SupportCase.labels, Text).contains(params.q, autoescape=True),
                )
            )
        query = query.order_by(SupportCase.created_at.desc(), SupportCase.session_id.desc())

    elif kind == "sites":
        query = db.query(WebsiteProfile).filter_by(tenant_id=user.tenant_id, user_id=user.user_id, deleted_at=None)
        if params.environment:
            query = query.filter(func.coalesce(WebsiteProfile.data["environment"].as_string(), "unknown") == params.environment)
        for key in ("group", "owner"):
            value = getattr(params, key)
            if value:
                query = query.filter(WebsiteProfile.data[key].as_string().icontains(value, autoescape=True))
        if params.q:
            query = query.filter(
                or_(
                    *[
                        WebsiteProfile.data[key].as_string().icontains(params.q, autoescape=True)
                        for key in ("name", "url", "framework", "deployment", "database", "versions", "notes", "group", "owner")
                    ]
                )
            )
        query = query.order_by(WebsiteProfile.created_at.desc(), WebsiteProfile.id.desc())

        def serialize(row):
            return {"id": row.id, **row.data}
    elif kind == "sessions":
        personal = db.query(SupportCase.session_id).filter_by(tenant_id=user.tenant_id, user_id=user.user_id)
        query = db.query(ChatSession).filter(
            ChatSession.tenant_id == user.tenant_id,
            ChatSession.user_id == user.user_id,
            ChatSession.assistant_chat.is_(False),
            ChatSession.deleted_at.is_(None),
            ChatSession.id.notin_(personal),
        )
        if user.is_guest:
            query = query.filter(ChatSession.id.startswith(DEMO_DRILL_PREFIX) if get_settings().drill_enabled else False)
        if params.q:
            query = query.filter(ChatSession.title.icontains(params.q, autoescape=True))
        query = query.order_by(ChatSession.created_at.desc(), ChatSession.id.desc())

        def serialize(row):
            return {"id": row.id, "title": row.title, "created_at": row.created_at.isoformat()}
    elif kind == "documents":
        query = db.query(Document).filter(Document.tenant_id.in_(personal_read_namespaces(user)), Document.deleted_at.is_(None))
        if params.q:
            query = query.filter(Document.title.icontains(params.q, autoescape=True))
        query = query.order_by(Document.created_at.desc(), Document.id.desc())

        def serialize(row):
            return {
                "id": row.id,
                "title": row.title,
                "source": row.source,
                "chunk_count": row.chunk_count,
                "active_version_id": row.active_version_id,
                "owned": row.created_by == user.user_id,
            }
    elif kind in ("approvals", "tickets", "remediations"):
        if kind == "remediations" and not get_settings().drill_enabled:
            raise HTTPException(404, "当前环境未开放故障演练")
        model = {"approvals": ApprovalRequest, "tickets": Ticket, "remediations": RemediationRequest}[kind]
        query = db.query(model).filter_by(tenant_id=user.tenant_id)
        if user.is_guest:
            query = query.filter(model.id.startswith(DEMO_RECORD_PREFIX))
        if params.status:
            query = query.filter(model.status == params.status)
        if params.q:
            field = (
                model.title
                if hasattr(model, "title")
                else model.reason
                if hasattr(model, "reason")
                else cast(model.ticket_draft, Text)
            )
            query = query.filter(field.icontains(params.q, autoescape=True))
        query = query.order_by(model.created_at.desc(), model.id.desc())

        def serialize(row):
            data = {c.name: getattr(row, c.name) for c in model.__table__.columns}
            for key, value in data.items():
                if hasattr(value, "isoformat"):
                    data[key] = value.isoformat()
            if kind == "approvals":
                data["approval_id"] = row.id
            if kind == "remediations":
                data["action_label"] = "关闭演练故障注入"
            if user.is_guest:
                return data
            if kind == "approvals":
                from app.services.preflight import evaluate_ticket_preflight

                data["preflight"] = evaluate_ticket_preflight(
                    row.ticket_draft,
                    requested_by=row.requested_by,
                    approver_username=user.username,
                    approver_role=user.role,
                    strict_four_eyes=get_settings().strict_four_eyes,
                )
            if kind == "remediations":
                from app.services.preflight import evaluate_remediation_preflight

                settings = get_settings()
                data["preflight"] = evaluate_remediation_preflight(
                    row.action,
                    service=row.service,
                    tenant_id=row.tenant_id,
                    requested_by=row.requested_by,
                    approver_username=user.username,
                    approver_role=user.role,
                    remediation_enabled=settings.drill_remediation_enabled,
                    strict_four_eyes=settings.strict_four_eyes,
                )
            return data
    else:
        raise HTTPException(404, "列表不存在")
    total = query.order_by(None).count()
    rows = query.offset((params.page - 1) * params.page_size).limit(params.page_size).all()
    if kind == "cases":
        recoveries = case_recoveries(db, user, [c.session_id for c, _ in rows])

        def serialize(row):
            return {**case_item(*row), "recovery": recoveries.get(row[0].session_id)}

    if kind == "sites":
        from app.services.maintenance_service import site_summaries
        from app.services.webhook_service import public_site_data

        summaries = site_summaries(db, user, rows)

        def serialize(row):
            return {"id": row.id, **public_site_data(row.data), **summaries[row.id]}

    return {
        "items": [serialize(row) for row in rows],
        "total": total,
        "page": params.page,
        "page_size": params.page_size,
    }


@router.get("/pending-work")
def pending_work(params: PageQuery = Depends(), user: AuthUser = Depends(get_current_user), db: Session = Depends(get_db)):
    drafts = db.query(
        ApprovalRequest.id.label("id"), literal("draft").label("kind"),
        func.coalesce(ApprovalRequest.ticket_draft["title"].as_string(), "跟进工单").label("title"),
        ApprovalRequest.created_at.label("created_at"),
    ).filter_by(tenant_id=user.tenant_id, status="pending")
    if user.is_guest:
        drafts = drafts.filter(ApprovalRequest.id.startswith(DEMO_RECORD_PREFIX))
    repairs = (db.query(
        Incident.id, literal("repair"),
        func.coalesce(Incident.data["classification"].as_string(), Incident.data["rule_name"].as_string(),
                      ApprovalTicket.action), ApprovalTicket.created_at,
    ).join(ApprovalTicket, ApprovalTicket.incident_id == Incident.id)
        .join(WebsiteProfile, WebsiteProfile.id == Incident.site_id)
        .filter(Incident.tenant_id == user.tenant_id, ApprovalTicket.tenant_id == user.tenant_id,
                WebsiteProfile.user_id == user.user_id, WebsiteProfile.deleted_at.is_(None),
                ApprovalTicket.status == "pending", Incident.status == "awaiting_approval"))
    items = drafts.union_all(repairs).subquery()
    query = db.query(items)
    if params.q:
        query = query.filter(items.c.title.icontains(params.q, autoescape=True))
    total = query.count()
    rows = (query.order_by(items.c.created_at.desc(), items.c.kind, items.c.id)
            .offset((params.page - 1) * params.page_size).limit(params.page_size))
    return {"items": [dict(row._mapping) for row in rows], "total": total,
            "page": params.page, "page_size": params.page_size}


@router.get("/cases", response_model=PageResult[CaseItem])
def cases(params: PageQuery = Depends(), user: AuthUser = Depends(get_current_user), db: Session = Depends(get_db)):
    return read_page("cases", params, user, db)


@router.get("/sites", response_model=PageResult[SiteItem])
def sites(params: PageQuery = Depends(), user: AuthUser = Depends(get_current_user), db: Session = Depends(get_db)):
    return read_page("sites", params, user, db)


@router.get("/sessions", response_model=PageResult[SessionItem])
def sessions(params: PageQuery = Depends(), user: AuthUser = Depends(get_current_user), db: Session = Depends(get_db)):
    return read_page("sessions", params, user, db)


@router.get("/{kind}", response_model=PageResult[dict])
def other(
    kind: str, params: PageQuery = Depends(), user: AuthUser = Depends(authenticated_user), db: Session = Depends(get_db)
):
    return read_page(kind, params, user if kind == "documents" else workspace_viewer(user), db)
