"""发布访客手册并更新三个合成案例的资料链接。"""

import hashlib
from pathlib import Path

from sqlalchemy import func, select

from app.container import get_container
from app.db.models import (
    Document,
    DocumentChunk,
    DocumentParent,
    DocumentVersion,
    IncidentEvidence,
    Message,
    SupportCase,
    Tenant,
    WebsiteProfile,
    _now,
)
from app.services.document_parser import build_version_chunks
from app.services.knowledge_access import personal_namespace
from app.services.visitor_examples import INCIDENTS
from app.services.visitor_history import stamp
from app.services.visitor_service import DEMO_RECORD_PREFIX, VISITOR_ID, VISITOR_TENANT

HANDBOOKS = {
    "ridge-checkout": ("visitor-demo-doc-postgres", "山岚商城结算连接池排查手册", "checkout-postgres-v2.md"),
    "ledger-export": ("visitor-demo-doc-export", "禾账对账导出积压排查手册", "billing-export-v2.md"),
    "help-index": ("visitor-demo-doc-search", "栖木售后搜索索引同步排查手册", "help-search-v1.md"),
}
RETIRED_HANDBOOK = "visitor-demo-doc-nginx"
HANDBOOK_IDS = frozenset(doc_id for doc_id, _, _ in HANDBOOKS.values()) | {RETIRED_HANDBOOK}
_ROOT = Path(__file__).resolve().parents[1] / "knowledge" / "visitor"
_CITED_SECTIONS = ("异常证据", "只读取证", "审批与复测")


def _publish(db, namespace, handbook, at):
    doc_id, title, filename = handbook
    original = _ROOT / filename
    raw = original.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    source = f"demo/{filename}"
    doc = db.get(Document, doc_id)
    if doc is None:
        doc = Document(id=doc_id, tenant_id=namespace, created_by=VISITOR_ID, created_at=at)
    elif (doc.tenant_id, doc.created_by) != (namespace, VISITOR_ID):
        raise RuntimeError("访客手册 ID 已被其他账号使用")
    elif doc.active_version_id:
        current = db.get(DocumentVersion, doc.active_version_id)
        if current and current.status == "ready" and current.content_hash == digest:
            return current

    number = (db.scalar(select(func.max(DocumentVersion.number)).where(DocumentVersion.doc_id == doc_id)) or 0) + 1
    content = raw.decode("utf-8")
    doc.title, doc.source, doc.content, doc.deleted_at = title, source, content, None
    db.add(doc)
    db.flush()
    version = DocumentVersion(
        id=f"{doc_id}-v{number}", doc_id=doc_id, tenant_id=namespace, number=number,
        filename=filename, content_hash=digest, original_path=str(original), parser="markdown",
        status="ready", progress=100, pages=[{"page": None, "text": content}], created_at=at, updated_at=at,
    )
    parents, chunks = build_version_chunks(doc, version, version.pages)
    version.index_config = {"demo": True, "chunk_count": len(chunks)}
    db.add(version)
    scope = {"doc_id": doc_id, "tenant_id": namespace, "version_id": version.id}
    db.add_all(DocumentParent(**scope, **parent) for parent in parents)
    db.add_all(DocumentChunk(**scope, id=chunk["chunk_id"], parent_id=chunk["parent_id"], payload=chunk)
               for chunk in chunks)

    container = get_container()
    for offset in range(0, len(chunks), 16):
        batch = chunks[offset:offset + 16]
        vectors = container.embedder.embed([chunk["text"] for chunk in batch])
        container.vector_store.upsert(namespace, batch, vectors)
    if getattr(container.vector_store, "supports_native_bm25", False) is not True:
        container.bm25.add(namespace, chunks)
    doc.active_version_id, doc.chunk_count = version.id, len(chunks)
    db.flush()
    return version


def _add_citations(existing, chunks):
    hits = list(existing)
    numbers = {hit["chunk_id"]: hit.get("citation_id") for hit in hits}
    next_number = max((number for number in numbers.values() if number is not None), default=0) + 1
    added = []
    for chunk in chunks:
        chunk_id = chunk["chunk_id"]
        if numbers.get(chunk_id) is None:
            numbers[chunk_id] = next_number
            hits.append({**chunk, "citation_id": next_number, "source_kind": "private"})
            next_number += 1
        added.append(numbers[chunk_id])
    return hits, added


def _link_case(db, root, case, example, version, doc_ids):
    namespace = version.tenant_id
    chunks = db.scalars(select(DocumentChunk.payload).filter_by(version_id=version.id, tenant_id=namespace)).all()
    sections = {}
    for chunk in sorted(chunks, key=lambda chunk: chunk["chunk_index"]):
        if chunk["heading_path"] and chunk["content_type"] == "text":
            sections.setdefault(chunk["heading_path"][-1], chunk)
    citations = [sections[section] for section in _CITED_SECTIONS]
    data = case.data
    hits, refs = _add_citations(data.get("report_hits", []), citations)
    report = data["report"]
    case.data = {
        **data, "profile": {**data["profile"], "doc_ids": doc_ids}, "report_hits": hits,
        "report": {**report, "references": list(dict.fromkeys([*report["references"], *refs]))},
        "demo_handbook_version": version.id,
    }

    by_time = {stamp(turn.answered_at): chunk for turn, chunk in zip(example.turns, citations, strict=True)}
    messages = db.scalars(select(Message).where(
        Message.tenant_id == VISITOR_TENANT, Message.session_id.in_([case.session_id, root + "-chat"]),
        Message.role == "assistant",
    ))
    for message in messages:
        chunk = by_time.get(message.created_at)
        if chunk:
            meta = message.meta or {}
            updated, (ref,) = _add_citations(meta.get("hits", []), [chunk])
            if updated != meta.get("hits", []):
                message.meta = {**meta, "hits": updated}
                message.content += f" [{ref}]"


def _link_verification_log(db, site, root, example):
    if not example.verification:
        return
    operations = site.data["demo_operations"]
    logs = operations["logs"]
    if example.verification not in logs["application"]:
        logs = {**logs, "application": [*logs["application"], example.verification]}
        site.data = {**site.data, "demo_operations": {**operations, "logs": logs}}
    snapshot = db.get(IncidentEvidence, root + "-incident")
    if not snapshot or snapshot.data.get("demo") is not True:
        return
    updated = []
    for log in snapshot.data["logs"]:
        if log["source"] == "application" and example.verification not in [line["text"] for line in log["lines"]]:
            at = stamp(example.turns[-1].asked_at).isoformat() + "Z"
            log = {**log, "lines": [*log["lines"], {"at": at, "text": example.verification}]}
        updated.append(log)
    snapshot.data = {**snapshot.data, "logs": updated}


def ensure_visitor_handbooks(db):
    namespace = personal_namespace(VISITOR_ID)
    if not db.get(Tenant, namespace):
        db.add(Tenant(id=namespace, name="公开演示私有资料"))
        db.flush()

    for example in INCIDENTS:
        root = DEMO_RECORD_PREFIX + example.key
        version = _publish(db, namespace, HANDBOOKS[example.key], stamp(example.turns[0].asked_at))
        site = db.get(WebsiteProfile, example.site_id)
        previous_doc_ids = site.data.get("doc_ids", [])
        doc_ids = [version.doc_id, *(doc_id for doc_id in previous_doc_ids if doc_id not in HANDBOOK_IDS)]
        if previous_doc_ids != doc_ids:
            site.data = {**site.data, "doc_ids": doc_ids}
        case = db.get(SupportCase, root + "-case")
        if case.data.get("demo_handbook_version") != version.id:
            _link_case(db, root, case, example, version, doc_ids)
            _link_verification_log(db, site, root, example)

    retired = db.get(Document, RETIRED_HANDBOOK)
    if retired and (retired.tenant_id, retired.created_by) == (namespace, VISITOR_ID) and not retired.deleted_at:
        retired.deleted_at, retired.active_version_id = _now(), None
