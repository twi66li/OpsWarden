# Elasticsearch：集群 Yellow / Red、未分配分片与磁盘只读保护排查

## 1. 现象指纹与精确错误码

`yellow` 表示主分片均分配但有副本未分配。`red` 至少有一个主分片未分配，影响相应索引。写入报 `cluster_block_exception` 或 `FORBIDDEN/12/index read-only / allow delete (api)` 时，核对索引的 `index.blocks.read_only_allow_delete` 和承载其分片的节点磁盘。[Elastic 集群健康排查](https://www.elastic.co/docs/troubleshoot/elasticsearch/red-yellow-cluster-status)

## 2. 排查决策树与分步只读取证

1. 用 `_cluster/health` 记录颜色及未分配数量，用 `_cat/shards` 找具体索引、分片和主副标识。`unassigned.reason` 记录导致未分配的事件。用 `_cluster/allocation/explain` 指定分片，再确认当前 `deciders` 与 `can_allocate`。[8.19 分配解释 API](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/cluster-allocation-explain.html)
2. 结合 `_cat/allocation` 与实际水位。`disk_threshold` 为 NO 时查同层容量。单节点的 `same_shard=NO` 对应主副本不能同节点放置。`filter`、`awareness` 和 `shards_limit` 指向相应规则。
3. 若 `no_valid_shard_copy`，先查离线节点、卷和快照。若正在初始化或迁移，观察进度及失败。写阻塞时另读目标索引的 block 设置。

```bash
es=https://es.example.invalid:9200
# ES_NETRC 指向本机已授权只读身份配置
es_args=(-fsS --netrc-file "$ES_NETRC")
curl "${es_args[@]}" "$es/_cluster/health?pretty"
curl "${es_args[@]}" "$es/_cat/shards?v&h=index,shard,prirep,state,unassigned.reason"
curl "${es_args[@]}" "$es/_cat/allocation?v"
curl "${es_args[@]}" -X GET -H 'Content-Type: application/json' \
  "$es/_cluster/allocation/explain?include_disk_info=true" \
  --data '{"index":"orders-example","shard":0,"primary":false}'
curl "${es_args[@]}" "$es/_cluster/settings?include_defaults=true&filter_path=*.cluster.routing.allocation"
curl "${es_args[@]}" "$es/orders-example/_settings?filter_path=*.settings.index.blocks.read_only_allow_delete"
```

## 3. 核心指标与参数阈值对照表

| 参数 | 8.19 默认值或基线 | 判断条件 |
| --- | --- | --- |
| low watermark | 已用 85%，max headroom 200GB | 节点超过低水位后限制接收分片，新建索引主分片有例外 |
| high watermark | 已用 90%，max headroom 150GB | 促使分片迁出；节点回落到高水位以下后自动解除洪水块 |
| flood stage | 已用 95%，max headroom 100GB | 给在该节点有分片的索引施加写入保护 |
| 主／副分片 UNASSIGNED | 主分片期望为 0，副分片按部署目标 | 用 `prirep=p/r` 区分，单节点开发环境可能预期为黄 |
| 分片上限 | 对照实际分配设置及 explain | 节点分片分配上限与集群创建分片上限分别核对 |

显式设置水位时，对应 max headroom 默认值可能不再生效。若水位用字节表示，按可用空间判断。数据层独立做分配决策，要查同层空余节点。[8.19 水位与分配规则](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/modules-cluster.html)

## 4. 典型日志样本与解读

```text
2026-12-09T06:00:13Z api status=429 error.type=cluster_block_exception reason="TOO_MANY_REQUESTS/12/disk usage exceeded flood-stage watermark" index=orders-example
06:00:14Z allocation node=node-example-a disk.percent=96 disk.avail=18gb
06:00:16Z explain index=orders-example shard=0 primary=false can_allocate=no node=node-example-b decider=disk_threshold decision=NO
```

脱敏样例中 `error.type` 对应写阻塞。`disk.percent` 与 `disk.avail` 需对照 max headroom。`primary=false` 表示副本；候选节点的 `disk_threshold=NO` 指向磁盘限制。

## 5. 常见误判反例与止血红线

- 单节点开发环境的预期 Yellow 无法解释线上写保护，仍需查磁盘和目标索引 block。
- `read_only_allow_delete` 可允许删除整个索引以释放空间。为释放磁盘而批量删除文档反而可能增加写入与合并压力。
- 水位未恢复时避免强行去块或关闭磁盘检查。无有效主分片副本时切勿直接强制提升过期副本，先确认恢复来源。

## 6. 根治方案与恢复验收标准

先限制相关写入任务、扩容同数据层或依保留策略归档经验证可恢复的旧索引。规则错误时记录节点属性，小范围修复选择条件。回滚原规则后观察迁移；归档前验证快照。[8.19 集群故障处理](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/fix-common-cluster-issues.html)

节点回到高水位以下后核实索引解块，确认主分片全部已分配，集群达到 Green 或约定开发基线。同层磁盘长期目标为低于低水位。用获批样本复测写入再查询，记录状态码、延迟和失败分片，并在下一业务峰值复查水位。
