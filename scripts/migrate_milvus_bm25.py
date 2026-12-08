"""复制 Milvus 稠密集合到新 BM25 集合并校验 payload 和向量。"""

import argparse
import json
from collections import defaultdict

from pymilvus import DataType, MilvusClient

from app.config import get_settings
from app.rag.milvus_store import MilvusVectorStore
from scripts.migrate_milvus import fingerprint

_FIELDS = ["chunk_id", "tenant_id", "doc_id", "version_id", "payload", "vector"]


def _batches(client, collection):
    iterator = client.query_iterator(collection_name=collection, output_fields=_FIELDS,
                                     batch_size=128, consistency_level="Strong")
    try:
        while batch := iterator.next():
            for row in batch:
                payload = row["payload"]
                if (not row["tenant_id"] or any(row[key] != payload.get(key) for key in _FIELDS[:3])
                        or row["version_id"] != (payload.get("version_id") or "")):
                    raise ValueError("集合中的分块标识或资料域与 payload 不一致")
            yield batch
    finally:
        iterator.close()


def _collection_fingerprint(client, collection):
    return fingerprint(row for batch in _batches(client, collection) for row in batch)


def migrate(client, source: str, target: str, settings, *, dry_run: bool = False) -> dict:
    if not source or not target or source == target:
        raise ValueError("请为源与目标指定不同的集合名")
    if not client.has_collection(collection_name=source):
        raise ValueError(f"源集合不存在：{source}")
    fields = {field["name"]: field for field in client.describe_collection(collection_name=source)["fields"]}
    if not all(name in fields for name in _FIELDS) or fields["vector"]["type"] != DataType.FLOAT_VECTOR:
        raise ValueError("源集合缺少 OpsPilot 所需的稠密向量或分块字段")
    dim = int(fields["vector"]["params"]["dim"])
    client.load_collection(collection_name=source)
    expected = _collection_fingerprint(client, source)
    report = {"source_collection": source, "target_collection": target, "dim": dim,
              "source": expected, "dry_run": dry_run}
    if dry_run:
        return report

    store = MilvusVectorStore(settings.milvus_uri, target, dim, token=settings.milvus_token,
                              db_name=settings.milvus_db_name, bm25_enabled=True,
                              index_type=settings.milvus_index_type, consistency_level=settings.milvus_consistency_level)
    try:
        actual = _collection_fingerprint(store.client, target)
        if actual["count"]:
            if actual != expected:
                raise ValueError("目标集合已有其他内容，请指定新的目标集合")
        else:
            for batch in _batches(client, source):
                by_tenant = defaultdict(list)
                for row in batch:
                    by_tenant[row["tenant_id"]].append(row)
                for tenant, rows in by_tenant.items():
                    store.upsert(tenant, [row["payload"] for row in rows], [row["vector"] for row in rows])
            store.client.flush(collection_name=target)
            actual = _collection_fingerprint(store.client, target)

        if _collection_fingerprint(client, source) != expected:
            raise ValueError("迁移期间源集合发生变化，请核对源数据后使用新的目标集合重试")
        if actual != expected:
            raise ValueError("目标集合的条数或 payload/向量摘要与源集合不一致")
        return {**report, "target": actual, "verified": True}
    finally:
        store.client.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, help="源集合名")
    parser.add_argument("--target", required=True, help="新 BM25 集合名")
    parser.add_argument("--dry-run", action="store_true", help="只盘点源集合的条数和摘要")
    args = parser.parse_args()
    settings = get_settings()
    client = MilvusClient(uri=settings.milvus_uri, token=settings.milvus_token,
                          db_name=settings.milvus_db_name, timeout=30)
    try:
        report = migrate(client, args.source, args.target, settings, dry_run=args.dry_run)
        print(json.dumps(report, ensure_ascii=False))
    finally:
        client.close()


if __name__ == "__main__":
    main()
