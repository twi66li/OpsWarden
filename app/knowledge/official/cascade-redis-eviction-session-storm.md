# 级联故障：Redis 驱逐会话键引发集中重新登录与后端过载

核对日期 2026-12-09。适用 Redis OSS 6+ 作为会话存储，应用使用键缺失重新认证的模式。

## 1. 现象指纹与精确错误码

原本有效会话提前消失，应用出现集中 401、302 登录跳转或刷新失败，随后登录、会话写入及身份库负载上升。若同一主节点 `evicted_keys` 增量与内存触顶、会话缺失先后对齐，调查会话与缓存是否共享可驱逐内存。`expired_keys` 增加可能由正常 TTL 到期造成。`OOM command not allowed when used memory > 'maxmemory'` 表示命令被拒，还要查 `noeviction` 或无符合策略的键。 [Redis 内存驱逐策略](https://redis.io/docs/latest/develop/reference/eviction/)

## 2. 排查决策树与分步只读取证

1. 从应用分开统计会话不存在、自然过期、签名无效与存储访问失败。关联重登速率、令牌签发变更、切主、TTL 变化和数据库负载。Redis 指标按实例取两份，同一 `run_id` 才可求增量。Redis Cluster 逐主分片比较，不能从全局驱逐计数确定是哪类键被删。
2. 只查获准的合成会话键 TTL，配合每类业务已有匿名指标。若仅 `expired_keys` 先涨，核对 TTL 与活动续期。若 `evicted_keys` 增量明显且已知未到期合成键消失，结合分片内存和键隔离确认驱逐。若更多是命令错误或连接异常，沿客户端连接或复制分支调查。 [Redis INFO](https://redis.io/docs/latest/commands/info/)

```bash
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO server | rg '^run_id:'
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO memory | rg '^(used_memory|used_memory_rss|maxmemory|maxmemory_policy|mem_not_counted_for_evict):'
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" INFO stats | rg '^(evicted_keys|expired_keys|keyspace_misses|rejected_connections):'
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" PTTL "$SYNTHETIC_SESSION_KEY"
```

按部署使用已有的 TLS 和认证方式，勿把凭据放命令行。`PTTL=-2` 只说明键此刻不存在。用同一主节点和同一合成键对比剩余有效期。`mem_not_counted_for_evict` 用于理解部分缓冲不计入驱逐判定，物理内存还需看 RSS 和 cgroup。 [Redis PTTL](https://redis.io/docs/latest/commands/pttl/)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与触发条件 | 判读 |
| --- | --- | --- |
| `maxmemory` 与策略 | 4GiB、`allkeys-lru`，实例共享缓存和会话 | 会话可能被驱逐。`volatile-*` 也可能选中有 TTL 的会话 |
| `evicted_keys` 与 `expired_keys` | 驱逐健康约 0，故障 1 分钟增 5400，过期在常态 | 仅能定位实例情况，补上会话类别证据 |
| 重新登录与认证 CPU | 登录基线 25/s，故障 220/s，身份库 CPU 90% | 结合签发和会话读写失败区分源头与次生负载 |
| 进程和 cgroup 余量 | 示例 RSS 5.1GiB，容器上限 6GiB | 预留峰值、碎片、持久化与复制缓冲后才评估扩容 |

阈值来自同流量基线，按实际业务会话存量和资源预算预警。 [Redis maxmemory 与缓冲](https://redis.io/docs/latest/develop/reference/eviction/#setting-maxmemory-for-a-replicated-or-persisted-instance)

## 4. 典型日志样本与解读

```text
2026-12-09T11:40:00Z redis shard=demo-a used_memory=4.08GiB maxmemory=4GiB policy=allkeys-lru evicted_delta_1m=5400
2026-12-09T11:40:03Z app rid=sess-41 session_fingerprint=demo-04 store=ok result=missing status=401
2026-12-09T11:40:08Z auth login_rps=220 id_db_cpu=90%
```

脱敏样本支持先驱逐再重新登录的假设。先排除切主或新会话命名空间，再结合剩余 TTL 为正的合成会话提前消失和驱逐窗口补足证据。任何样本都不保留真实会话键、Cookie 或令牌。

## 5. 常见误判反例与止血红线

- 禁止清空数据库、用 `KEYS *` 找会话或取消会话过期。不要对共享实例直接切 `noeviction` 当作万能修复，后续会话写入可能被拒。停止新增可丢缓存写入和重试放大前，检查数据库回源预算。
- 经批准隔离高写入缓存或限流登录重试，给确实丢失的会话按正常安全流程重新认证。配置回滚记录原策略和容量，不承诺已驱逐会话能够恢复。

## 6. 根治方案与恢复验收标准

把会话和可驱逐缓存迁到资源隔离的实例或受支持的独立服务等级，按峰值会话数、TTL 与容器余量规划。灰度切流先验证签发和读取、登出失效、到期及旧版本兼容，若写拒绝、认证错误或 RSS 超预算则撤回流量和配置到已验证版本。示例连续 30 分钟无新增会话异常，合成会话未在 TTL 前消失，驱逐增量在会话实例接近 0，登录速率、错误和数据库 CPU 回到基线后逐步放开已加的限额。
