"""官方指南消融。默认离线，回答核验仅在显式传入评测容器时调用。"""
import re
from statistics import mean, median
from time import perf_counter

from app.db.models import Document
from app.rag.bm25 import BM25Retriever
from app.rag.embeddings import MockEmbedding
from app.rag.fusion import rrf_fuse
from app.rag.rerank import HeuristicReranker, rerank_guides
from app.rag.vector_store import InMemoryVectorStore
from app.services.kb_service import structured_chunk_doc
from app.services.official_library import BY_ID, OFFICIAL_TENANT, guide_content
from app.services.official_wiki import wiki_route

# 每题标注需要同时覆盖的原文，重复分块不重复计分。
CASES = [
    ("exact", "QueuePool limit of size 5 overflow 10 reached", ["sqlalchemy-pool"]),
    ("exact", "ORA 以外，MySQL 报 ER_LOCK_DEADLOCK 1213", ["mysql-deadlock-gap-lock"]),
    ("exact", "PostgreSQL 53300 too many clients already", ["postgres-connections"]),
    ("exact", "Kubernetes 容器 CrashLoopBackOff", ["k8s-pod-crashloop-oom"]),
    ("exact", "SSL DECRYPTION_FAILED_OR_BAD_RECORD_MAC after preload", ["python-gunicorn-preload-fork-safety"]),
    ("exact", "Redis MOVED slot endpoint", ["redis-cluster-slot-failover"]),
    ("cascade", "结算偶尔 504，重启后短暂恢复，怎么区分慢查询和等连接？",
     ["cascade-504-db-pool-exhaustion", "sqlalchemy-pool"]),
    ("cascade", "更新配置后只有新副本起不来，访问返回502", ["cascade-502-startup-config-regression", "docker-logs"]),
    ("cascade", "主库磁盘满，副本落后，如何确认 WAL 为什么没清掉？",
     ["postgres-replication-lag-slot", "cascade-disk-full-wal-crash"]),
    ("cascade", "流量没涨但是热点键到期时大量查询打到数据库", ["cascade-cache-stampede-db-cpu", "redis-bigkey-hotkey-fork"]),
    ("cascade", "用户反复登录，缓存驱逐上升，登录服务跟着变慢", ["cascade-redis-eviction-session-storm", "redis-memory-slowlog"]),
    ("cascade", "任务积压后消费者被杀，重启后订单又重复执行", ["cascade-queue-backlog-worker-oom", "celery-worker-prefetch-visibility"]),
    ("cascade", "大量短连接打到上游偶尔连不上，端口耗尽怎么判断？", ["cascade-conntrack-ephemeral-port", "linux-disk-fd-network"]),
    ("cascade", "服务 IP 能访问，但容器内部域名不通，出现 EAI_AGAIN", ["cascade-dns-timeout-upstream-hang", "docker-network-bridge-dns"]),
    ("cascade", "上线时改表卡住，随后其他请求都在等锁", ["release-migration-schema-lock", "postgres-locks-slow-query"]),
    ("cascade", "断开 WebSocket 后句柄持续增加，出现 too many open files", ["uvicorn-websocket-disconnect-leak", "linux-disk-fd-network"]),
    ("cascade", "容器退出码137，接着其他副本也过载了", ["cascade-oom-kill-traffic-shift", "docker-state"]),
    ("cascade", "Webhook 换证书后发布失败，检查证书链还是 Ingress？", ["cascade-tls-cert-chain-webhook-fail", "nginx-tls-413-sse"]),
    ("extra", "多台副本一起报 OOMKilled，流量转移后可用实例更少", ["cascade-oom-kill-traffic-shift", "k8s-pod-crashloop-oom"]),
    ("extra", "突然登出后出现频繁登录，怎样查看 Redis 的内存情况？", ["cascade-redis-eviction-session-storm", "redis-memory-slowlog"]),
    ("extra", "空闲后首个请求被重置，后续一直正常", ["nginx-keepalive-upstream-reset", "nginx-upstream"]),
    ("extra", "启动失败，查看容器重启之前的缺配置日志", ["docker-logs", "cascade-502-startup-config-regression"]),
    ("extra", "MySQL 线程反复死锁，该核对哪些会话？", ["mysql-deadlock-gap-lock", "mysql-connections-slow"]),
    ("extra", "怀疑事件循环阻塞，worker timeout 怎么诊断", ["fastapi-gunicorn-worker-timeout", "python-asyncio-blocking-leak"]),
]


# 独立验收题与原 24 题分开统计。保留“官方指南”入口措辞，便于复用同一问题核查回答引用。
HOLDOUT = [
    ("holdout", "按官方指南，订单容器一发版就退，代理报 Bad Gateway，怎样从退出前的日志查缺少环境变量？",
     ["cascade-502-startup-config-regression", "docker-logs"]),
    ("holdout", "请查官方指南，结账请求拿不到数据库连接，网关等了很久，怎么核实 SQLAlchemy 池的等待？",
     ["cascade-504-db-pool-exhaustion", "sqlalchemy-pool"]),
    ("holdout", "依据官方指南，Redis 热键失效后读库负载突增，如何区分访问集中和单个键体积过大？",
     ["cascade-cache-stampede-db-cpu", "redis-bigkey-hotkey-fork"]),
    ("holdout", "查官方指南，Postgres 执行 ALTER TABLE 加列时普通读请求也挂起了，怎样找到阻塞者？",
     ["release-migration-schema-lock", "postgres-locks-slow-query"]),
    ("holdout", "查官方指南，Compose 中服务名不通，直连 IP 却正常，怎么判断时间是否耗在解析阶段？",
     ["docker-network-bridge-dns", "cascade-dns-timeout-upstream-hang"]),
    ("holdout", "按官方指南，释放过磁盘空间又被 WAL 占满了，已停用的订阅和复制槽该怎么核对？",
     ["cascade-disk-full-wal-crash", "postgres-replication-lag-slot"]),
    ("control", "按官方指南，Node.js 报 JavaScript heap out of memory 应先观察什么？",
     ["nodejs-heap-eventloop"]),
    ("control", "请查官方指南，systemd 提示 Start request repeated too quickly 怎么看第一次失败？",
     ["systemd-service-failure"]),
]


def evaluate_answer(container, case):
    """复用普通问答的前三条片段。编号和预期文档自动比对，论断是否有依据需对照片段复核。"""
    from app.agent.nodes import DiagnosisNodes

    _, question, docs = case
    result = DiagnosisNodes(container).personal_support({
        "tenant_id": "wiki-eval", "user_id": "wiki-eval", "support_workflow": "chat",
        "intent": "chat_retrieve", "question": question,
    })
    hits = {hit["citation_id"]: hit for hit in result.get("hits", [])}
    refs = {int(n) for n in re.findall(r"\[(\d+)\]", result["answer"])}
    cited = {hits[n]["doc_id"] for n in refs & hits.keys()}
    gold = {"official-" + doc for doc in docs}
    return {"question": question, "answer": result["answer"], "invalid": sorted(refs - hits.keys()),
            "missing": sorted(gold - cited), "cited": sorted(cited),
            "sources": {n: (h["doc_id"], h["text"]) for n, h in hits.items()}}


def evaluate():
    store, sparse, embed = InMemoryVectorStore(), BM25Retriever(), MockEmbedding()
    chunks = []
    for key, item in BY_ID.items():
        doc = Document(id=key, title=item["title"], source=item["url"], content=guide_content(item))
        chunks.extend(structured_chunk_doc(doc)[1])
    store.upsert(OFFICIAL_TENANT, chunks, embed.embed([c["text"] for c in chunks]))
    sparse.replace_tenant(OFFICIAL_TENANT, chunks)
    active = dict.fromkeys(BY_ID)
    metrics, timings = {}, []
    incremental = unique = lost = 0
    for group, query, docs in CASES + HOLDOUT:
        gold = {"official-" + doc for doc in docs}
        dense = store.search(OFFICIAL_TENANT, embed.embed([query])[0], top_k=8)
        bm25 = sparse.search(OFFICIAL_TENANT, query, top_k=8)
        start = perf_counter()
        wiki = wiki_route(query, active)
        timings.append((perf_counter() - start) * 1000)
        baseline = rrf_fuse([dense, bm25])
        trial = rrf_fuse([dense, bm25], wiki=wiki)
        before = {h.doc_id for h in baseline} & gold
        after = {h.doc_id for h in trial} & gold
        if group not in ("holdout", "control"):
            incremental += len(after - before)
            unique += len(after - {h.doc_id for h in dense + bm25})
            lost += len(before - after)
        rerank = HeuristicReranker()
        dual = rrf_fuse([dense, bm25], top_k=15)
        triple = rrf_fuse([dense, bm25], wiki=wiki, top_k=15)
        for name, hits in (("dense", dense), ("bm25", bm25), ("hybrid", baseline), ("wiki+hybrid", trial),
                           ("hybrid+rerank", rerank.rerank(query, dual)),
                           ("wiki+hybrid+rerank", rerank.rerank(query, triple)),
                           ("hybrid+diverse", rerank_guides(rerank, query, dual, 5)),
                           ("wiki+hybrid+diverse", rerank_guides(rerank, query, triple, 5))):
            found = [h.doc_id for h in hits[:5]]
            metrics.setdefault((group, name), []).append((
                len(set(found) & gold) / len(gold),
                next((1 / i for i, key in enumerate(found, 1) if key in gold), 0),
            ))
    for key, values in metrics.items():
        print(*key, "Recall@5 / MRR@5", *(round(mean(col), 3) for col in zip(*values)))
    print("原 24 题新增有效文档 / 仅 Wiki 召回 / 丢失", incremental, unique, lost)
    print("Wiki 本地匹配中位数、P95 ms", round(median(timings), 2), round(sorted(timings)[-2], 2))


if __name__ == "__main__":
    evaluate()
