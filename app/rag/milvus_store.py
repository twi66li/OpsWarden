"""Milvus 存储、原生 BM25 与服务端混合检索。"""

import json

from pymilvus import AnnSearchRequest, DataType, Function, FunctionType, MilvusClient, RRFRanker

from app.rag.vector_store import RetrievedChunk, _location

_BM25_ANALYZER = {"tokenizer": "jieba", "filter": ["cnalphanumonly", "lowercase"]}
_BM25_SEARCH_PARAMS = {"metric_type": "BM25", "params": {}}


def _literal(value: str) -> str:
    # 过滤值只作为 JSON 字符串常量，不能成为 Milvus 表达式。
    return json.dumps(value, ensure_ascii=False)


def _scope(tenant_id: str, active_versions: dict | None = None) -> str:
    scope = f"tenant_id == {_literal(tenant_id)}"
    if active_versions is not None:
        versions = " or ".join(
            f"(doc_id == {_literal(doc_id)} and version_id == {_literal(version or '')})"
            for doc_id, version in active_versions.items()
        )
        scope += f" and ({versions})"
    return scope


def _hits_to_chunks(results, tenant_id):
    chunks = []
    for hit in results[0] if results else ():
        payload = hit["entity"]["payload"]
        chunks.append(RetrievedChunk(
            chunk_id=payload["chunk_id"], doc_id=payload["doc_id"], doc_title=payload["doc_title"],
            text=payload["text"], source=payload.get("source", ""), score=float(hit["distance"]),
            tenant_id=tenant_id, extra=_location(payload),
        ))
    return chunks


class MilvusVectorStore:
    def __init__(
        self, uri: str, collection: str, dim: int, token: str = "", db_name: str = "default",
        bm25_enabled: bool = True, index_type: str = "HNSW", consistency_level: str = "Strong",
    ):
        self.collection, self.dim = collection, dim
        self.bm25_enabled = bm25_enabled
        self.index_type = index_type
        self.consistency_level = consistency_level
        self.client = MilvusClient(uri=uri, token=token, db_name=db_name, timeout=15)
        if not self.client.has_collection(collection_name=collection):
            self._create_collection()
        fields = {field["name"]: field for field in self.client.describe_collection(collection_name=collection)["fields"]}
        expected = {"chunk_id": DataType.VARCHAR, "tenant_id": DataType.VARCHAR, "doc_id": DataType.VARCHAR,
                    "version_id": DataType.VARCHAR, "payload": DataType.JSON, "vector": DataType.FLOAT_VECTOR}
        if any(name not in fields or fields[name]["type"] != dtype for name, dtype in expected.items()):
            raise ValueError("Milvus collection schema 与 OpsPilot 不匹配")
        if not fields["chunk_id"].get("is_primary") or int(fields["vector"]["params"]["dim"]) != dim:
            raise ValueError("Milvus 主键或向量维度不匹配")
        self._has_bm25_schema = (
            fields.get("text", {}).get("type") == DataType.VARCHAR
            and fields.get("sparse_vector", {}).get("type") == DataType.SPARSE_FLOAT_VECTOR
        )
        if self.bm25_enabled and not self._has_bm25_schema:
            raise ValueError(
                f"Milvus 集合 {collection} 缺少原生 BM25 的 text 或 sparse_vector 字段。"
                "请设置新的 MILVUS_COLLECTION 并运行 python -m scripts.migrate_milvus_bm25，"
                "或设置 MILVUS_BM25_ENABLED=false 继续使用旧集合。"
            )
        index = self.client.describe_index(collection_name=collection, index_name="vector")
        if index.get("metric_type") != "COSINE":
            raise ValueError("Milvus 向量索引必须使用 COSINE")
        # 已建集合以服务端索引为准，旧 FLAT 集合仍使用原搜索参数。
        self.index_type = index.get("index_type") or index_type
        self.client.load_collection(collection_name=collection)

    @property
    def supports_native_bm25(self) -> bool:
        return self.bm25_enabled

    def _create_collection(self):
        schema = MilvusClient.create_schema(auto_id=False, enable_dynamic_field=False)
        schema.add_field("chunk_id", DataType.VARCHAR, is_primary=True, max_length=128)
        for name in ("tenant_id", "doc_id", "version_id"):
            schema.add_field(name, DataType.VARCHAR, max_length=128)
        if self.bm25_enabled:
            schema.add_field("text", DataType.VARCHAR, max_length=65535,
                             enable_analyzer=True, analyzer_params=_BM25_ANALYZER)
        schema.add_field("payload", DataType.JSON)
        schema.add_field("vector", DataType.FLOAT_VECTOR, dim=self.dim)
        if self.bm25_enabled:
            schema.add_field("sparse_vector", DataType.SPARSE_FLOAT_VECTOR)
            schema.add_function(Function(name="text_bm25_emb", function_type=FunctionType.BM25,
                                         input_field_names=["text"], output_field_names=["sparse_vector"]))

        indexes = MilvusClient.prepare_index_params()
        dense_params = {"M": 16, "efConstruction": 200} if self.index_type == "HNSW" else {}
        indexes.add_index(field_name="vector", index_name="vector", index_type=self.index_type,
                          metric_type="COSINE", params=dense_params)
        if self.bm25_enabled:
            indexes.add_index(field_name="sparse_vector", index_name="sparse_vector",
                              index_type="SPARSE_INVERTED_INDEX", metric_type="BM25")
        self.client.create_collection(collection_name=self.collection, schema=schema,
                                      index_params=indexes, consistency_level=self.consistency_level)

    def _dense_search_params(self, top_k):
        return {"metric_type": "COSINE", "params": {"ef": max(64, top_k)} if self.index_type == "HNSW" else {}}

    def upsert(self, tenant_id: str, chunks: list[dict], vectors: list[list[float]]) -> None:
        if len(chunks) != len(vectors) or any(len(vector) != self.dim for vector in vectors):
            raise ValueError("分块数量或向量维度不匹配")
        if not chunks:
            return
        rows = []
        for chunk, vector in zip(chunks, vectors):
            row = {"chunk_id": chunk["chunk_id"], "tenant_id": tenant_id, "doc_id": chunk["doc_id"],
                   "version_id": chunk.get("version_id") or "", "payload": {**chunk, "tenant_id": tenant_id},
                   "vector": vector}
            if self._has_bm25_schema:
                text = f"{chunk.get('doc_title') or ''} {chunk['text']}"
                row["text"] = text.encode("utf-8")[:65000].decode("utf-8", errors="ignore")
            rows.append(row)
        self.client.upsert(collection_name=self.collection, data=rows)

    def search(self, tenant_id: str, query_vector: list[float], top_k: int = 5,
               active_versions: dict | None = None) -> list[RetrievedChunk]:
        if active_versions is not None and not active_versions:
            return []
        results = self.client.search(
            collection_name=self.collection, data=[query_vector], anns_field="vector", limit=top_k,
            filter=_scope(tenant_id, active_versions), output_fields=["payload"],
            search_params=self._dense_search_params(top_k), consistency_level=self.consistency_level,
        )
        return _hits_to_chunks(results, tenant_id)

    def search_bm25(self, tenant_id: str, query_text: str, top_k: int = 5,
                    active_versions: dict | None = None) -> list[RetrievedChunk]:
        if active_versions == {} or not query_text.strip():
            return []
        if not self.supports_native_bm25:
            raise ValueError("当前集合未启用 Milvus 原生 BM25")
        results = self.client.search(
            collection_name=self.collection, data=[query_text], anns_field="sparse_vector", limit=top_k,
            filter=_scope(tenant_id, active_versions), output_fields=["payload"],
            search_params=_BM25_SEARCH_PARAMS, consistency_level=self.consistency_level,
        )
        return _hits_to_chunks(results, tenant_id)

    def search_hybrid(self, tenant_id: str, query_text: str, query_vector: list[float], top_k: int = 5,
                      rrf_k: int = 60, active_versions: dict | None = None) -> list[RetrievedChunk]:
        if active_versions == {}:
            return []
        if not query_text.strip():
            return self.search(tenant_id, query_vector, top_k=top_k, active_versions=active_versions)
        if not self.supports_native_bm25:
            raise ValueError("当前集合未启用 Milvus 原生 BM25")
        scope = _scope(tenant_id, active_versions)
        requests = [
            AnnSearchRequest(data=[query_vector], anns_field="vector",
                             param=self._dense_search_params(top_k), limit=top_k, expr=scope),
            AnnSearchRequest(data=[query_text], anns_field="sparse_vector",
                             param=_BM25_SEARCH_PARAMS, limit=top_k, expr=scope),
        ]
        results = self.client.hybrid_search(
            collection_name=self.collection, reqs=requests, ranker=RRFRanker(k=rrf_k), limit=top_k,
            output_fields=["payload"], consistency_level=self.consistency_level,
        )
        return _hits_to_chunks(results, tenant_id)

    def delete_doc(self, tenant_id: str, doc_id: str) -> int:
        result = self.client.delete(
            collection_name=self.collection, filter=f"{_scope(tenant_id)} and doc_id == {_literal(doc_id)}",
        )
        return result["delete_count"]

    def count(self, tenant_id: str | None = None) -> int:
        rows = self.client.query(
            collection_name=self.collection, filter=_scope(tenant_id) if tenant_id is not None else "",
            output_fields=["count(*)"], consistency_level=self.consistency_level,
        )
        return int(rows[0]["count(*)"])

    def scroll_tenant(self, tenant_id: str) -> list[dict]:
        iterator = self.client.query_iterator(
            collection_name=self.collection, filter=_scope(tenant_id), output_fields=["payload"],
            batch_size=256, consistency_level=self.consistency_level,
        )
        chunks = []
        try:
            while batch := iterator.next():
                chunks.extend(dict(row["payload"]) for row in batch)
        finally:
            iterator.close()
        return chunks

    def health(self) -> str:
        # 查询而不是仅看 SDK 对象存在，确保 collection 已加载且实际可读。
        self.count()
        return "ok"
