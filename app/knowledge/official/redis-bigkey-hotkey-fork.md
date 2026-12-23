# Redis：大 Key、热 Key 与 fork 延迟排查

核对日期 2026-12-09，适用 Redis 7.x。集群以受影响主节点为采样单位。

## 1. 现象指纹与精确错误码

少数操作指纹延迟与响应体同步升高，查大 Key；少数键在同一分片占用高比例请求，查热 Key。大量命令的 P99 在 RDB 或 AOF 后台任务开始时一起跳升，检查 `latest_fork_usec` 和持久化时序。后台保存失败可伴随 `MISCONF Redis is configured to save RDB snapshots` 写入拒绝；需核对持久化状态和系统错误。Key 体积、访问集中度和 fork 延迟可以同时存在。 [Redis 延迟排查](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/) · [INFO 持久化与统计](https://redis.io/docs/latest/commands/info/)

## 2. 排查决策树与分步只读取证

1. 记录受影响分片、命令指纹、节点和延迟起点。大 Key 先用已知业务键，在授权会话查 `TYPE`、`MEMORY USAGE` 和对应基数命令，如 `HLEN` / `SCARD` / `LLEN`，控制采样数量。若需发现未知键，只在单分片上按前缀低速分页扫描，记录游标与时间；避免全量并发扫描。
2. 热 Key 先从既有 APM 或代理计数看已哈希键的 QPS 分布。采用 LFU 淘汰策略时可用 `OBJECT FREQ` 对候选键补充频次证据，返回值会衰减且不是精确 QPS。非 LFU 用现有采样，不在故障期改策略。
3. 当多命令在相同时间抖动，查 `INFO stats` 的最近 fork 微秒和 `INFO persistence` 子进程状态、`rdb_last_cow_size`、`aof_last_cow_size`。检查容器内存上限、RSS 与 CPU 争用。fork 停顿与后续写入引起的写时复制内存分开分析。

```bash
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO stats
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO persistence
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO memory
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" TYPE "$REDIS_SAMPLE_KEY"
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" MEMORY USAGE "$REDIS_SAMPLE_KEY" SAMPLES 5
```

从授权网络按部署要求使用 TLS 和现有凭据。`MEMORY USAGE` 对复合结构使用受限采样；`SAMPLES 0` 扫整对象。`SCAN COUNT` 是提示，结果可重复，游标回到 0 才结束一轮。 [内存采样](https://redis.io/docs/latest/commands/memory-usage/) · [SCAN 约定](https://redis.io/docs/latest/commands/scan/) · [LFU 频次](https://redis.io/docs/latest/commands/object-freq/)

## 3. 核心指标与参数阈值对照表

下表为示例。按单节点历史、数据结构及同业务请求规模调节。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| 单键字节、元素数与响应大小 | 低于接口读取预算 | 键超过 1 MiB 或单次响应超 256 KiB，查全量操作与拆分 |
| 最高键 QPS 占分片比例 | 分布与流量模式一致 | 超过 20% 持续 5 分钟，核对请求聚合和键分配 |
| `latest_fork_usec` 和客户端 P99 | 后台作业不突破接口预算 | fork 超过 50 ms 且与 P99 尖峰同秒，查宿主负载 |
| COW 峰值、容器可用内存 | 可覆盖持久化窗口 | 持久化内存峰值接近容器上限时，减少同期非关键写入 |

COW 估算以现有监控的总内存和子进程时间线复核，避免简单重复累加同一批物理内存。

## 4. 典型日志样本与解读

模拟脱敏样本。键名、节点和请求类别用占位符表示。

```text
17:20:00+08:00 shard=<S2> event=rdb_started latest_fork_usec=124000
17:20:00+08:00 app=<API_A> redis_p99_ms=143 baseline_p99_ms=9
17:20:04+08:00 shard=<S2> key=<K1> type=hash memory_bytes=7864320 calls_per_sec=18
17:20:07+08:00 shard=<S2> key=<K2> sampled_call_share=0.35 memory_bytes=416
17:20:20+08:00 shard=<S2> current_cow_peak=230686720
```

`K1` 体积大，`K2` 调用集中，应用同时出现和 fork 对齐的尖峰。应看命令级 P99 和同秒基础设施事件，区分影响范围。留存事件时间、操作名、字节、计数和哈希标识，移除键的租户前缀、值及原始命令参数。

## 5. 常见误判反例与止血红线

- 大 Key 不一定热，热 Key 也可能很小。大且冷优先按体积限制和批操作处理；小且热优先查流量集中。
- SLOWLOG 很短时，客户端仍可能在 fork、网络和客户端池上等待。最近 fork 时间应同后台事件对齐，历史峰值不能解释新的尖峰。
- 优先对明显热点限速或启用短时回源合并，控制低优先级写入。不要在线执行 `KEYS *`、全局 `MONITOR`、无界读取或强制 `BGSAVE`。经审批清理可回填大键时采用有界批次和 `UNLINK`，观察后台释放积压。 [异步删除](https://redis.io/docs/latest/commands/unlink/)

## 6. 根治方案与恢复验收标准

大对象分片并限制列表或哈希上的读取范围。热点读使用有界本地缓存或请求合并，先明确一致性和缓存失效策略。持久化窗口与写峰错开，留足 COW 和磁盘余量，备份周期变更以业务 RPO 为准。变更前保存键格式、读写版本、原持久化配置和监控快照。若灰度出现回源风暴、错误或新旧键数据分叉，切回旧格式兼容读取并恢复配置，避免删除仍在读的旧键。

同流量下覆盖一次计划持久化和热点高峰。对比最热分片的 P99、请求集中度、响应体、节点 RSS、COW 峰值与持久化状态，确认原接口恢复、缓存命中稳定且备份符合 RPO 后逐步撤销临时限速。
