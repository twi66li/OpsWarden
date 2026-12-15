# 山岚商城结算连接池排查手册

**合成演示** · 山岚户外商城 · `checkout-api` · `/orders/checkout` · PostgreSQL 16

## 异常证据

同一晚高峰，商品页 P95 为 118ms，结算 P95 为 2410ms。值班时先从网关按路由拆分样本，再从 `checkout-api` 取同一时间窗内的连接池等待和 SQL 耗时。推荐以请求 ID 或 trace ID 关联应用、数据库和库存报价记录。

```text
20:13 商品页 P95 118ms；结算 P95 2410ms（640 次请求）
20:14 checkout-api pool.checked_out=20/20 pool.wait_p95_ms=1860 sql_p95_ms=34
```

| 观察 | 样本值 | 下一步 |
| --- | --- | --- |
| 结算 P95 | 2410ms，站点告警阈值 800ms | 查应用取连接等待和同窗口 SQL |
| 取连接 P95 | 1860ms，20 个连接均被占用 | 找持有连接的请求和事务边界 |
| SQL P95 | 34ms | 继续查长事务、锁等待和事务内的外部调用 |
| 商品页 P95 | 118ms | 保留该入口作为同一时间窗的对照 |

取连接的 P95 和 SQL 的 P95 来自不同分布。用同一请求的分段耗时确认在哪里等待，别把两个 P95 相加当成请求耗时。测试恢复时也按同一入口、实例组和采样方法比较。

## 只读取证

**先看结算实例。** 在部署机选择当时承接结算流量的 Compose 项目。筛出固定时间窗内的取连接等待、SQL 耗时和库存报价耗时。先核对日志字段是否来自同一实例，再按请求 ID 对齐。若取连接前就慢，继续查上游请求排队。若已取到连接且应用仍在等库存报价，转查事务何时开始、何时释放。

```bash
docker compose logs --since '2026-11-28T20:10:00+08:00' \
  --until '2026-11-28T20:21:00+08:00' --tail 200 checkout-api |
  rg 'pool\.checked_out|pool\.wait_p95_ms|sql_p95_ms|inventory'
```

**再看 PostgreSQL。** 用数据库监控账号在目标库短采样，先确认应用连接的 `application_name`。按库与应用名过滤，避免把巡检或报表连接也算到结算池。查询不返回 SQL 正文。用 `xact_age` 判断事务持续多久，用 `state_age` 区分它已在空闲或等待状态停了多久。

```sql
SELECT application_name, state, count(*) AS connections
FROM pg_stat_activity
WHERE datname = current_database() AND backend_type = 'client backend'
GROUP BY application_name, state
ORDER BY connections DESC;

SELECT pid, state, wait_event_type, wait_event,
       clock_timestamp() - xact_start AS xact_age,
       clock_timestamp() - state_change AS state_age,
       pg_blocking_pids(pid) AS blocked_by
FROM pg_stat_activity
WHERE datname = current_database() AND application_name = 'checkout-api'
  AND xact_start IS NOT NULL
ORDER BY xact_start
LIMIT 20;
```

- 同一批连接长期 `idle in transaction`，且对应请求在等库存报价时，回看报价调用是否放在事务里。单看 PostgreSQL 状态只能确认连接持有情况，外部调用需要应用日志或 trace 佐证。
- `blocked_by` 非空或多条会话等 `Lock` 时，先沿阻塞 PID 查锁持有事务和近期 DDL。先确认慢的是取连接还是拿锁，再确定修复范围。
- 事务已经结束但池的占用量降不下来时，查超时、取消和异常路径是否归还 Session。加大池容量会抬高数据库连接上限压力，重启也可能打断正在提交的订单。

## 审批与复测

11 月 28 日 20:22 林悦提请调整结算事务，20:26 周宁批准，变更范围为一组结算实例，20:30 灰度。先完成外部库存报价，再进入写订单事务。库存版本校验及订单幂等仍在写入前核对，回退走本次结算服务发布的原版本。

```text
20:39–20:49 checkout n=652 p95_ms=286 pool_wait_p95_ms=21 duplicate_orders=0
```

验收在相近流量下复测 `/orders/checkout`。结算 P95 低于 400ms，取连接等待回落，重复订单为零。若等待降低但库存状态或重复订单异常，停止放量并回退灰度，保留受影响请求 ID 复核。这里只记录本次十分钟窗口的观察结果。

字段参考 [PostgreSQL 16 活动会话](https://www.postgresql.org/docs/16/monitoring-stats.html#MONITORING-PG-STAT-ACTIVITY-VIEW)。
