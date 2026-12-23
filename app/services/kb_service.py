"""知识库服务：入库（分块→向量化→稠密与 BM25 索引）与删除。"""

import logging

from sqlalchemy.orm import Session

from app.db.models import Document, DocumentChunk, DocumentParent, DocumentVersion, WebsiteProfile, _now
from app.rag.chunking import split_into_chunks
from app.services.document_parser import build_structured_chunks

logger = logging.getLogger(__name__)


def chunk_doc(doc: Document, chunk_size: int = 500) -> list[dict]:
    pieces = split_into_chunks(doc.content, chunk_size=chunk_size)
    return [
        {
            "chunk_id": f"{doc.id}::{i}",
            "doc_id": doc.id,
            "doc_title": doc.title,
            "source": doc.source,
            "text": piece,
            "chunk_index": i,
        }
        for i, piece in enumerate(pieces)
    ]


def structured_chunk_doc(doc: Document, *, scope_id: str | None = None) -> tuple[list[dict], list[dict]]:
    return build_structured_chunks(
        doc.id, doc.title, doc.source, [{"page": None, "text": doc.content}], scope_id=scope_id or doc.id,
        parser="markdown",
    )


def _add_structured_parents(db: Session, doc: Document, parents: list[dict]) -> None:
    db.add_all(DocumentParent(tenant_id=doc.tenant_id, doc_id=doc.id, version_id="structured", **p) for p in parents)


def ingest_document(db: Session, container, doc: Document, chunk_size: int = 500, *, structured: bool = False) -> int:
    """container: 依赖容器（含 embedder/vector_store/bm25）。返回分块数。"""
    db.add(doc)
    db.flush()  # 生成 doc.id（分块 ID 依赖主键）
    if structured:
        parents, chunks = structured_chunk_doc(doc)
        db.query(DocumentParent).filter_by(tenant_id=doc.tenant_id, doc_id=doc.id).delete()
        _add_structured_parents(db, doc, parents)
    else:
        chunks = chunk_doc(doc, chunk_size)

    vectors = container.embedder.embed([c["text"] for c in chunks]) if chunks else []
    native_bm25 = getattr(container.vector_store, "supports_native_bm25", False) is True
    if structured and doc.chunk_count:
        container.vector_store.delete_doc(doc.tenant_id, doc.id)
        if not native_bm25:
            container.bm25.remove_doc(doc.tenant_id, doc.id)
    if not chunks:
        doc.chunk_count = 0
        db.add(doc)
        db.commit()
        return 0
    container.vector_store.upsert(doc.tenant_id, chunks, vectors)
    if not native_bm25:
        container.bm25.add(doc.tenant_id, chunks)
    doc.chunk_count = len(chunks)
    db.add(doc)
    db.commit()
    logger.info("文档 %s 入库完成，%d 个分块（租户 %s）", doc.id, len(chunks), doc.tenant_id)
    return len(chunks)


def delete_document(db: Session, container, doc: Document) -> None:
    running = (
        db.query(DocumentVersion)
        .filter(DocumentVersion.doc_id == doc.id, DocumentVersion.status.notin_(["ready", "failed"]))
        .first()
    )
    if running:
        raise ValueError("文档正在入库，请等待任务结束后删除")
    doc.deleted_at, doc.active_version_id, doc.chunk_count = _now(), None, 0
    for site in db.query(WebsiteProfile).filter_by(user_id=doc.created_by, deleted_at=None).all():
        if doc.id in site.data.get("doc_ids", []):
            site.data = {**site.data, "doc_ids": [doc_id for doc_id in site.data["doc_ids"] if doc_id != doc.id]}
    db.commit()  # 检索先按数据库有效文档过滤；清理索引失败也不会召回已删除资料。
    container.vector_store.delete_doc(doc.tenant_id, doc.id)
    if getattr(container.vector_store, "supports_native_bm25", False) is not True:
        container.bm25.remove_doc(doc.tenant_id, doc.id)


def rebuild_bm25_from_db(db: Session, container) -> int:
    """用与向量库同源同界的分块重建 BM25 索引（按租户）。"""
    from collections import defaultdict

    if getattr(container.vector_store, "supports_native_bm25", False) is True:
        return 0
    tenants = sorted({doc.tenant_id for doc in db.query(Document).all()})
    by_tenant: dict[str, list[dict]] = defaultdict(list)
    for tenant_id in tenants:
        by_tenant[tenant_id].extend(container.vector_store.scroll_tenant(tenant_id))
    for tenant_id, chunks in by_tenant.items():
        container.bm25.replace_tenant(tenant_id, chunks)
    return sum(len(v) for v in by_tenant.values())


def warm_indexes(db: Session, container) -> int:
    """启动/评测前回填空向量库，并按需重建进程内 BM25。

    BM25 分块一律取自向量库已有 payload（与稠密检索同源同界）。此前从业务数据库重新
    分块（默认 500 字符）会与入库时分块（如 n31real 语料的 2000 字符）漂移：
    两路 chunk 边界不一致，混合检索把同内容不同边界的块当作不同证据融合。
    空库回填优先使用已就绪版本的分块。无版本文档按原有索引模式重建分块和向量。
    """
    from collections import defaultdict

    native_bm25 = getattr(container.vector_store, "supports_native_bm25", False) is True
    vector_empty = getattr(container.vector_store, "count", lambda t=None: 0)() == 0
    if native_bm25 and not vector_empty:
        return 0
    docs = db.query(Document).filter_by(deleted_at=None).all()
    if vector_empty:
        from app.services.official_library import OFFICIAL_TENANT

        metadata_changed = False
        for doc in docs:
            versions = db.query(DocumentVersion.id).filter_by(doc_id=doc.id, status="ready").all()
            if versions:
                chunks = [
                    c.payload
                    for c in db.query(DocumentChunk)
                    .filter(DocumentChunk.version_id.in_([v.id for v in versions]))
                    .all()
                ]
            else:
                parent_ids = {p.id for p in db.query(DocumentParent.id).filter_by(tenant_id=doc.tenant_id, doc_id=doc.id)}
                if parent_ids or doc.tenant_id == OFFICIAL_TENANT:
                    parents, chunks = structured_chunk_doc(doc)
                    missing = [parent for parent in parents if parent["id"] not in parent_ids]
                    if missing or doc.chunk_count != len(chunks):
                        _add_structured_parents(db, doc, missing)
                        doc.chunk_count = len(chunks)
                        metadata_changed = True
                else:
                    chunks = chunk_doc(doc)
            if chunks:
                vectors = container.embedder.embed([c["text"] for c in chunks])
                container.vector_store.upsert(doc.tenant_id, chunks, vectors)
        if metadata_changed:
            db.commit()
    if native_bm25:
        return 0
    by_tenant: dict[str, list[dict]] = defaultdict(list)
    for tenant_id in sorted({doc.tenant_id for doc in docs}):
        by_tenant[tenant_id].extend(container.vector_store.scroll_tenant(tenant_id))
    for tenant_id, chunks in by_tenant.items():
        container.bm25.replace_tenant(tenant_id, chunks)
    return sum(len(v) for v in by_tenant.values())
