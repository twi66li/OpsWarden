"""向量存储接口、离线内存实现及 Qdrant 迁移来源。"""
import uuid
from dataclasses import dataclass, field


@dataclass
class RetrievedChunk:
    chunk_id: str
    doc_id: str
    doc_title: str
    text: str
    source: str = ""
    score: float = 0.0
    tenant_id: str = ""
    extra: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "chunk_id": self.chunk_id,
            "doc_id": self.doc_id,
            "doc_title": self.doc_title,
            "text": self.text,
            "source": self.source,
            "score": round(self.score, 4),
            **self.extra,
        }


def cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = sum(x * x for x in a) ** 0.5
    nb = sum(x * x for x in b) ** 0.5
    if na == 0 or nb == 0:
        return 0.0
    return dot / (na * nb)


class InMemoryVectorStore:
    """纯 Python 余弦检索，用于离线开发和测试。"""

    def __init__(self, dim: int = 256):
        self.dim = dim
        self._points: dict[str, dict] = {}  # point_id -> {vector, payload}

    def health(self) -> str:
        return "memory"

    @property
    def supports_native_bm25(self) -> bool:
        return False

    def upsert(self, tenant_id: str, chunks: list[dict], vectors: list[list[float]]) -> None:
        for chunk, vec in zip(chunks, vectors):
            point_id = chunk["chunk_id"]
            self._points[point_id] = {"vector": vec, "payload": {**chunk, "tenant_id": tenant_id}}

    def search(self, tenant_id: str, query_vector: list[float], top_k: int = 5,
               active_versions: dict | None = None) -> list[RetrievedChunk]:
        scored = []
        for point in self._points.values():
            payload = point["payload"]
            if payload.get("tenant_id") != tenant_id:
                continue  # 租户隔离
            if active_versions is not None and (payload["doc_id"] not in active_versions
                    or payload.get("version_id") != active_versions[payload["doc_id"]]):
                continue
            scored.append((cosine(query_vector, point["vector"]), payload))
        scored.sort(key=lambda x: x[0], reverse=True)
        return [
            RetrievedChunk(
                chunk_id=p["chunk_id"],
                doc_id=p["doc_id"],
                doc_title=p["doc_title"],
                text=p["text"],
                source=p.get("source", ""),
                score=score,
                tenant_id=p["tenant_id"],
                extra=_location(p),
            )
            for score, p in scored[:top_k]
        ]

    def delete_doc(self, tenant_id: str, doc_id: str) -> int:
        ids = [
            pid
            for pid, point in self._points.items()
            if point["payload"].get("tenant_id") == tenant_id and point["payload"].get("doc_id") == doc_id
        ]
        for pid in ids:
            del self._points[pid]
        return len(ids)

    def count(self, tenant_id: str | None = None) -> int:
        if tenant_id is None:
            return len(self._points)
        return sum(1 for p in self._points.values() if p["payload"].get("tenant_id") == tenant_id)

    def scroll_tenant(self, tenant_id: str) -> list[dict]:
        """返回该租户全部原始分块 payload（与稠密臂同源同界），供 BM25 重建使用。"""
        return [
            dict(point["payload"])
            for point in self._points.values()
            if point["payload"].get("tenant_id") == tenant_id
        ]


def _point_id(chunk_id: str) -> str:
    """由逻辑 chunk_id 派生确定性合法 UUID 作为 Qdrant point id（重复入库幂等覆盖）。

    chunk_id（如 "doc-uuid::0"）不是合法 Qdrant point id（须为 UUID/整数），
    但仍作为 payload 字段保留，供 BM25/引用/按文档删除使用同一分块标识。
    """
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"kb-chunk:{chunk_id}"))


class QdrantVectorStore:
    """旧 Qdrant 资料与迁移对照用的适配器。"""

    def __init__(self, mode: str = "memory", url: str = "http://localhost:6333", collection: str = "kb_chunks", dim: int = 256):
        from qdrant_client import QdrantClient
        from qdrant_client.models import Distance, VectorParams

        if mode == "remote":
            self.client = QdrantClient(url=url, timeout=10)
        elif mode == "local":
            self.client = QdrantClient(path="./data/qdrant_local")
        else:
            self.client = QdrantClient(":memory:")
        self.collection = collection
        if not self.client.collection_exists(collection):
            self.client.create_collection(collection, vectors_config=VectorParams(size=dim, distance=Distance.COSINE))

    def health(self) -> str:
        self.client.get_collection(self.collection)
        return "ok"

    def upsert(self, tenant_id: str, chunks: list[dict], vectors: list[list[float]]) -> None:
        from qdrant_client.models import PointStruct

        points = [
            PointStruct(id=_point_id(chunk["chunk_id"]), vector=vec, payload={**chunk, "tenant_id": tenant_id})
            for chunk, vec in zip(chunks, vectors)
        ]
        self.client.upsert(self.collection, points=points)

    def search(self, tenant_id: str, query_vector: list[float], top_k: int = 5,
               active_versions: dict | None = None) -> list[RetrievedChunk]:
        from qdrant_client.models import FieldCondition, Filter, MatchAny, MatchValue

        conditions = [FieldCondition(key="tenant_id", match=MatchValue(value=tenant_id))]
        if active_versions is not None:
            if not active_versions:
                return []
            alternatives = []
            legacy = [doc_id for doc_id, version in active_versions.items() if version is None]
            versions = [version for version in active_versions.values() if version is not None]
            if legacy:
                from qdrant_client.models import IsEmptyCondition, PayloadField

                alternatives.append(Filter(must=[FieldCondition(key="doc_id", match=MatchAny(any=legacy)),
                                                IsEmptyCondition(is_empty=PayloadField(key="version_id"))]))
            if versions:
                alternatives.append(FieldCondition(key="version_id", match=MatchAny(any=versions)))
            conditions.append(Filter(should=alternatives))

        result = self.client.query_points(
            self.collection,
            query=query_vector,
            limit=top_k,
            query_filter=Filter(must=conditions),
        )
        return [
            RetrievedChunk(
                chunk_id=str(p.payload.get("chunk_id")),
                doc_id=str(p.payload.get("doc_id", "")),
                doc_title=str(p.payload.get("doc_title", "")),
                text=str(p.payload.get("text", "")),
                source=str(p.payload.get("source", "")),
                score=p.score or 0.0,
                tenant_id=tenant_id,
                extra=_location(p.payload),
            )
            for p in result.points
        ]

    def delete_doc(self, tenant_id: str, doc_id: str) -> int:
        from qdrant_client.models import FieldCondition, Filter, MatchValue

        flt = Filter(
            must=[
                FieldCondition(key="tenant_id", match=MatchValue(value=tenant_id)),
                FieldCondition(key="doc_id", match=MatchValue(value=doc_id)),
            ]
        )
        result = self.client.delete(self.collection, points_selector=flt)
        return 1 if getattr(result, "status", "completed") else 0

    def count(self, tenant_id: str | None = None) -> int:
        from qdrant_client.models import FieldCondition, Filter, MatchValue

        flt = None
        if tenant_id is not None:
            flt = Filter(must=[FieldCondition(key="tenant_id", match=MatchValue(value=tenant_id))])
        result = self.client.count(self.collection, count_filter=flt, exact=True)
        return result.count

    def scroll_tenant(self, tenant_id: str) -> list[dict]:
        """分页取回该租户全部原始分块 payload（与稠密臂同源同界），供 BM25 重建使用。"""
        from qdrant_client.models import FieldCondition, Filter, MatchValue

        flt = Filter(must=[FieldCondition(key="tenant_id", match=MatchValue(value=tenant_id))])
        chunks, offset = [], None
        while True:
            points, offset = self.client.scroll(
                self.collection, scroll_filter=flt, with_payload=True, with_vectors=False, limit=256, offset=offset
            )
            chunks.extend(dict(p.payload) for p in points)
            if offset is None:
                return chunks


def _location(payload):
    return {key: payload[key] for key in ("version_id", "version", "parent_id", "page_start", "page_end",
                                         "heading_path", "content_type", "source_name", "parser") if key in payload}


def get_vector_store(settings):
    if settings.vector_store_backend == "memory":
        return InMemoryVectorStore(dim=settings.embedding_dim)
    from app.rag.milvus_store import MilvusVectorStore

    return MilvusVectorStore(
        uri=settings.milvus_uri,
        collection=settings.milvus_collection,
        dim=settings.embedding_dim,
        token=settings.milvus_token,
        db_name=settings.milvus_db_name,
        bm25_enabled=settings.milvus_bm25_enabled,
        index_type=settings.milvus_index_type,
        consistency_level=settings.milvus_consistency_level,
    )
