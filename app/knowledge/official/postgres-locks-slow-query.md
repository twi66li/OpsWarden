# PostgreSQL：慢查询、锁等待与长事务阻塞排查

核对日期 2026-12-09，适用 PostgreSQL 15 / 16。`pg_stat_statements` 仅在目标实例已启用时查询。

## 1. 现象指纹与精确错误码

接口 P95 上升、写入排队或 DDL 卡住时，先对照延迟与活动会话的等待类型。`55P03` 是 `lock_not_available`，如 `canceling statement due to lock timeout`，也可能来自 `NOWAIT`。`40P01` 是 `deadlock_detected`。`57014` 是 `query_canceled`，要用原文区分 statement timeout、客户端取消等原因。没有服务端错误码的慢请求也可能卡在应用池、网络或 CPU。 [PostgreSQL 错误码](https://www.postgresql.org/docs/16/errcodes-appendix.html)

## 2. 排查决策树与分步只读取证

1. 按数据库和应用对齐原失败请求、版本、语句指纹及采样时段。先筛出等待者，限制查询频率与行数，在授权会话自动提交采样。阻塞关系使用 `pg_blocking_pids`，同一块锁上可能存在持有者和排在前面的等待者。会话为 `idle in transaction` 时，用 `xact_start` 判定事务年龄，`query_start` 可能指前一条语句。
2. 有 `wait_event_type=Lock` 时追到最上游，确认阻塞者应用、事务状态和 `pg_locks` 的 `locktype`、`mode`、`granted`、`waitstart`。对方可能是正在等待更高等级锁的 DDL。阻塞 PID 为 0 时考虑预备事务，另核对 `pg_prepared_xacts`；出现时由事务责任人确认状态。
3. 查不到成链的锁等待且相同 SQL 持续偏慢时，结合已有 APM 和 I/O 指标检查计划。已启用扩展时按同窗口的 `calls`、`total_exec_time` 和读块计数增量定位指纹，记录统计重置时刻。对已核对的脱敏 SQL 先用普通 `EXPLAIN`，看过滤条件、估算行数与索引选择；需实际运行计划时留给受控环境。

```sql
SELECT pid, application_name, state, wait_event_type, wait_event,
       clock_timestamp() - query_start AS query_age,
       clock_timestamp() - xact_start AS xact_age,
       CASE WHEN wait_event_type = 'Lock' THEN pg_blocking_pids(pid) END AS blockers
FROM pg_stat_activity
WHERE backend_type = 'client backend' AND state <> 'idle'
ORDER BY query_age DESC NULLS LAST LIMIT 20;
```

按授权范围读取，导出只保留 SQL 指纹。 [锁视图](https://www.postgresql.org/docs/16/view-pg-locks.html) · [执行计划](https://www.postgresql.org/docs/16/using-explain.html) · [语句统计](https://www.postgresql.org/docs/16/pgstatstatements.html)

## 3. 核心指标与参数阈值对照表

数据窗口以同路由、同计划输入和相近负载对齐。以下警戒线为示例。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| Lock 等待者、锁等待最久时长 | 瞬时等待后清空 | 5 个以上且超过 5 s，追到最上游 |
| 最老事务、`idle in transaction` 数 | 多数事务在请求内结束 | 超过 60 s 且有阻塞边，确认调用方事务 |
| 同指纹执行耗时和读块 | 峰值随负载起落 | 执行耗时与磁盘读块均超三倍基线，查计划和统计 |
| `lock_timeout`、`statement_timeout` | 按作业设预算 | 锁超时短于总语句预算，骤增时查排队原因 |
| 死元组趋势和 `last_autovacuum` | 清理可追上更新 | 死元组多窗口上升时审查长事务及上轮清理 |

## 4. 典型日志样本与解读

模拟脱敏样本。PID 为示例，本段以同实例时区记录。

```text
14:04:20+08:00 app=<API_A> pid=1310 queryid=<Q1> wait_event_type=Lock wait_event=relation
14:04:21+08:00 diag=<DB1> blocked_pid=1310 blocker_pid=1402 lock_mode=AccessShareLock granted=false
14:04:21+08:00 diag=<DB1> pid=1402 app=<MIGRATOR> blockers=1207
14:04:22+08:00 pg=<DB1> pid=1310 SQLSTATE=55P03 msg="canceling statement due to lock timeout"
```

前两条定位到关系锁，第三条提示迁移会话后面还有上游，应核对 1207 持有的锁和事务归属。保存阻塞链、等待起点、PID、指纹和角色代号，遮蔽 SQL 文本中的条件、会话账号和对象真实名称。

## 5. 常见误判反例与止血红线

- `Seq Scan` 在小表或返回大部分行时可能合理。先看行数、选择性、读块和实际耗时，再决定是否需要索引。
- 会话空闲或 CPU 使用率低也可能存在持锁者。只筛运行中的 SQL 会漏掉未提交事务。普通 `EXPLAIN` 是估算；`EXPLAIN ANALYZE` 会执行语句，生产排查中不要对写语句使用。
- 迁移引发队列时先暂停后续迁移。取消语句或终止会话前，确认影响范围、回滚代价及业务可重入性。禁止按年龄批量终止连接或用放大超时掩盖持锁。

## 6. 根治方案与恢复验收标准

为阻塞链修正事务边界，控制写批大小或统一加锁顺序。查明扫描成本后再补统计、调整查询或评估 `CREATE INDEX CONCURRENTLY`；并发建索引仍会等待事务并消耗 I/O，失败可能留无效索引。变更前记录原执行计划、索引与参数、回滚脚本和时限。灰度指标恶化则切回旧路径，按批准的步骤处理已建立或无效的索引。 [并发建索引](https://www.postgresql.org/docs/16/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY)

在相同并发、数据规模与参数分布复测，核对接口 P95、执行计划、锁等待和 oldest xact。相同指纹读块或耗时改善，阻塞链消退，`40P01` / `55P03` 无持续新增且同表写入无异常，再恢复作业流量。
