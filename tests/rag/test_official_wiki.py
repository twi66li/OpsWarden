import json
from unittest.mock import Mock

from app.rag.rerank import rerank_guides
from app.rag.vector_store import RetrievedChunk
from app.services.official_library import BY_ID
from app.services.official_wiki import WIKI_FILE, validate_bundle, wiki_route
from scripts.compile_wiki import compile_changes


def test_rerank_guides_preserves_rank_and_backfills():
    hits = [RetrievedChunk(str(i), doc, doc, "", score=1 - i / 10) for i, doc in enumerate("aaaabbc")]
    reranker = Mock()
    reranker.rerank.side_effect = lambda query, candidates, top_k: sorted(
        candidates, key=lambda h: -h.score)[:top_k]
    assert rerank_guides(reranker, "q", hits[::-1], 5) == [hits[i] for i in (0, 1, 4, 5, 6)]
    reranker.rerank.assert_called_once_with("q", hits[::-1], top_k=7)
    assert rerank_guides(reranker, "q", hits[:5], 5) == [hits[i] for i in (0, 1, 4, 2, 3)]
    assert rerank_guides(reranker, "q", hits[:4], 3) == hits[:3]


def test_compilation_invalidates_only_dependent_topics_and_needs_review():
    bundle = json.loads(WIKI_FILE.read_text(encoding="utf-8"))
    live = validate_bundle(bundle)
    assert {key for page in live for key in page.sources} == set(BY_ID)
    assert len(live) == len(bundle["pages"])
    key = "official-sqlalchemy-pool"
    bundle["versions"][key] = "old"
    stale = [p for p in live if key in p.sources]
    assert validate_bundle(bundle) == [p for p in live if key not in p.sources]
    api = Mock()
    api.chat.return_value = stale[0].model_dump_json(exclude={"id", "sources"})
    draft = compile_changes(bundle, api)
    assert api.chat.call_count == len(stale)
    assert len(validate_bundle(draft)) == len(live)
    assert bundle["versions"][key] == "old"


def test_wiki_scope_and_source_chunks():
    active = dict.fromkeys(BY_ID)
    hits = wiki_route("网关返回 504，应用等连接", active)
    assert hits[0].doc_id == "official-cascade-504-db-pool-exhaustion"
    assert all(hit.chunk_id.startswith(hit.doc_id + ":c") and hit.extra["parent_id"] for hit in hits)
    assert not wiki_route("504", {"official-nginx-upstream": None})
    active["official-sqlalchemy-pool"] = "changed"
    assert not wiki_route("504", active)
    assert not wiki_route("项目 50412 的退款进度", active)


def test_wiki_natural_language_keeps_scope_and_related_guides():
    for query, expected in (
        ("支付拿不到数据库会话", "sqlalchemy-pool"),
        ("加字段时读写都卡了", "postgres-locks-slow-query"),
        ("发布后 Bad Gateway", "docker-logs"),
        ("服务名解析很慢", "docker-network-bridge-dns"),
        ("缓存集中过期", "redis-bigkey-hotkey-fork"),
    ):
        active = dict.fromkeys(BY_ID)
        key = "official-" + expected
        assert key in {h.doc_id for h in wiki_route(query, active)}
        active.pop(key)
        assert not wiki_route(query, active)
    assert not wiki_route("bad gatewayish", dict.fromkeys(BY_ID))
    assert [h.doc_id for h in wiki_route("502", dict.fromkeys(BY_ID))] == ["official-nginx-upstream"]
