# Milvus：Segment 建索引、加载 OOM 与 HNSW / BM25 排查

## 1. 现象指纹与精确错误码

2.5.x 由 QueryNode 接收 growing Segment，封存为 sealed 后由 IndexNode 读对象存储并建索引，再 handoff 为历史段。Standalone 共享进程。加载报 `memory limit exceeded[predict=…][limit=…]` 时查资源预估拒绝，`OOMKilled` 或 cgroup `oom_kill` 增量提供实际 OOM 证据，137 单独需另核实。[2.5.x 数据处理](https://milvus.io/docs/v2.5.x/data_processing.md)

## 2. 排查决策树与分步只读取证

1. 对齐 Collection、字段、索引和 UTC 窗口。查 `describe_index` 与 `get_load_state`。索引积压时看 IndexNode、Segment ID 及对象存储时延。索引完成而加载未就绪时，查 QueryNode 段分布和内存预算。[索引状态](https://milvus.io/api-reference/pymilvus/v2.5.x/MilvusClient/Management/describe_index.md) [加载状态](https://milvus.io/api-reference/pymilvus/v2.5.x/MilvusClient/Management/get_load_state.md)
2. 角色曾重启时，按容器和 Segment ID 对齐 `--previous` 与 Pod 事件，结合故障窗口 cgroup 监控区分 RSS、页缓存和上限。Pod 未退出而 `predict > limit` 时查候选节点余量、并发加载及副本。
3. HNSW 查图邻接参数 `M`、构建 `efConstruction`、查询 `ef`。BM25 核对 analyzer、`SPARSE_FLOAT_VECTOR`、`SPARSE_INVERTED_INDEX` 与 metric。[HNSW](https://milvus.io/docs/v2.5.x/hnsw.md) [全文检索](https://milvus.io/docs/v2.5.x/full-text-search.md)

```bash
ns=example-ns
pod=milvus-example-querynode
container=querynode
kubectl describe pod "$pod" -n "$ns"
kubectl logs "$pod" -n "$ns" -c "$container" --timestamps --tail=160
kubectl logs "$pod" -n "$ns" -c "$container" --previous --timestamps --tail=120
# MILVUS_URI、MILVUS_TOKEN 从已授权环境获取，不打印
python - <<'PY'
import os
from pymilvus import MilvusClient

client = MilvusClient(uri=os.environ["MILVUS_URI"], token=os.environ["MILVUS_TOKEN"])
collection = "collection_example"
print(client.get_load_state(collection))
index = client.describe_index(collection, "index_example")
for key in ("index_type", "state", "indexed_rows", "pending_index_rows"):
    print(key, index.get(key))
PY
```

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 参考口径 | 判断条件 |
| --- | --- | --- |
| FLOAT_VECTOR 原始大小 | 行数 × 维度 × 4 字节 | 仅估原始向量，容量需另算图、标量字段、growing 段和副本 |
| `pending_index_rows` | 同类写入和 Segment 规模的基线 | 持续增长且索引速率低于封存速率时查构建积压 |
| 实际内存 peak／limit | 85% 可作经验触发 | 按角色看峰值和 OOM 增量；按副本和每节点段分布估容量 |
| HNSW `M`／`efConstruction` | 越大通常图越密或构建越重 | 用同样本对比 build 峰值、加载内存和 recall，`ef` 另测搜索 |
| BM25 稀疏索引 | 词表、分词和非零项分布按数据测量 | 勿套用稠密向量的体积公式，验证代表查询的相关性 |

## 4. 典型日志样本与解读

```text
11:05:13Z component=querynode collection=collection_example segment=seg-example-07 error="memory limit exceeded[predict=1.9e+10][limit=1.7e+10]"
11:05:16Z api collection=collection_example index_state=Finished load_state=Loading
11:09:42Z kubelet component=indexnode container=indexnode last_reason=OOMKilled exitCode=137
```

脱敏样例中 `predict`、`limit` 是加载预测和预算，按 Segment 关联候选节点。索引 `Finished` 与 `Loading` 可同时出现。最后一行是另一轮 IndexNode 终止，单独查构建峰值。

## 5. 常见误判反例与止血红线

- growing Segment 可连同历史段参与搜索，已写入行数与已索引行数有合理差距。判断积压须结合封存和任务进度。
- mmap 使用页缓存和本地盘，仍应单测构建内存。避免在峰值反复 flush、load 或 release 整库。[2.5.x mmap](https://milvus.io/docs/v2.5.x/mmap.md)
- BM25 稀疏字段还承担文本匹配。轻量化加载时明确保留过滤、输出及搜索所需的字段。

## 6. 根治方案与恢复验收标准

构建压力先降目标任务并行，或试验较小的 HNSW 构建参数。加载压力按版本评估节点容量、分区、按字段加载或 mmap。在隔离 Collection 实测召回与 p95 后灰度，保留原 Collection、索引参数及路由用于回滚。[2.5.x 加载与释放](https://milvus.io/docs/v2.5.x/load-and-release.md)

目标段索引积压回归基线，状态 Loaded，原 dense 和 BM25 查询均返回预期结果。覆盖同批量写入、加载与查询峰值，核对内存余量、OOM 增量、召回、相关性及 p95。
