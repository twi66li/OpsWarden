# 级联故障：缓存击穿导致 PostgreSQL CPU 与请求延迟升高

核对日期 2026-12-09。适用 Redis OSS 6+、PostgreSQL 16 与采用 Cache-Aside 的读服务。

## 1. 现象指纹与精确错误码

入口请求量近似不变，热点键到期或版本切换后，同一键的多个请求同时 MISS，各自回源。随后数据库查询速率、CPU 和业务首部延迟依次爬升，可能伴随 504 `upstream timed out`。单个热点集中回源与一批键同时到期的影响范围不同，需用匿名键指纹和时间对齐。Redis 正常返回 MISS 时不会报连接异常。连不上 Redis 后集体走 DB 是另一条路径。 [Microsoft Cache-Aside 模式](https://learn.microsoft.com/en-us/azure/architecture/patterns/cache-aside)

## 2. 排查决策树与分步只读取证

1. 用应用已有的 cache result、匿名键、fill 并发和 route RPS 对齐窗口。看同一热点过期前后是否出现重复回源。若多数键都 MISS，查 TTL 批量对齐、新键前缀、清理或冷实例上线。若 Redis 查询延迟或错误先升，先查 Redis。若 DB 锁等待先升且 MISS 稳定，则回到 DB 分支。
2. 在已授权的 Redis 主节点短间隔取两份 INFO，比较命中、过期、驱逐增量和 `run_id`，避免重启或切主使计数不可比。多个分片各自取样。使用已批准的合成键验证 TTL 类别，生产热点用已采集的匿名指标确认，勿读取值。 [Redis INFO 计数](https://redis.io/docs/latest/commands/info/)

```bash
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO server | rg '^run_id:'
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO stats | rg '^(keyspace_hits|keyspace_misses|expired_keys|evicted_keys):'
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" PTTL "$SYNTHETIC_KEY"
```

仅用既有安全连接参数。若数据库已部署查询统计，以只读会话在等长窗口分别快照，再按 `queryid` 求差。基准与故障采用同一排序及采样范围。 [PostgreSQL 查询统计](https://www.postgresql.org/docs/16/pgstatstatements.html)

```sql
SELECT queryid, calls, total_exec_time
FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database
  WHERE datname = current_database())
ORDER BY total_exec_time DESC LIMIT 30;
```

累计执行时间也包含等待，结合数据库 CPU、锁观测及应用回源量。扩展未部署时使用已存在的慢日志和 APM，事件中保持只读。`PTTL=-2` 表示键不存在，`-1` 表示没有到期时间。 [Redis PTTL](https://redis.io/docs/latest/commands/pttl/)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与触发条件 | 判读 |
| --- | --- | --- |
| 路由 RPS 与命中率 | 约 2000r/s 持平，命中 98% 降至 60% | 按窗口做命中 /（命中 + 未命中），全实例指标可被其他路由稀释 |
| 热点填充并发 | 健康单键约 1，故障短窗升至 60 | 确认同一逻辑键和缓存命名空间 |
| PostgreSQL 回源与 CPU | 回源约 40 增至 800/s，CPU 35%→92% | 同键查询调用增量应与 MISS 时间重合 |
| TTL 策略 | 样例 300s 集中过期，修复在允许的陈旧预算内抖动 | 热点同键仍需合并回源 |

阈值以相同流量的历史窗口与业务新鲜度约束为准。 [AWS 缓存并发与冷启动](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/)

## 4. 典型日志样本与解读

```text
2026-12-09T10:30:00Z app route=/catalog hit_rate=0.60 rps=2001 evicted_delta=0
2026-12-09T10:30:01Z cache key_hash=demo-c31 result=MISS fill_inflight=60 ttl_prev_ms=0
2026-12-09T10:30:03Z db queryid=8172 refill_qps=802 cpu_pct=92
2026-12-09T10:30:05Z gateway rid=cache-81 status=504 stage=read_header
```

脱敏样本展示 MISS 和填充并发先升，回源查询和 CPU 随后增长。无驱逐增量使 maxmemory 驱逐的解释减弱，但仍要查按键过期或切换版本时间。数据库 CPU 单独上升不足以定因。

## 5. 常见误判反例与止血红线

- 不在故障期全量失效或突然换命名空间。禁止用 `KEYS *` 或全量扫描证明热点。以获准的聚合指标和已知合成键取证。
- 优先限制回源并发，允许陈旧的公开读内容可按业务授权返回有限时间的旧值。权限、余额或会话类数据应遵循各自一致性策略。发布带来的冷缓存先停扩大灰度，恢复旧版读路径前验证缓存格式兼容。

## 6. 根治方案与恢复验收标准

合并同键回源，给等待者设上限和填充失败退避，批量过期引入 TTL 抖动。多实例时验证跨实例合并或全局回源限额。在隔离环境模拟合成热点单键及批量到期，记录填充次数、回源和 p95。生产灰度覆盖至少一个真实 TTL 周期，按样例命中恢复至约 98%、回源与 CPU 回到同负载预算、无新增 504。若数据陈旧超标或填充延迟升高，回滚该路由的填充策略并保留兼容键。
