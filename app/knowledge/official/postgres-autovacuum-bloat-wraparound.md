# PostgreSQL：Autovacuum 积压、表膨胀与事务 ID 回卷

核对日期 2026-12-09，适用 PostgreSQL 15 / 16。

## 1. 现象指纹与精确错误码

更新密集表死元组上升、扫描读块或磁盘占用超同流量基线时，区分清扫追不上和旧事务阻止可见性推进。日志里的 `(to prevent wraparound)` 指向防回卷 autovacuum。看到 `must be vacuumed within … transactions` 立即升级；`54000` 配合 `database is not accepting commands to avoid wraparound data loss` 表示 PostgreSQL 16 已拒绝分配新事务 ID。仅有 `54000` 还要核对原文。 [日常清扫与回卷机制](https://www.postgresql.org/docs/16/routine-vacuuming.html) · [PostgreSQL 16 XID 分配源码](https://github.com/postgres/postgres/blob/REL_16_STABLE/src/backend/access/transam/varsup.c)

## 2. 排查决策树与分步只读取证

1. 按集群查 `age(datfrozenxid)` 和 `mxid_age(datminmxid)`。在最老的库找 `relfrozenxid` 较老的表、物化视图和 TOAST。两种年龄分别看阈值和增速。
2. 用 `pg_stat_user_tables` 的 `n_dead_tup`、`n_live_tup`、`last_autovacuum` 和表级 `reloptions` 查死元组及门槛。以两次清扫进度快照区分扫描、索引清理和停滞，再查 I/O、worker 和锁。
3. 清扫后仍未推进冻结，按 `age(backend_xmin)`、`age(backend_xid)` 查长事务，同时核对 `pg_prepared_xacts`、槽的 `xmin` / `catalog_xmin` 和副本反馈。干预前确认所有者和业务游标。

```sql
SELECT datname, age(datfrozenxid) AS xid_age, mxid_age(datminmxid) AS mxid_age
FROM pg_database ORDER BY xid_age DESC LIMIT 12;
SHOW autovacuum_freeze_max_age;
SHOW autovacuum_multixact_freeze_max_age;
SELECT oid::regclass AS rel, age(relfrozenxid) AS xid_age, reloptions
FROM pg_class WHERE relkind IN ('r','m','t') AND relfrozenxid <> '0'::xid
ORDER BY xid_age DESC LIMIT 15;
SELECT pid, relid::regclass AS rel, phase, heap_blks_total, heap_blks_scanned
FROM pg_stat_progress_vacuum WHERE datname = current_database() LIMIT 15;
```

在授权会话按库取样。 [清扫进度视图](https://www.postgresql.org/docs/16/progress-reporting.html#VACUUM-PROGRESS-REPORTING)

## 3. 核心指标与参数阈值对照表

以下为示例警戒线。冻结策略用实际表级和集群参数，并记录单位和增长率。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| 数据库与最老关系 XID 年龄 | 随清扫呈锯齿，峰值可控 | 超过有效 `autovacuum_freeze_max_age` 的 70% 且继续增大，定位冻结瓶颈 |
| MultiXact 年龄 | 相对自己的冻结阈值有余量 | 达有效阈值的 70% 并上升，核对持锁或高并发共享锁的表 |
| 死元组估计值 | 更新后增长，清扫后回落 | 连续两轮高于清扫触发估算且无进度，查 worker 和长快照 |
| 剩余时间 | 冻结动作可在预计耗尽前完成 | 距告警中的回卷余量除以近期 XID 增速低于维护时间，立即升级 |

PG 16 更新或删除触发的常规清扫门槛约为 `autovacuum_vacuum_threshold + autovacuum_vacuum_scale_factor × reltuples`；插入触发及防回卷有独立规则。 [自动清扫参数](https://www.postgresql.org/docs/16/runtime-config-autovacuum.html)

## 4. 典型日志样本与解读

模拟脱敏样本。库名、表名与客户端代号固定替换。

```text
09:15:00+08:00 pg=<DB1> WARNING: database "<DB_A>" must be vacuumed within 30000000 transactions
09:15:01+08:00 diag=<DB1> rel=<T1> xid_age=2117483648 phase="scanning heap" heap_blks_scanned=4010
09:15:31+08:00 diag=<DB1> rel=<T1> heap_blks_scanned=6400 older_xmin_pid=2201 client=<BATCH_A>
```

警告表示优先处理 XID 预算。块数有推进，仍需确认预计完成时间及旧快照保留情况。保留冻结年龄、剩余事务数、进度、时间和脱敏对象名，移除 SQL 文本和复制连接信息。

## 5. 常见误判反例与止血红线

- `n_dead_tup` 是估计，表文件大也可能来自高峰后可复用空间。常规 `VACUUM` 会回收空间供复用，文件未缩小通常符合预期。
- 正在运行的防回卷作业可能是保护机制。严禁为消除告警关闭 autovacuum、终止防回卷作业、滥调冻结阈值或执行 `VACUUM FULL` 处理紧急回卷。
- 回卷临近时暂停非关键写入，由 DBA 确认预备事务、长会话及失效槽，处理保留者后执行获批的普通清扫。一般无需进入单用户模式。删槽会影响复制和恢复点。

## 6. 根治方案与恢复验收标准

在重负载大表建立独立清扫基线，先缩短事务、错开维护与批量写入，再评估表级触发阈值和成本限值。变更前留存 reloptions 原值、年龄和 I/O 水位。若前台延迟或复制延迟恶化，撤销当批参数、下调额外维护负载并保留防回卷保护；空间重写另设维护窗口和回退方案。

复测最老表及数据库的两类年龄是否回落，清扫后死元组和读块趋势是否恢复，验证原失败写入路径的错误和延迟。至少覆盖一次正常清扫和更新高峰，确认没有新的回卷告警，预备事务与槽的保留都能对应活跃责任方。
