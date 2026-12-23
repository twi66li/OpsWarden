"""混合检索、可选重排与知识版本缓存，支持调试各路召回。"""

import hashlib
import json
import logging
import threading
import time
from dataclasses import dataclass, field

from sqlalchemy.exc import OperationalError

from app.db.base import run_with_sqlite_retry
from app.db.models import Document, DocumentParent, RetrievalLog
from app.rag.bm25 import BM25Retriever
from app.rag.embeddings import tokenize
from app.rag.rerank import rerank_guides
from app.rag.vector_store import RetrievedChunk
from app.services.official_library import OFFICIAL_TENANT
from app.services.official_wiki import wiki_route

logger = logging.getLogger(__name__)


def parent_window(parent_text: str, matched_text: str, *, limit: int = 2400) -> str:
    fragment = matched_text.split("\n", 1)[-1]
    offset = parent_text.find(fragment)
    if offset < 0:
        # 表格子块复写表头。正文的数据行比重复表头更适合定位窗口。
        for line in reversed(fragment.splitlines()):
            if line and (offset := parent_text.find(line)) >= 0:
                break
    start = max(0, offset - 500)
    return parent_text[start:start + limit]


def _serialize_chunk(chunk: RetrievedChunk) -> dict:
    return {
        "chunk_id": chunk.chunk_id,
        "doc_id": chunk.doc_id,
        "doc_title": chunk.doc_title,
        "text": chunk.text,
        "source": chunk.source,
        "score": chunk.score,
        "tenant_id": chunk.tenant_id,
        "extra": chunk.extra,
    }


def _deserialize_chunk(item: dict) -> RetrievedChunk:
    return RetrievedChunk(
        chunk_id=item["chunk_id"],
        doc_id=item["doc_id"],
        doc_title=item["doc_title"],
        text=item["text"],
        source=item.get("source", ""),
        score=float(item.get("score", 0.0)),
        tenant_id=item.get("tenant_id", ""),
        extra=dict(item.get("extra") or {}),
    )


@dataclass
class RetrievalResult:
    hits: list = field(default_factory=list)
    dense_raw: list = field(default_factory=list)
    bm25_raw: list = field(default_factory=list)
    wiki_raw: list = field(default_factory=list)
    mode: str = "hybrid"
    latency_ms: float = 0.0
    reranked: bool = False
    cache_hit: bool = False


class HybridRetriever:
    def __init__(self, vector_store, bm25, embedder, reranker=None, settings=None, cache=None):
        self.vector_store = vector_store
        self.bm25 = bm25
        self.embedder = embedder
        self.reranker = reranker
        self.settings = settings
        self.native_bm25 = getattr(vector_store, "supports_native_bm25", False) is True
        self.replica_bm25 = (BM25Retriever()
                             if not self.native_bm25 and getattr(settings, "multi_replica_enabled", False) else None)
        self._replica_versions = {}
        self._replica_lock = threading.Lock()
        self.cache = cache
        self.cache_ttl = getattr(settings, "retrieval_cache_ttl", 120)
        self.mode_name = "hybrid"  # 评测脚本可动态切换对比
        self.rrf_k = getattr(settings, "rrf_k", 60)
        self.top_k = getattr(settings, "top_k", 5)
        self.dense_top_k = getattr(settings, "dense_top_k", 5)
        self.bm25_top_k = getattr(settings, "bm25_top_k", 5)

    def _search_bm25(self, tenant_id, query, top_k, active_versions):
        if self.native_bm25:
            return self.vector_store.search_bm25(tenant_id, query, top_k=top_k, active_versions=active_versions)
        if self.replica_bm25 is None or active_versions is None:
            return self.bm25.search(tenant_id, query, top_k=top_k, active_versions=active_versions)
        with self._replica_lock:
            if self._replica_versions.get(tenant_id) != active_versions:
                chunks = [chunk for chunk in self.vector_store.scroll_tenant(tenant_id)
                          if chunk["doc_id"] in active_versions and chunk.get("version_id") == active_versions[chunk["doc_id"]]]
                # 顺序统一，避免分值相同时不同副本返回不同排名。
                self.replica_bm25.replace_tenant(tenant_id, sorted(chunks, key=lambda chunk: chunk["chunk_id"]))
                self._replica_versions[tenant_id] = active_versions
            return self.replica_bm25.search(tenant_id, query, top_k=top_k, active_versions=active_versions)

    def _cache_key(self, tenant_id: str, mode: str, top_k: int, query: str, active_versions: dict,
                   *, include_raw: bool = False) -> str:
        reranker_tag = (
            f"{type(self.reranker).__name__}:{getattr(self.reranker, 'model', '')}"
            if self.reranker is not None
            else "none"
        )
        prefix = "ret:replica:v1" if self.replica_bm25 is not None else "ret:v1"
        key_data = {"versions": sorted(active_versions.items()), "query": query}
        if self.native_bm25:
            prefix = "ret:milvus-bm25:v1"
            key_data.update(
                collection=getattr(self.vector_store, "collection", ""),
                index_type=getattr(self.vector_store, "index_type", ""),
                consistency_level=getattr(self.vector_store, "consistency_level", ""),
                rrf_k=self.rrf_k, include_raw=mode == "hybrid" and include_raw,
            )
        fingerprint_payload = json.dumps(key_data, ensure_ascii=False, separators=(",", ":"))
        digest = hashlib.sha256(fingerprint_payload.encode("utf-8")).hexdigest()[:32]
        return f"{prefix}:{tenant_id}:{mode}:{top_k}:{reranker_tag}:{digest}"

    def retrieve(
        self, db, tenant_id: str, query: str, mode: str = "hybrid", top_k: int | None = None, log: bool = True,
        *, active_versions: dict | None = None, include_raw: bool = False,
    ) -> RetrievalResult:
        top_k = top_k or self.top_k
        start = time.perf_counter()
        result = RetrievalResult(mode=mode)
        if db is not None and active_versions is None:
            active_versions = {
                doc_id: version_id
                for doc_id, version_id in db.query(Document.id, Document.active_version_id)
                .filter_by(tenant_id=tenant_id, deleted_at=None)
                .all()
            }

        official = tenant_id == OFFICIAL_TENANT and mode == "hybrid"
        if official:
            result.wiki_raw = wiki_route(query, active_versions, db=db)
        cache_key = None
        if self.cache is not None and active_versions is not None and self.cache_ttl > 0:
            cache_key = self._cache_key(tenant_id, mode, top_k, query, active_versions, include_raw=include_raw)
            if official:
                payload = json.dumps([h.to_dict() for h in result.wiki_raw], ensure_ascii=False)
                cache_key += ":wiki:v2:" + hashlib.sha256(payload.encode()).hexdigest()[:24]
            try:
                cached_raw = self.cache.get(cache_key)
                if cached_raw:
                    payload = json.loads(cached_raw)
                    result.hits = [_deserialize_chunk(item) for item in payload.get("hits", [])]
                    result.dense_raw = [_deserialize_chunk(item) for item in payload.get("dense_raw", [])]
                    result.bm25_raw = [_deserialize_chunk(item) for item in payload.get("bm25_raw", [])]
                    result.reranked = bool(payload.get("reranked", False))
                    result.cache_hit = True
            except Exception as exc:
                logger.warning("retrieval_cache_read_failed error_type=%s", type(exc).__name__)

        if not result.cache_hit:
            # 开启精排时放大粗召回与 RRF 候选池，避免 RRF 过早截断导致精排失效
            candidate_k = max(top_k * 3, 15) if self.reranker is not None else top_k
            if self.native_bm25 and mode == "hybrid" and not include_raw and not result.wiki_raw:
                query_vector = self.embedder.embed([query])[0]
                result.hits = self.vector_store.search_hybrid(
                    tenant_id, query, query_vector, top_k=max(candidate_k, self.dense_top_k, self.bm25_top_k),
                    rrf_k=self.rrf_k, active_versions=active_versions,
                )[:candidate_k]
                if query.strip():
                    for hit in result.hits:
                        hit.extra["rrf_score"] = hit.score
            else:
                if mode in ("dense", "hybrid"):
                    query_vector = self.embedder.embed([query])[0]
                    result.dense_raw = self.vector_store.search(
                        tenant_id, query_vector, top_k=max(candidate_k, self.dense_top_k), active_versions=active_versions
                    )
                if mode in ("bm25", "hybrid"):
                    result.bm25_raw = self._search_bm25(
                        tenant_id, query, max(candidate_k, self.bm25_top_k), active_versions
                    )

                if mode == "dense":
                    result.hits = result.dense_raw[:candidate_k]
                elif mode == "bm25":
                    result.hits = result.bm25_raw[:candidate_k]
                else:
                    from app.rag.fusion import rrf_fuse

                    result.hits = rrf_fuse([result.dense_raw, result.bm25_raw], k=self.rrf_k,
                                           top_k=candidate_k, wiki=result.wiki_raw)
                    for hit in result.hits:
                        hit.extra["rrf_score"] = hit.score

            if self.reranker is not None and result.hits:
                if official:
                    result.hits = rerank_guides(self.reranker, query, result.hits, top_k)
                else:
                    result.hits = self.reranker.rerank(query, list(result.hits), top_k=top_k)
                result.reranked = True
            else:
                result.hits = result.hits[:top_k]

            if db is not None and result.hits:
                parent_ids = list({h.extra.get("parent_id") for h in result.hits if h.extra.get("parent_id")})
                if parent_ids:
                    parents = {
                        p.id: p
                        for p in db.query(DocumentParent)
                        .filter(DocumentParent.tenant_id == tenant_id, DocumentParent.id.in_(parent_ids))
                        .all()
                    }
                    for hit in result.hits:
                        parent = parents.get(hit.extra.get("parent_id"))
                        if parent:
                            hit.extra["matched_text"] = hit.text
                            # 大代码/表格父块只提供命中附近的有界窗口，原文仍可按引用回查。
                            hit.text = parent_window(parent.text, hit.text)

            if cache_key is not None:
                try:
                    self.cache.set(
                        cache_key,
                        json.dumps(
                            {
                                "hits": [_serialize_chunk(h) for h in result.hits],
                                "dense_raw": [_serialize_chunk(h) for h in result.dense_raw],
                                "bm25_raw": [_serialize_chunk(h) for h in result.bm25_raw],
                                "reranked": result.reranked,
                            },
                            ensure_ascii=False,
                        ),
                        ttl=self.cache_ttl,
                    )
                except Exception as exc:
                    logger.warning("retrieval_cache_write_failed error_type=%s", type(exc).__name__)

        result.latency_ms = (time.perf_counter() - start) * 1000

        if log and db is not None:
            entry = RetrievalLog(
                tenant_id=tenant_id,
                query=query,
                mode=mode,
                top_k=top_k,
                hit_doc_ids=[h.doc_id for h in result.hits],
                scores=[round(h.score, 4) for h in result.hits],
                latency_ms=result.latency_ms,
            )

            def save_log():
                db.add(entry)
                try:
                    db.commit()
                except OperationalError:
                    db.rollback()
                    raise

            run_with_sqlite_retry(save_log)
        return result


def token_overlap(query: str, text: str) -> float:
    """评测用：查询与文本的词面重合率。"""
    q = set(tokenize(query))
    if not q:
        return 0.0
    t = set(tokenize(text))
    return len(q & t) / len(q)
