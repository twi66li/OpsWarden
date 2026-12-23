# Redis Cluster：槽位迁移、重定向与故障转移

核对日期 2026-12-09，适用 Redis 7.x。`CLUSTER SHARDS` 自 7.0 提供。

## 1. 现象指纹与精确错误码

`MOVED <slot> <endpoint>` 表示请求应去当前槽主节点，客户端通常刷新槽缓存。`ASK <slot> <endpoint>` 是迁移期间对该次请求的临时重定向，集群客户端在目标连接上用 `ASKING` 后重发；保持常规槽表。`TRYAGAIN` 可能是迁移中同槽多键暂时分布在两侧。`CROSSSLOT` 表示一次多键操作跨槽。`CLUSTERDOWN` 则要看整体槽覆盖、投票和节点互联。 [Redis Cluster 规范](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)

## 2. 排查决策树与分步只读取证

1. 用故障前后时间对齐发布、扩缩容、槽迁移和主从切换，查看错误分布按客户端版本、槽还是节点集中。从受影响客户端的网络位置记录新端点能否访问，核对集群公布的地址、端口、TLS 和防火墙变更。
2. 有 `ASK` 或 `TRYAGAIN` 时对照源节点、目标节点和迁移计划；`CLUSTER NODES` 中迁出和导入标记只会出现在相关视角。持续大量 `MOVED` 时比较两三个节点的槽归属、配置纪元和客户端已缓存的槽表。
3. 有 `CLUSTERDOWN` 时确认 `cluster_state`、槽覆盖、`fail?` / `fail`、主节点互联及从节点角色。对照 `PFAIL` 与正式 `FAIL`，检查节点总线而不是只测客户端端口。结合 `INFO replication` 的链路状态与偏移评估数据恢复点。

```bash
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" CLUSTER INFO
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" CLUSTER SHARDS
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" CLUSTER NODES
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" CLUSTER KEYSLOT "$REDIS_SAMPLE_KEY"
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO replication
```

用既有授权和 TLS 配置，至少两节点各采一次。槽数、配置纪元和角色可保留，节点 ID、公布地址、键名先做稳定替换。 [CLUSTER INFO](https://redis.io/docs/latest/commands/cluster-info/) · [CLUSTER SHARDS](https://redis.io/docs/latest/commands/cluster-shards/) · [CLUSTER NODES](https://redis.io/docs/latest/commands/cluster-nodes/)

## 3. 核心指标与参数阈值对照表

阈值为示例，结合客户端发现周期、`cluster-node-timeout`、可用性和 RPO 调整。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| 槽覆盖、状态和角色 | 16,384 个槽均分配，健康节点视图一致 | 任一槽未覆盖或状态变成 `fail`，立即检查主节点和选举 |
| `cluster_slots_pfail` / `cluster_slots_fail` | 常态为 0 | 持续超过一个探测窗或出现 fail，比较多节点视图 |
| `MOVED` / `ASK` 占请求比例 | 常态接近 0，迁移时可短升 | 迁移完成后仍超过 1% 持续 5 分钟，查客户端拓扑 |
| 主从偏移差、链路状态 | 偏移随负载收敛 | 断链超过预案窗口或偏移差超过 RPO，暂停计划切换 |
| 分片 P95 和失败重试率 | 满足同分片 SLA | P95 超两倍正常值同时有重定向新增，查重试预算 |

集群是否允许部分槽可用受配置影响。某个节点能读写几个键，只覆盖了该节点和对应槽的视角。 [槽状态字段](https://redis.io/docs/latest/commands/cluster-info/)

## 4. 典型日志样本与解读

模拟脱敏样本。节点和地址用同一套占位符，状态来自不同视角。

```text
19:15:08+08:00 app=<API_A> req=<R1> slot=8120 error="MOVED 8120 <NODE_B_ADDR>"
19:15:09+08:00 view=<NODE_C> slot=8120 owner=<NODE_B> config_epoch=43 old_owner=<NODE_A> flags=fail
19:15:10+08:00 app=<API_A> slot=8120 target=<NODE_B_ADDR> error=connect_timeout route_refresh=true
19:15:12+08:00 view=<NODE_B> cluster_state=ok cluster_slots_assigned=16384
```

新槽主已被其他节点识别，客户端刷新后仍不能连目标，优先看新地址公布和客户端网络。保留迁移或切换时间、槽号、节点角色、重定向次数和超时阶段，移除端点、键、租户和认证凭据。

## 5. 常见误判反例与止血红线

- 短时 `ASK` 是槽迁移流程的一部分。`CROSSSLOT` 常由键命名与业务数据模型引起，反复刷新路由无助于修复。
- Redis Cluster 复制是异步的，主从切换不能单凭槽覆盖判断写入完整度。确认旧主是否隔离，按偏移及业务对账评估。
- 优先冻结额外的迁移或扩缩容，保留现场并限制无界重试。不要在线执行 `CLUSTER RESET`、强制接管或手工改槽归属止血。对不确定是否提交的写请求先按幂等标识查结果，避免切换后重复变更。 [故障转移与持久性](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)

## 6. 根治方案与恢复验收标准

补齐端点公布和客户端拓扑刷新，核对 TLS、跨区链路及仲裁覆盖。跨槽业务按是否需要原子性调整键设计，使用 hash tag 时评估热点。变更前留存原路由、槽映射、主从偏移和恢复点。若修复后旧端仍无法安全恢复，停止新的槽移动，由预案验证节点隔离、数据和配置纪元后再有序回退；已接收的新写入须先对账。

在相同客户端网络和负载下覆盖故障相关槽，确认多节点的槽归属一致，覆盖与复制恢复，`CLUSTERDOWN` 无新增且重定向回到基线。回看切换前后的业务错误、P95 与重复写；通过同幂等路径验证后再恢复全量。
