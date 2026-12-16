"""知识库接口：文档入库 / 查询 / 检索（支持 dense/bm25/hybrid 三种模式对比）。"""

import hashlib
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from fastapi.responses import FileResponse
from pydantic import Field
from sqlalchemy import func, select, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.api.schemas import DocumentIn, SearchIn
from app.auth.deps import AuthUser, authenticated_user, get_current_user, require_workspace_user, workspace_viewer
from app.container import get_container
from app.db.base import SessionLocal, get_db, run_with_sqlite_retry
from app.db.models import Document, DocumentChunk, DocumentParent, DocumentVersion, Tenant, User
from app.services import kb_service
from app.services.assistant_quota import check_upload, model_allowance
from app.services.budget import BudgetExceededError
from app.services.cache import check_rate_limit
from app.services.ingestion_service import enqueue
from app.services.knowledge_access import kb_fingerprint, personal_namespace, readable_namespaces
from app.services.visitor_handbooks import HANDBOOK_IDS
from app.services.visitor_service import VISITOR_ID

router = APIRouter(prefix="/api/kb", tags=["knowledge-base"])
UPLOADS_PER_MINUTE = 10
RETRIEVALS_PER_MINUTE = 30
FILE_VERSIONS_PER_NAMESPACE = 50


def require_retrieval_allowance(user: AuthUser = Depends(get_current_user)) -> AuthUser:
    if not check_rate_limit(get_container().cache, f"kb-retrieval:{user.user_id}", RETRIEVALS_PER_MINUTE):
        raise HTTPException(429, "资料检索过于频繁，请一分钟后重试")
    return user


def _version_dict(version, doc):
    return {
        "id": version.id,
        "version_id": version.id,
        "doc_id": version.doc_id,
        "number": version.number,
        "filename": version.filename,
        "content_hash": version.content_hash,
        "parser": version.parser,
        "status": version.status,
        "progress": version.progress,
        "error": version.error,
        "warnings": version.warnings,
        "index_config": version.index_config,
        "active": doc.active_version_id == version.id,
        "created_at": version.created_at.isoformat(),
        "has_original_file": bool(version.original_path),
    }


def _get_version(db, version_id, user, *, public_handbook=False):
    version = db.get(DocumentVersion, version_id)
    published = (
        public_handbook and version is not None and version.doc_id in HANDBOOK_IDS
        and version.tenant_id == personal_namespace(VISITOR_ID)
        and version.status == "ready" and (version.index_config or {}).get("demo") is True
    )
    if version is None or (version.tenant_id not in readable_namespaces(user) and not published):
        raise HTTPException(404, "知识版本不存在")
    return version, db.get(Document, version.doc_id)


@router.post("/documents/upload", status_code=202)
def upload_document(
    file: UploadFile = File(...),
    title: str = Form(""),
    doc_id: str = Form(""),
    parsed_file: UploadFile | None = File(None),
    user: AuthUser = Depends(require_workspace_user),
    db: Session = Depends(get_db),
):
    return store_upload(file, title, doc_id, parsed_file, user, db)


def store_upload(file: UploadFile, title: str, doc_id: str, parsed_file: UploadFile | None, user: AuthUser, db: Session,
                 *, bind_site_id: str | None = None):
    container = get_container()
    if not check_rate_limit(container.cache, f"kb-upload:{user.user_id}", UPLOADS_PER_MINUTE):
        raise HTTPException(429, "资料上传过于频繁，请一分钟后重试")
    version_id = uuid.uuid4().hex

    def persist():
        try:
            file.file.seek(0)
            if parsed_file:
                parsed_file.file.seek(0)
            return _store_upload(file, title, doc_id, parsed_file, user, db, version_id, container, bind_site_id)
        except OperationalError:
            db.rollback()
            raise

    result = run_with_sqlite_retry(persist)
    if not result.get("duplicate"):
        enqueue(version_id, container)
    return result


def _require_idle_document(db, doc_id):
    running = db.query(DocumentVersion.id).filter(
        DocumentVersion.doc_id == doc_id, DocumentVersion.status.notin_(["ready", "failed"]),
    ).first()
    if running:
        raise HTTPException(409, "该文档已有入库任务，请等待完成后再上传版本或重试")


def _store_upload(file, title, doc_id, parsed_file, user, db, version_id, container, bind_site_id=None):
    filename = Path((file.filename or "").replace("\\", "/")).name
    if len(filename) > 200 or Path(filename).suffix.lower() not in (".pdf", ".md", ".txt"):
        raise HTTPException(400, "请上传PDF、Markdown或TXT文件，文件名不超过200字符")
    data = file.file.read(10 * 1024 * 1024 + 1)
    parsed_data = parsed_file.file.read(10 * 1024 * 1024 + 1) if parsed_file else b""
    if not data or len(data) > 10 * 1024 * 1024 or len(parsed_data) > 10 * 1024 * 1024:
        raise HTTPException(400, "原文件和解析文件各不超过10MB，原文件不能为空")
    if user.is_guest:
        from io import BytesIO

        from pypdf import PdfReader

        if Path(filename).suffix.lower() != ".pdf" or parsed_file:
            raise HTTPException(400, "访客仅可上传原始 PDF 文件")
        try:
            pdf = PdfReader(BytesIO(data))
            pages = 0 if pdf.is_encrypted else len(pdf.pages)
        except Exception as exc:
            raise HTTPException(400, "无法读取 PDF，请检查文件格式") from exc
        if not 1 <= pages <= 20:
            raise HTTPException(400, "访客 PDF 须为未加密的 1–20 页文档")
    if parsed_file and (Path(filename).suffix.lower() != ".pdf" or not parsed_data):
        raise HTTPException(400, "MinerU解析结果必须与原PDF一同上传")
    title = title.strip() or Path(filename).stem
    if len(title) > 200:
        raise HTTPException(400, "标题不超过200字符")
    digest = hashlib.sha256(data).hexdigest()
    input_hash = hashlib.sha256(data + b"\0" + parsed_data).hexdigest()
    personal = user.tenant_id == personal_namespace(user.user_id)
    if personal:
        db.execute(update(User).where(User.id == user.user_id).values(id=User.id))
    namespace = db.query(Tenant.id).filter_by(id=user.tenant_id).with_for_update().first()
    if namespace is None and personal:
        namespace = Tenant(id=user.tenant_id, name="个人网站手册")
        db.add(namespace)
        db.flush()
    if namespace is None:
        raise HTTPException(404, "资料空间不存在")
    site = None
    if bind_site_id:
        from app.services.incident_service import lock_site

        site = lock_site(db, bind_site_id)
        if site is None or site.deleted_at or not personal or site.user_id != user.user_id:
            raise HTTPException(404, "站点不存在")
        previous = db.query(Document).filter_by(tenant_id=user.tenant_id, source=filename, deleted_at=None).first()
        doc_id = previous.id if previous else ""
        if len(site.data.get("doc_ids", [])) >= 20 and doc_id not in site.data["doc_ids"]:
            raise HTTPException(409, "站点已绑定 20 份资料，请先在站点设置中调整")
    existing = db.query(DocumentVersion).filter_by(tenant_id=user.tenant_id, content_hash=digest).all()
    for version in existing:
        if db.get(Document, version.doc_id).deleted_at is not None:
            continue
        if (not doc_id and not site or version.doc_id == doc_id) and version.index_config.get("input_hash") == input_hash:
            if site and version.doc_id not in site.data.get("doc_ids", []):
                site.data = {**site.data, "doc_ids": [*site.data.get("doc_ids", []), version.doc_id]}
                db.commit()
            return {**_version_dict(version, db.get(Document, version.doc_id)), "duplicate": True}
    check_upload(db, user)
    # 已移出检索的版本仍占用原文件存储，计入上限。
    if db.query(DocumentVersion).filter_by(tenant_id=user.tenant_id).count() >= FILE_VERSIONS_PER_NAMESPACE:
        raise HTTPException(409, "资料空间已达到上传版本上限")
    if doc_id:
        doc = (
            db.query(Document).filter_by(id=doc_id, tenant_id=user.tenant_id, deleted_at=None).with_for_update().first()
        )
        if not doc:
            raise HTTPException(404, "文档不存在")
        _require_idle_document(db, doc_id)
    else:
        doc = Document(tenant_id=user.tenant_id, title=title, content="", source=filename, created_by=user.user_id)
        db.add(doc)
        db.flush()
    number = (db.query(func.max(DocumentVersion.number)).filter_by(doc_id=doc.id).scalar() or 0) + 1
    folder = Path(container.settings.kb_storage_path).resolve() / user.tenant_id / version_id
    folder.mkdir(parents=True, exist_ok=True)
    original = folder / ("original" + Path(filename).suffix.lower())
    original.write_bytes(data)
    parsed_path = ""
    if parsed_file:
        parsed = folder / "content_list.json"
        parsed.write_bytes(parsed_data)
        parsed_path = str(parsed)
    version = DocumentVersion(
        id=version_id,
        tenant_id=user.tenant_id,
        doc_id=doc.id,
        number=number,
        filename=filename,
        content_hash=digest,
        original_path=str(original),
        parsed_path=parsed_path,
        index_config={"input_hash": input_hash, **({"visitor_pdf": True} if user.is_guest else {})},
    )
    db.add(version)
    if site and doc.id not in site.data.get("doc_ids", []):
        site.data = {**site.data, "doc_ids": [*site.data.get("doc_ids", []), doc.id]}
    db.commit()
    return _version_dict(version, doc)


@router.get("/versions/{version_id}")
def get_version(version_id: str, user: AuthUser = Depends(authenticated_user)):
    with SessionLocal() as db:
        version, doc = _get_version(db, version_id, user, public_handbook=True)
        chunks = db.scalars(select(DocumentChunk).filter_by(version_id=version.id, tenant_id=version.tenant_id)).all()
        return {**_version_dict(version, doc), "pages": version.pages, "chunks": [c.payload for c in chunks]}


@router.get("/versions/{version_id}/file")
def get_original(version_id: str, user: AuthUser = Depends(authenticated_user)):
    with SessionLocal() as db:
        version, _ = _get_version(db, version_id, user, public_handbook=True)
        original_path = version.original_path
        filename = version.filename
    if not Path(original_path).is_file():
        raise HTTPException(404, "原文件不存在，请检查持久卷")
    return FileResponse(original_path, filename=filename, media_type="application/octet-stream")


@router.get("/versions/{version_id}/status")
def version_status(version_id: str, user: AuthUser = Depends(authenticated_user)):
    with SessionLocal() as db:
        version, doc = _get_version(db, version_id, user, public_handbook=True)
        return _version_dict(version, doc)


@router.post("/versions/{version_id}/retry", status_code=202)
def retry_version(version_id: str, user: AuthUser = Depends(get_current_user), db: Session = Depends(get_db)):
    version, doc = _get_version(db, version_id, user)
    if version.tenant_id not in (user.tenant_id, personal_namespace(user.user_id)):
        raise HTTPException(403, "无权修改共享文档")
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(Document).where(Document.id == doc.id).values(id=Document.id))
    db.refresh(doc, attribute_names=["deleted_at"], with_for_update=True)
    if doc.deleted_at is not None:
        raise HTTPException(409, "文档已从资料库删除，不能重试或激活")
    _require_idle_document(db, doc.id)
    updated = (
        db.query(DocumentVersion)
        .filter_by(id=version.id, status="failed")
        .update({"status": "uploaded", "progress": 0, "error": ""}, synchronize_session=False)
    )
    if not updated:
        raise HTTPException(409, "只有失败任务可以重试")
    db.commit()
    db.refresh(version)
    response = _version_dict(version, doc)
    enqueue(version.id, get_container())
    return response


@router.post("/versions/{version_id}/activate")
def activate_version(version_id: str, user: AuthUser = Depends(get_current_user), db: Session = Depends(get_db)):
    version, doc = _get_version(db, version_id, user)
    if doc.deleted_at is not None:
        raise HTTPException(409, "文档已从资料库删除，不能重试或激活")
    if version.tenant_id not in (user.tenant_id, personal_namespace(user.user_id)):
        raise HTTPException(403, "无权修改共享文档")
    if version.status != "ready":
        raise HTTPException(409, "只有完成索引的版本可以生效")
    doc.active_version_id = version.id
    doc.content = "\n\n".join(p["text"] for p in version.pages)
    doc.chunk_count = version.index_config["chunk_count"]
    db.commit()
    return _version_dict(version, doc)


@router.get("/chunks/{chunk_id}")
def get_chunk(chunk_id: str, user: AuthUser = Depends(authenticated_user)):
    with SessionLocal() as db:
        chunk = db.get(DocumentChunk, chunk_id)
        if chunk is None:
            raise HTTPException(404, "片段不存在")
        version, doc = _get_version(db, chunk.version_id, user, public_handbook=True)
        if (chunk.tenant_id, chunk.doc_id) != (version.tenant_id, version.doc_id):
            raise HTTPException(404, "片段不存在")
        parent = db.scalar(select(DocumentParent).filter_by(id=chunk.parent_id, tenant_id=chunk.tenant_id))
        return {
            **chunk.payload,
            "parent_text": parent.text,
            "active": version.id == doc.active_version_id,
            "file_url": f"/api/kb/versions/{version.id}/file" if version.original_path else None,
        }


@router.post("/documents")
def create_document(
    body: DocumentIn, user: AuthUser = Depends(require_workspace_user), db: Session = Depends(get_db)
):
    container = get_container()
    doc = Document(
        tenant_id=user.tenant_id, title=body.title, content=body.content, source=body.source, created_by=user.user_id
    )
    chunk_count = kb_service.ingest_document(db, container, doc)
    return {"id": doc.id, "title": doc.title, "chunk_count": chunk_count, "tenant_id": user.tenant_id}


@router.get("/documents")
def list_documents(user: AuthUser = Depends(get_current_user)):
    with SessionLocal() as db:
        docs = db.scalars(
            select(Document)
            .filter_by(tenant_id=user.tenant_id, deleted_at=None)
            .order_by(Document.created_at.desc())
            .limit(200)
        ).all()
        return [
            {
                "id": d.id,
                "title": d.title,
                "source": d.source,
                "chunk_count": d.chunk_count,
                "active_version_id": d.active_version_id,
                "created_at": d.created_at.isoformat(),
            }
            for d in docs
        ]


@router.get("/documents/{doc_id}")
def get_document(doc_id: str, user: AuthUser = Depends(authenticated_user)):
    with SessionLocal() as db:
        doc = db.scalar(
            select(Document).where(
                Document.id == doc_id,
                Document.tenant_id.in_(readable_namespaces(user)),
                Document.deleted_at.is_(None),
            )
        )
        if not doc:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "文档不存在")
        return {
            "id": doc.id,
            "title": doc.title,
            "source": doc.source,
            "content": doc.content,
            "chunk_count": doc.chunk_count,
            "owned": doc.created_by == user.user_id,
        }


@router.get("/documents/{doc_id}/versions")
def list_versions(doc_id: str, user: AuthUser = Depends(authenticated_user)):
    with SessionLocal() as db:
        doc = db.scalar(
            select(Document).where(
                Document.id == doc_id,
                Document.tenant_id.in_(readable_namespaces(user)),
                Document.deleted_at.is_(None),
            )
        )
        if doc is None:
            raise HTTPException(404, "文档不存在")
        versions = db.scalars(
            select(DocumentVersion).filter_by(doc_id=doc_id).order_by(DocumentVersion.number.desc())
        ).all()
        return [_version_dict(v, doc) for v in versions]


@router.delete("/documents/{doc_id}")
def delete_document(
    doc_id: str, user: AuthUser = Depends(require_workspace_user), db: Session = Depends(get_db)
):
    container = get_container()
    doc = (
        db.query(Document)
        .filter(Document.id == doc_id, Document.tenant_id == user.tenant_id, Document.deleted_at.is_(None))
        .first()
    )
    if not doc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "文档不存在")
    try:
        kb_service.delete_document(db, container, doc)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"deleted": doc_id}


@router.post("/search")
def search(body: SearchIn, user: AuthUser = Depends(require_retrieval_allowance), db: Session = Depends(get_db)):
    """检索接口：mode=dense|bm25|hybrid 可对比不同检索方案。"""
    if body.mode not in ("dense", "bm25", "hybrid"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "mode 必须是 dense/bm25/hybrid")
    container = get_container()
    try:
        with model_allowance(user.user_id, user.tenant_id):
            result = container.retriever.retrieve(db, user.tenant_id, body.query, mode=body.mode, top_k=body.top_k,
                                                  include_raw=True)
    except BudgetExceededError as exc:
        raise HTTPException(429, str(exc)) from exc
    return {
        "mode": result.mode,
        "reranked": result.reranked,
        "latency_ms": round(result.latency_ms, 1),
        "hits": [h.to_dict() for h in result.hits],
        "debug": {
            "dense_count": len(result.dense_raw),
            "bm25_count": len(result.bm25_raw),
            "dense_titles": [c.doc_title for c in result.dense_raw[:5]],
            "bm25_titles": [c.doc_title for c in result.bm25_raw[:5]],
        },
    }


class DebugSearchIn(SearchIn):
    scope: str = Field(default="official", pattern=r"^(official|personal|workspace)$")
    site_id: str | None = Field(default=None, max_length=64)


@router.post("/debug-search")
def debug_search(body: DebugSearchIn, user: AuthUser = Depends(authenticated_user), db: Session = Depends(get_db)):
    from app.services.official_library import OFFICIAL_TENANT
    from app.services.support_evidence import owned_site

    container = get_container()
    if not check_rate_limit(container.cache, f"kb-retrieval:{user.user_id}", RETRIEVALS_PER_MINUTE):
        raise HTTPException(429, "资料检索过于频繁，请一分钟后重试")
    viewer = workspace_viewer(user)
    site = owned_site(db, viewer, body.site_id) if body.site_id else None
    owner = user if body.scope == "personal" else viewer
    namespace = {"official": OFFICIAL_TENANT, "workspace": viewer.tenant_id,
                 "personal": personal_namespace(owner.user_id)}[body.scope]
    query = db.query(Document.id, Document.active_version_id).filter(
        Document.tenant_id == namespace, Document.deleted_at.is_(None))
    if body.scope != "official":
        query = query.filter(Document.created_by == owner.user_id, Document.active_version_id.is_not(None))
        if site is not None:
            query = query.filter(Document.id.in_(site.data.get("doc_ids", [])))
    versions = dict(query.all())
    data = {"dense": [], "bm25": [], "wiki": [], "final": [], "reranked": False, "cache_hit": False,
            "latency_ms": 0, "kb_version": kb_fingerprint(db, viewer),
            "cache_enabled": container.retriever.cache is not None and container.retriever.cache_ttl > 0,
            "vector_backend": container.settings.vector_store_backend}
    if not versions:
        return data
    try:
        with model_allowance(user.user_id, user.tenant_id):
            result = container.retriever.retrieve(db, namespace, body.query, top_k=body.top_k, log=False,
                                                  active_versions=versions, include_raw=True)
    except BudgetExceededError as exc:
        raise HTTPException(429, str(exc)) from exc
    data.update(dense=[hit.to_dict() for hit in result.dense_raw[:body.top_k]],
                wiki=[hit.to_dict() for hit in result.wiki_raw[:body.top_k]],
                bm25=[hit.to_dict() for hit in result.bm25_raw[:body.top_k]], final=[hit.to_dict() for hit in result.hits],
                reranked=result.reranked, cache_hit=result.cache_hit, latency_ms=round(result.latency_ms, 1))
    return data
