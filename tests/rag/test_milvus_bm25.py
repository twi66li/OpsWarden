import json
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest
from pymilvus import DataType, FunctionType, MilvusClient

from app.config import Settings
from app.rag import milvus_store
from app.rag.hybrid import HybridRetriever
from app.rag.milvus_store import MilvusVectorStore, _scope
from app.rag.vector_store import RetrievedChunk, get_vector_store
from app.services.cache import InMemoryCache
from app.services.kb_service import warm_indexes
from app.services.official_library import OFFICIAL_TENANT
from app.services.support_retrieval import retrieve_for_case
from scripts import migrate_milvus_bm25

CHUNK = {"chunk_id": "chunk", "doc_id": "doc", "doc_title": "连接池 ERR_5003", "text": "排查线程池",
         "version_id": "v1", "page_start": 3}
VECTOR = [1.0, 0.0, 0.0]


@pytest.fixture
def sdk(monkeypatch):
    client = Mock()
    client.has_collection.return_value = False
    client.describe_collection.side_effect = lambda **_: client.create_collection.call_args.kwargs["schema"].to_dict()
    client.describe_index.return_value = {"metric_type": "COSINE"}
    factory = Mock(return_value=client)
    factory.create_schema.side_effect = MilvusClient.create_schema
    factory.prepare_index_params.side_effect = MilvusClient.prepare_index_params
    monkeypatch.setattr(milvus_store, "MilvusClient", factory)
    return client


@pytest.mark.parametrize("index_type", ["HNSW", "FLAT"])
def test_native_collection_schema_indexes_and_config(sdk, index_type):
    settings = Settings(_env_file=None, vector_store_backend="milvus", embedding_dim=3, milvus_collection="test_native",
                        milvus_index_type=index_type, milvus_consistency_level="Bounded")
    store = get_vector_store(settings)
    assert store.supports_native_bm25 is True
    created = sdk.create_collection.call_args.kwargs
    assert created["collection_name"] == "test_native" and created["consistency_level"] == "Bounded"
    schema = created["schema"]
    fields = {field.name: field for field in schema.fields}
    assert fields["chunk_id"].is_primary and fields["chunk_id"].params["max_length"] == 128
    assert all(fields[name].dtype == DataType.VARCHAR and fields[name].params["max_length"] == 128
               for name in ("tenant_id", "doc_id", "version_id"))
    assert fields["vector"].params["dim"] == 3 and fields["payload"].dtype == DataType.JSON
    assert fields["sparse_vector"].dtype == DataType.SPARSE_FLOAT_VECTOR
    text = fields["text"].params
    assert text["enable_analyzer"] is True and text["max_length"] == 65535
    analyzer = text["analyzer_params"]
    assert (json.loads(analyzer) if isinstance(analyzer, str) else analyzer) == {
        "tokenizer": "jieba", "filter": ["cnalphanumonly", "lowercase"],
    }
    [function] = schema.functions
    assert (function.name, function.type) == ("text_bm25_emb", FunctionType.BM25)
    assert function.input_field_names == ["text"] and function.output_field_names == ["sparse_vector"]

    indexes = {index.field_name: index.to_dict() for index in created["index_params"]}
    dense = indexes["vector"]
    assert dense["index_type"] == index_type and dense["metric_type"] == "COSINE"
    if index_type == "HNSW":
        assert (dense["M"], dense["efConstruction"]) == (16, 200)
    else:
        assert "M" not in dense
    sparse = indexes["sparse_vector"]
    assert (sparse["index_type"], sparse["metric_type"]) == ("SPARSE_INVERTED_INDEX", "BM25")


def test_legacy_dense_collection_can_still_use_its_existing_flat_index(sdk):
    MilvusVectorStore("http://fixture", "legacy", 3, bm25_enabled=False, index_type="FLAT")
    dense_schema = sdk.create_collection.call_args.kwargs["schema"].to_dict()
    sdk.reset_mock()
    sdk.has_collection.return_value = True
    sdk.describe_collection.side_effect = None
    sdk.describe_collection.return_value = dense_schema
    sdk.describe_index.return_value = {"metric_type": "COSINE", "index_type": "FLAT"}
    with pytest.raises(ValueError, match="MILVUS_COLLECTION.*MILVUS_BM25_ENABLED=false"):
        MilvusVectorStore("http://fixture", "legacy", 3)
    sdk.load_collection.assert_not_called()
    legacy = MilvusVectorStore("http://fixture", "legacy", 3, bm25_enabled=False)
    assert legacy.supports_native_bm25 is False
    legacy.upsert("tenant", [CHUNK], [VECTOR])
    assert "text" not in sdk.upsert.call_args.kwargs["data"][0]
    sdk.search.return_value = [[]]
    assert legacy.search("tenant", VECTOR) == []
    assert sdk.search.call_args.kwargs["search_params"] == {"metric_type": "COSINE", "params": {}}
    sdk.create_collection.assert_not_called()


def test_native_upsert_indexes_title_and_truncates_text_at_utf8_boundary(sdk):
    store = MilvusVectorStore("http://fixture", "native", 3)
    chunk = {**CHUNK, "doc_title": "中文手册", "text": "巡" * 30_000}
    store.upsert("tenant", [chunk], [VECTOR])
    [row] = sdk.upsert.call_args.kwargs["data"]
    assert row["payload"] == {**chunk, "tenant_id": "tenant"} and row["vector"] == VECTOR
    assert row["text"].startswith("中文手册 巡") and row["text"].endswith("巡")
    assert len(row["text"].encode("utf-8")) == 64_999
    assert "sparse_vector" not in row


def test_native_search_filters_both_arms_and_preserves_hit_locations(sdk):
    store = MilvusVectorStore("http://fixture", "native", 3, consistency_level="Session")
    sdk.search.return_value = sdk.hybrid_search.return_value = [[{"entity": {"payload": CHUNK}, "distance": 0.02}]]
    tenant = 'guest" or tenant_id != "guest'
    versions = {"doc": "v1", "legacy": None}
    hit = store.search_bm25(tenant, "err_5003", top_k=4, active_versions=versions)[0]
    assert hit.tenant_id == tenant and hit.extra["page_start"] == 3
    expected_scope = _scope(tenant, versions)
    sparse = sdk.search.call_args.kwargs
    assert sparse["data"] == ["err_5003"] and sparse["filter"] == expected_scope
    assert (sparse["anns_field"], sparse["search_params"]["metric_type"]) == ("sparse_vector", "BM25")
    assert sparse["consistency_level"] == "Session"

    assert store.search_hybrid(tenant, "err_5003", VECTOR, top_k=6, rrf_k=50, active_versions=versions) == [hit]
    hybrid = sdk.hybrid_search.call_args.kwargs
    dense, sparse = hybrid["reqs"]
    assert dense.expr == sparse.expr == expected_scope and dense.limit == sparse.limit == hybrid["limit"] == 6
    assert (dense.anns_field, dense.data, dense.param) == ("vector", [VECTOR], {"metric_type": "COSINE", "params": {"ef": 64}})
    assert (sparse.anns_field, sparse.data, sparse.param["metric_type"]) == ("sparse_vector", ["err_5003"], "BM25")
    assert hybrid["ranker"].dict() == {"strategy": "rrf", "params": {"k": 50}}
    assert hybrid["consistency_level"] == "Session" and hybrid["output_fields"] == ["payload"]


def test_native_search_short_circuits_empty_scope_and_falls_back_on_blank_query(sdk):
    store = MilvusVectorStore("http://fixture", "native", 3)
    assert store.search_bm25("tenant", "err_5003", active_versions={}) == []
    assert store.search_bm25("tenant", " \n ") == []
    assert store.search_hybrid("tenant", "err_5003", VECTOR, active_versions={}) == []
    sdk.search.assert_not_called()
    sdk.hybrid_search.assert_not_called()
    sdk.search.return_value = [[]]
    assert store.search_hybrid("tenant", " \n ", VECTOR, top_k=70, active_versions={"doc": "v1"}) == []
    assert sdk.search.call_args.kwargs["anns_field"] == "vector"
    assert sdk.search.call_args.kwargs["search_params"]["params"] == {"ef": 70}
    sdk.hybrid_search.assert_not_called()


def test_hybrid_uses_one_native_call_and_keeps_raw_debug_cache_separate(monkeypatch):
    fused = RetrievedChunk("fused", "doc", "手册", "原生融合", score=0.02)
    dense = RetrievedChunk("dense", "doc", "手册", "稠密")
    sparse = RetrievedChunk("sparse", "doc", "手册", "词法")
    store = Mock(supports_native_bm25=True, collection="native", index_type="HNSW", consistency_level="Strong")
    store.search_hybrid.return_value = [fused]
    store.search.return_value, store.search_bm25.return_value = [dense], [sparse]
    embedder = Mock()
    embedder.embed.return_value = [VECTOR]
    local_bm25 = Mock()
    reranker = Mock()
    reranker.rerank.side_effect = lambda query, hits, top_k: hits[:top_k]
    replica_bm25 = Mock(side_effect=AssertionError("原生路径创建了进程内 BM25"))
    monkeypatch.setattr("app.rag.hybrid.BM25Retriever", replica_bm25)
    retriever = HybridRetriever(store, local_bm25, embedder, reranker, SimpleNamespace(multi_replica_enabled=True),
                                 cache=InMemoryCache())
    versions = {"doc": "v1"}
    result = retriever.retrieve(None, "tenant", "err_5003", top_k=3, active_versions=versions)
    assert result.hits == [fused] and result.reranked and result.dense_raw == result.bm25_raw == []
    assert fused.extra["rrf_score"] == 0.02
    store.search_hybrid.assert_called_once_with("tenant", "err_5003", VECTOR, top_k=15, rrf_k=60, active_versions=versions)
    store.search.assert_not_called()
    store.search_bm25.assert_not_called()
    reranker.rerank.assert_called_once_with("err_5003", [fused], top_k=3)

    raw = retriever.retrieve(None, "tenant", "err_5003", top_k=3, active_versions=versions, include_raw=True)
    assert not raw.cache_hit and raw.dense_raw == [dense] and raw.bm25_raw == [sparse]
    assert {hit.chunk_id for hit in raw.hits} == {"dense", "sparse"}
    assert retriever.retrieve(None, "tenant", "err_5003", top_k=3, active_versions=versions, include_raw=True).cache_hit
    assert retriever.retrieve(None, "tenant", "err_5003", top_k=3, active_versions=versions).hits == [fused]
    bm25 = retriever.retrieve(None, "tenant", "err_5003", mode="bm25", active_versions=versions)
    assert bm25.hits == [sparse]
    assert embedder.embed.call_count == 2 and store.search_hybrid.call_count == 1
    replica_bm25.assert_not_called()
    assert local_bm25.mock_calls == []


@pytest.mark.parametrize("lexical_only", [False, True])
def test_personal_retrieval_uses_native_search_per_authorized_scope(lexical_only):
    docs = [SimpleNamespace(tenant_id=scope, id=doc_id, active_version_id=version)
            for scope, doc_id, version in (("personal:user", "private", "v1"), (OFFICIAL_TENANT, "guide", None))]
    private_query = Mock()
    private_query.filter.return_value = private_query
    private_query.all.return_value = docs[:1]
    official_query = Mock()
    official_query.filter_by.return_value.all.return_value = docs[1:]
    db = Mock()
    db.query.side_effect = [private_query, official_query]
    store = Mock(supports_native_bm25=True)
    store.search_hybrid.return_value = store.search_bm25.return_value = [RetrievedChunk("c", "d", "手册", "正文")]
    embedder = Mock()
    embedder.embed.return_value = [VECTOR]
    bm25 = Mock()
    container = SimpleNamespace(db_session=lambda: nullcontext(db), vector_store=store, embedder=embedder,
                                bm25=bm25, reranker=None)
    assert retrieve_for_case(container, "tenant", "user", {}, "err_5003", 5, lexical_only=lexical_only)
    if lexical_only:
        assert store.search_bm25.call_args_list == [
            call(OFFICIAL_TENANT, "err_5003", top_k=8, active_versions={"guide": None}),
            call("personal:user", "err_5003", top_k=8, active_versions={"private": "v1"}),
        ]
        embedder.embed.assert_not_called()
        store.search_hybrid.assert_not_called()
    else:
        assert store.search_hybrid.call_args_list == [
            call(OFFICIAL_TENANT, "err_5003", VECTOR, top_k=8, rrf_k=60, active_versions={"guide": None}),
            call("personal:user", "err_5003", VECTOR, top_k=8, rrf_k=60, active_versions={"private": "v1"}),
        ]
        embedder.embed.assert_called_once_with(["err_5003"])
        store.search_bm25.assert_not_called()
    store.search.assert_not_called()
    assert bm25.mock_calls == []


def test_native_warmup_skips_database_when_milvus_has_chunks():
    db = Mock()
    store = Mock(supports_native_bm25=True)
    store.count.return_value = 1
    bm25 = Mock()
    assert warm_indexes(db, SimpleNamespace(vector_store=store, bm25=bm25)) == 0
    assert store.mock_calls == [call.count()]
    assert db.mock_calls == bm25.mock_calls == []


def test_native_warmup_backfills_empty_milvus_without_local_indexes():
    db = Mock()
    db.query.return_value.filter_by.return_value.all.side_effect = [
        [SimpleNamespace(id=CHUNK["doc_id"], tenant_id="tenant")],
        [SimpleNamespace(id=CHUNK["version_id"])],
    ]
    db.query.return_value.filter.return_value.all.return_value = [SimpleNamespace(payload=CHUNK)]
    store = Mock(supports_native_bm25=True)
    store.count.return_value = 0
    embedder = Mock()
    embedder.embed.return_value = [VECTOR]
    bm25 = Mock()
    container = SimpleNamespace(vector_store=store, embedder=embedder, bm25=bm25)

    assert warm_indexes(db, container) == 0
    store.upsert.assert_called_once_with("tenant", [CHUNK], [VECTOR])
    embedder.embed.assert_called_once_with([CHUNK["text"]])
    store.scroll_tenant.assert_not_called()
    assert bm25.mock_calls == []


@pytest.mark.parametrize("dry_run, corrupt", [(True, False), (False, False), (False, True)])
def test_migration_checks_rows_and_preserves_source(monkeypatch, dry_run, corrupt):
    source = {"chunk_id": "chunk", "tenant_id": "tenant", "doc_id": "doc", "version_id": "v1",
              "payload": {**CHUNK, "tenant_id": "tenant"}, "vector": VECTOR}

    def iterator(rows):
        result = Mock()
        result.next.side_effect = [rows, []] if rows else [[]]
        return result

    client = Mock()
    client.has_collection.return_value = True
    client.describe_collection.return_value = {"fields": [
        {"name": name, "type": DataType.FLOAT_VECTOR, "params": {"dim": 3}} for name in source
    ]}
    client.query_iterator.side_effect = lambda **_: iterator([source])
    target = Mock()
    target.client.query_iterator.side_effect = [iterator([]), iterator([
        {**source, "vector": [0.0, 1.0, 0.0]} if corrupt else source,
    ])]
    create_target = Mock(return_value=target)
    monkeypatch.setattr(migrate_milvus_bm25, "MilvusVectorStore", create_target)
    settings = Settings(_env_file=None)
    if corrupt:
        with pytest.raises(ValueError, match="摘要"):
            migrate_milvus_bm25.migrate(client, "legacy", "native", settings)
    else:
        report = migrate_milvus_bm25.migrate(client, "legacy", "native", settings, dry_run=dry_run)
        assert report["source"]["count"] == 1
        if not dry_run:
            assert report["verified"] and report["target"] == report["source"]
    if dry_run:
        create_target.assert_not_called()
    else:
        target.upsert.assert_called_once_with("tenant", [source["payload"]], [VECTOR])
        target.client.flush.assert_called_once_with(collection_name="native")
        target.client.close.assert_called_once()
    client.delete.assert_not_called()
    client.upsert.assert_not_called()
    assert all(entry.kwargs["consistency_level"] == "Strong" for entry in client.query_iterator.call_args_list)
