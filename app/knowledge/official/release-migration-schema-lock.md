# 发布迁移：PostgreSQL Schema 锁与 DDL 阻塞

核对日期 2026-12-09，适用 PostgreSQL 15 / 16 的上线迁移。涉及其他引擎时重新核对其 DDL 锁和事务语义。

## 1. 现象指纹与精确错误码

发布后 DDL 卡住、同表读写排队，或迁移任务报 `55P03` 与 `canceling statement due to lock timeout`，先确认实际等待对象。DDL 等待 `AccessExclusiveLock` 时，队列中后到的表读写也可能排在它后面。`57014` 需用文本区分语句超时和取消。`42703`（`undefined_column`）及 `42P01`（`undefined_table`）提示版本与结构不匹配，核对实际 Schema 和 `search_path`。 [锁冲突矩阵](https://www.postgresql.org/docs/16/explicit-locking.html) · [错误码](https://www.postgresql.org/docs/16/errcodes-appendix.html)

## 2. 排查决策树与分步只读取证

1. 记录发布版本、迁移编号、DDL 指纹、事务边界和时间。核对应用与迁移器的目标库，沿迁移历史检查版本兼容。
2. 低频采样 `pg_locks` 和 `pg_stat_activity`。`granted=false` 时用 `pg_blocking_pids` 追到持锁事务，查看年龄和状态。已授锁又有排队时查重写、扫描、提交阶段。建索引查 `pg_stat_progress_create_index`。
3. 迁移器退出而结构异常时，查迁移记录、`information_schema.columns` 和索引有效性。区分已提交、事务回滚及并发建索引中断。根据实际结构回退，客户端超时本身无法确定提交状态。

```sql
SELECT l.pid, l.mode, l.granted, l.waitstart, a.application_name, a.state,
       clock_timestamp() - a.xact_start AS xact_age,
       CASE WHEN NOT l.granted THEN pg_blocking_pids(l.pid) END AS blockers
FROM pg_locks AS l JOIN pg_stat_activity AS a ON a.pid = l.pid
WHERE l.relation = to_regclass('<SCHEMA>.<TABLE>')
ORDER BY l.waitstart NULLS LAST LIMIT 20;
SELECT indexrelid::regclass AS index_name, indisready, indisvalid
FROM pg_index WHERE indrelid = to_regclass('<SCHEMA>.<TABLE>');
```

在授权会话替换对象占位符，比较两个快照并脱敏。 [PG 锁视图](https://www.postgresql.org/docs/16/view-pg-locks.html)

## 3. 核心指标与参数阈值对照表

表中时间为示例。围绕写入 SLO、上线窗口和可接受的回滚时长设定。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| 迁移锁等待和等待者数 | 锁可在短时间获得 | 等待超过 2 s 或同表 5 个业务会话排队，中止该批验证 |
| 最老事务、待锁模式 | 发布前无长事务阻塞关键表 | 事务超过 60 s 且处于上游，先确认责任方 |
| `lock_timeout`、`statement_timeout` | 按迁移会话限制锁等待与运行预算 | 短锁等待预算先触发，重复触发就暂停自动重试 |
| 回填进度、写入 P95、复制延迟 | 回填在预算内，写服务达标 | 写入 P95 超两倍基线或复制延迟超 30 s，暂停下一批 |
| 索引与 Schema 版本 | 与发布计划一致、应启用索引有效 | `indisvalid=false` 或结构不兼容，核对回退状态 |

锁超时应短于语句预算，并只针对迁移会话配置。迁移、回填和应用超时指标按阶段对齐。 [客户端超时参数](https://www.postgresql.org/docs/16/runtime-config-client.html)

## 4. 典型日志样本与解读

模拟脱敏样本。表、发布、迁移任务和请求均为占位标识。

```text
20:01:00+08:00 release=<REL2> migration=<M1> table=<T1> ddl=alter_table pid=2201
20:01:01+08:00 pg=<DB1> pid=2201 mode=AccessExclusiveLock granted=false blockers=1808
20:01:01+08:00 pg=<DB1> pid=2271 mode=AccessShareLock granted=false blockers=2201
20:01:02+08:00 migrator=<M1> SQLSTATE=55P03 msg="canceling statement due to lock timeout"
```

迁移仍在等锁时，后到读请求也被排队。确认 1808 对应的事务，并核对迁移结束后业务等待是否消退。保留锁模式、阻塞 PID、时间、版本和事务状态，移除真实表名、数据和连接信息。

## 5. 常见误判反例与止血红线

- 新增带非 volatile 默认值的列通常无需重写，但仍需取得相应的锁。长时间占用可能来自同一事务中的其他语句，迁移应记录事务范围。
- `CREATE INDEX CONCURRENTLY` 仍有等待阶段且不能在事务块内执行。失败可能留下无效索引，重跑同名操作前查有效性。 [ALTER TABLE 行为](https://www.postgresql.org/docs/16/sql-altertable.html) · [并发建索引](https://www.postgresql.org/docs/16/sql-createindex.html)
- 暂停流水线后续步骤与迁移重试。只对明确的误操作由负责人取消或回退；禁止批量终止业务写入。已提交的破坏性 DDL 需用验证过的恢复点或前进修复，避免直接重跑旧版脚本。

## 6. 根治方案与恢复验收标准

将兼容式上线拆为扩展结构、分批回填、验证并切换应用，最后清理旧结构。先确保新旧应用可读写兼容的数据。大表约束视类型评估 `NOT VALID` 与独立验证，规划锁、I/O、复制和备份容量。变更前保存迁移编号、索引定义、原参数和恢复点。回退时按提交状态选择撤销未提交事务、停留在兼容结构切回旧应用，或按验证过的恢复方案处理已提交变更。

按相同流量对比变更前后的锁等待、接口错误、P95、复制和迁移进度。核对列和索引状态、新旧读写兼容性、回填对账与应用端原失败路径。持续稳定一个业务窗口且回退方案仍可执行后，再推进下一阶段。
