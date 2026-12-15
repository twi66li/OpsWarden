import json
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.db.base import Base
from app.db.models import Document, DocumentChunk, DocumentParent, DocumentVersion, Tenant
from app.rag.bm25 import BM25Retriever
from app.rag.embeddings import MockEmbedding
from app.rag.vector_store import InMemoryVectorStore
from app.services.kb_service import ingest_document, warm_indexes
from app.services.official_library import BY_ID, KNOWLEDGE_DIR, OFFICIAL_TENANT, catalog, ensure_library
from app.services.support_retrieval import retrieve_for_case

LEGACY_IDS = {
    "sqlalchemy-pool", "postgres-connections", "docker-logs", "docker-state", "nginx-upstream", "python-traceback",
    "mysql-connections-slow", "postgres-locks-slow-query", "redis-memory-slowlog", "kafka-consumer-lag",
    "k8s-pod-crashloop-oom", "k8s-service-ingress-traffic", "nginx-tls-413-sse", "linux-disk-fd-network",
    "systemd-service-failure", "java-jvm-oom-gc-thread", "nodejs-heap-eventloop", "go-goroutine-pprof",
    "fastapi-gunicorn-worker-timeout", "elasticsearch-cluster-yellow-red",
}
SOP_HEADINGS = [
    "## 1. 现象指纹与精确错误码",
    "## 2. 排查决策树与分步只读取证",
    "## 3. 核心指标与参数阈值对照表",
    "## 4. 典型日志样本与解读",
    "## 5. 常见误判反例与止血红线",
    "## 6. 根治方案与恢复验收标准",
]


def test_official_catalog_keeps_legacy_ids_and_loads_full_markdown():
    metadata = json.loads((KNOWLEDGE_DIR / "official.json").read_text(encoding="utf-8"))
    manuals = KNOWLEDGE_DIR / "official"
    ids = {row["id"] for row in metadata}
    assert len(metadata) == len(ids) == len(BY_ID) == 48
    assert LEGACY_IDS <= ids == {path.stem for path in manuals.glob("*.md")}
    assert sum(item.get("category") == "cascade" for item in metadata) >= 10
    assert all("content" not in row for row in metadata)
    for row in catalog():
        doc_id = row["doc_id"]
        assert doc_id == f"official-{row['id']}" and len(row["id"]) <= 42 and len(doc_id) <= 55
        assert row["source_kind"] == "official" and row["source_label"] and len(row["content_hash"]) == 64
        body = (manuals / f"{row['id']}.md").read_text(encoding="utf-8").strip()
        assert row["content"].startswith(body)
        assert 2000 <= len(body) <= 3200, doc_id
        assert [line for line in body.splitlines() if line.startswith("## ")] == SOP_HEADINGS, doc_id
        assert ("```bash" in body or "```sql" in body) and "| --- |" in body, doc_id
    for doc_id in ("official-sqlalchemy-pool", "official-nginx-upstream", "official-docker-state"):
        assert BY_ID[doc_id]["scenario_id"] and "## 场景指南" in BY_ID[doc_id]["content"]


@pytest.fixture
def official_index():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine, tables=[model.__table__ for model in
                                           (Tenant, Document, DocumentVersion, DocumentParent, DocumentChunk)])
    container = SimpleNamespace(vector_store=InMemoryVectorStore(), bm25=BM25Retriever(),
                                embedder=MockEmbedding(256), reranker=None, db_session=lambda: Session(engine))
    try:
        with container.db_session() as db:
            ensure_library(db, container)
        yield container
    finally:
        engine.dispose()


def test_wiki_recall_uses_active_originals_and_native_routes(official_index, monkeypatch):
    from unittest.mock import Mock

    store = official_index.vector_store
    query = "网关504，出现连接池等待"
    stats = {}
    native = Mock(supports_native_bm25=True, search=store.search, search_bm25=official_index.bm25.search)
    monkeypatch.setattr(official_index, "vector_store", native)
    hits = retrieve_for_case(official_index, "default", "reader", {}, query, 5, stats=stats)
    assert stats["routes"] == ["dense", "bm25", "wiki"]
    native.search_hybrid.assert_not_called()
    assert any("wiki" in rank for rank in stats["ranks"].values())
    assert len({hit["chunk_id"] for hit in hits}) == len(hits)
    assert all(hit["matched_text"] and hit["parent_text"] for hit in hits)
    with official_index.db_session() as db:
        db.get(Document, "official-sqlalchemy-pool").content = "已更新的正文"
        db.commit()
    retrieve_for_case(official_index, "default", "reader", {}, query, 5, stats=stats, lexical_only=True)
    assert stats["routes"] == ["bm25"]
    assert not retrieve_for_case(official_index, "default", "reader", {"exclude_official": True}, query, 5)


def test_official_rerank_uses_same_route_depth_with_or_without_wiki(official_index):
    from unittest.mock import Mock

    store = Mock(supports_native_bm25=True)
    store.search.side_effect = official_index.vector_store.search
    store.search_bm25.side_effect = official_index.bm25.search
    official_index.vector_store = store
    official_index.reranker = Mock()
    official_index.reranker.rerank.side_effect = lambda q, hits, top_k: hits[:top_k]
    for enabled in (False, True):
        stats = {}
        hits = retrieve_for_case(official_index, "default", "reader", {"include_wiki": enabled},
                                 "连接池等待导致504", 3, stats=stats)
        assert len(hits) == 3
        assert stats["routes"] == ["dense", "bm25"] + (["wiki"] if enabled else [])
        assert store.search.call_args.kwargs["top_k"] == store.search_bm25.call_args.kwargs["top_k"] == 8
        assert official_index.reranker.rerank.call_args.kwargs["top_k"] == min(stats["recalled"], 15)
    store.search_hybrid.assert_not_called()


def test_structured_chunks_keep_code_and_repeat_table_headers():
    from app.services.document_parser import build_structured_chunks

    code = "```bash\n" + "\n".join(f"printf diagnostic-{i:03d}" for i in range(101)) + "\n```"
    header = "| 分片 | 对照条件 |\n| --- | --- |"
    rows = "\n".join(f"| shard-{i:03d} | 观察同一时窗的写入积压和消费延迟 |" for i in range(60))
    markdown = f"# 运行手册\n\n## 取证\n\n{code}\n\n{header}\n{rows}"

    parents, chunks = build_structured_chunks(
        "official-demo", "运行手册", "https://example.test/sop", [{"page": None, "text": markdown}],
        scope_id="official-demo",
    )

    assert [chunk["text"].split("\n", 1)[1] for chunk in chunks if chunk["content_type"] == "code"] == [code]
    tables = [chunk for chunk in chunks if chunk["content_type"] == "table"]
    assert len(tables) > 1
    assert all(chunk["text"].split("\n", 1)[1].startswith(header + "\n") for chunk in tables)
    assert "shard-059" in tables[-1]["text"]
    assert [chunk["chunk_id"] for chunk in chunks] == [f"official-demo:c{i}" for i in range(len(chunks))]
    assert {chunk["parent_id"] for chunk in chunks} == {parent["id"] for parent in parents}
    assert all(chunk["heading_path"] == ["运行手册", "取证"] for chunk in chunks)
    assert all(not {"version_id", "version", "source_name"} & chunk.keys() for chunk in chunks)


def test_official_ingestion_and_empty_index_rebuild_share_parent_boundaries(official_index):
    indexed = official_index.vector_store.scroll_tenant(OFFICIAL_TENANT)
    assert indexed
    assert all(chunk["parent_id"].startswith(chunk["doc_id"] + ":p") for chunk in indexed)
    assert all(not {"version_id", "version"} & chunk.keys() for chunk in indexed)

    with official_index.db_session() as db:
        docs = db.scalars(select(Document).filter_by(tenant_id=OFFICIAL_TENANT)).all()
        assert all(doc.active_version_id is None for doc in docs)
        parents = db.scalars(select(DocumentParent).filter_by(tenant_id=OFFICIAL_TENANT)).all()
        assert {parent.id for parent in parents} == {chunk["parent_id"] for chunk in indexed}
        assert all(parent.version_id == "structured" for parent in parents)
        removed = parents[0].id
        db.delete(parents[0])
        db.commit()

        official_index.vector_store = InMemoryVectorStore()
        official_index.bm25 = BM25Retriever()
        assert warm_indexes(db, official_index) == len(indexed)
        assert db.get(DocumentParent, removed) is not None

    restored = official_index.vector_store.scroll_tenant(OFFICIAL_TENANT)
    assert {chunk["chunk_id"]: chunk for chunk in restored} == {chunk["chunk_id"]: chunk for chunk in indexed}
    doc_ids = {"official-sqlalchemy-pool": None}
    assert official_index.vector_store.search(OFFICIAL_TENANT, [0.0] * 256, active_versions=doc_ids)
    assert official_index.bm25.search(OFFICIAL_TENANT, "SQLAlchemy", active_versions=doc_ids)


def test_official_retrieval_returns_window_near_the_matching_table_row(official_index):
    with official_index.db_session() as db:
        doc = db.get(Document, "official-sqlalchemy-pool")
        rows = "\n".join(f"| shard-{i:03d} | 活跃连接与等待时长采样 |" for i in range(141))
        doc.content = f"# 排查\n\n## 分片连接阈值\n\n| 分片 | 指标 |\n| --- | --- |\n{rows}"
        ingest_document(db, official_index, doc, structured=True)

    [hit] = retrieve_for_case(official_index, "default", "reader", {}, "shard-137", 1, lexical_only=True)

    assert hit["source_kind"] == "official"
    assert hit["heading_path"] == ["排查", "分片连接阈值"]
    assert "shard-137" in hit["matched_text"]
    assert "shard-137" in hit["text"] and len(hit["text"]) <= 1800
    assert "shard-000" in hit["parent_text"] and "shard-140" in hit["parent_text"]
    assert "shard-000" not in hit["text"]


def test_expanded_corpus_retrieves_exact_failure_fingerprints_with_section_context(official_index):
    cases = {
        "QueuePool limit reached max_overflow pool_timeout": "official-sqlalchemy-pool",
        "upstream prematurely closed connection keepalive_requests": "official-nginx-keepalive-upstream-reset",
        "pg_wal No space left on device PANIC": "official-cascade-disk-full-wal-crash",
        "CrashLoopBackOff OOMKilled Last State": "official-k8s-pod-crashloop-oom",
    }
    for query, doc_id in cases.items():
        hits = retrieve_for_case(official_index, "default", "reader", {}, query, 5)
        hit = next((item for item in hits if item["doc_id"] == doc_id), None)
        assert hit is not None, (query, [item["doc_id"] for item in hits])
        assert hit["source_kind"] == "official" and hit["heading_path"] and hit["matched_text"]
        assert hit["parent_id"].startswith(doc_id + ":p")
        assert len(hit["text"]) <= 1800 and hit["text"] in hit["parent_text"]
        assert len(hit["parent_text"]) < len(BY_ID[doc_id]["content"])
