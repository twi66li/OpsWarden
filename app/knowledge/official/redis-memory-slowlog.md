# Redis：内存耗尽（OOM）、慢查询与阻塞排查

核对日期 2026-12-09，适用 Redis 7.x。托管实例的命令可见性取决于 ACL 与平台权限。

## 1. 现象指纹与精确错误码

`OOM command not allowed when used memory > 'maxmemory'` 是 Redis 内存策略触发的写入拒绝，常见于 `noeviction` 或找不到可淘汰键。客户端 `Timeout`、`connection refused`，以及服务端 `ERR max number of clients reached` 要分别核对命令排队、网络监听和客户端上限。容器 `OOMKilled` 由系统内存限制触发，先看容器事件、RSS 和持久化，应用日志可能只有连接中断。 [Redis 淘汰策略](https://redis.io/docs/latest/develop/reference/eviction/) · [内存优化](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/)

## 2. 排查决策树与分步只读取证

1. 确认报错节点、分片及角色，采样同一节点的 `INFO memory`、`INFO stats`、`INFO clients`。记录 `used_memory_human`、`used_memory_rss`、`maxmemory`、`mem_not_counted_for_evict`、`evicted_keys` 与拒绝增量。淘汰涉及的内存口径和节点实际 RSS 分别判断；当 `maxmemory=0` 时，用系统或容器容量评估。
2. 慢命令看 `SLOWLOG GET 20` 的命令名、微秒耗时和时间。若同时间出现大键读取、删除或无界扫描，先从应用追踪确认调用。慢日志为空时对照采集阈值、网络往返、客户端排队，以及 `INFO persistence` 的后台任务和 fork 记录。
3. 连接失败时对照 `connected_clients`、`blocked_clients`、`maxclients` 及 `rejected_connections`。判断是否为客户端重连集中、连接未回收或阻塞式命令的预期行为，再联系来源应用。

从既有授权管理网络按部署要求使用 TLS 与本地凭据。命令按单节点执行，输出在内部筛选。

```bash
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO memory
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO clients
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO stats
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" CONFIG GET maxmemory-policy
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" SLOWLOG GET 20
```

若 `CONFIG GET` 受 ACL 限制，查看授权的 `INFO memory` 或控制面配置。慢日志包含参数、客户端地址等敏感信息，分享前在本地重写。 [INFO 字段](https://redis.io/docs/latest/commands/info/) · [SLOWLOG GET 字段](https://redis.io/docs/latest/commands/slowlog-get/)

## 3. 核心指标与参数阈值对照表

按同节点和同流量校准示例阈值，另看 RSS 与容器上限。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| 淘汰口径内存与 `maxmemory` | 峰值仍有缓冲 | 连续 5 分钟超过 90%，核对策略和键增长来源 |
| RSS、`mem_fragmentation_ratio` | 同工作集时稳定 | RSS 超过容器上限的 85% 或碎片率上升伴随显著绝对差值，查分配与系统事件 |
| `evicted_keys` 增量与业务命中率 | 存在淘汰时命中仍满足目标 | 淘汰三倍基线并伴随命中率下降，确认可淘汰数据范围 |
| 慢命令执行时间与客户端 P95 | 与命令类型及网络相符 | 同类命令持续超 10 ms 或 P95 超三倍基线，定位命令或队列 |
| 客户端数与拒绝增量 | 稳定、拒绝增量为 0 | 接近 `maxclients` 且拒绝新增，按应用检查连接周期 |

计数器用同窗增量，重启后重建基线。缓存命中按 `keyspace_hits` 和 `keyspace_misses` 增量计算。

## 4. 典型日志样本与解读

模拟脱敏样本。所有节点、键、请求和客户端都使用占位标签。

```text
16:00:11+08:00 shard=<S1> req=<R1> error="OOM command not allowed when used memory > 'maxmemory'"
16:00:13+08:00 shard=<S1> used_memory_mib=2052 maxmemory_mib=2048 policy=noeviction mem_not_counted_mib=1
16:00:14+08:00 shard=<S1> slow_id=812 duration_us=24000 command=HGETALL key=<KEY_A> client=<API_B>
```

拒绝原文、策略和水位指向内存。`HGETALL` 提供大对象线索。保留命令、耗时、时间和数据类型，去除键、参数、地址及凭据。

## 5. 常见误判反例与止血红线

- Redis 慢日志统计命令执行，不包含客户端网络收发。客户端排队或 fork 停顿可能抬高端到端 P95 而慢日志不显著。
- 有淘汰策略时 `evicted_keys` 增长可以是正常现象；需结合业务命中率、拒绝和回源负载。小实例的 RSS 比例只在结合字节量时有解释力。
- 先暂停异常写入、压低非关键流量并保护回源数据库。禁止 `FLUSHDB`、`KEYS *` 或随意切换淘汰策略。确认键可丢弃且有边界时，审批后分批过期或用 `UNLINK` 异步回收大键；删除本身需要可靠回填或恢复路径。 [UNLINK](https://redis.io/docs/latest/commands/unlink/)

## 6. 根治方案与恢复验收标准

为大对象限量分片、约束命令范围和 TTL，按用途隔离缓存、队列与会话。变更前记录数据用途、原 `maxmemory` 和淘汰策略、峰值 RSS 与回源余量。策略灰度若导致命中或可用性下降，切回原配置并减小当批写入；已淘汰键须按应用源数据回填，回退配置无法直接恢复。

在同节点、同请求构成下复测原失败接口，比较 OOM 与拒绝增量、P95、回源量、慢日志和 RSS。经历一次同等峰值后保持健康内存余量，命中率与连接数回到约定范围，最后撤回流量限制。
