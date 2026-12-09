# MySQL：连接数耗尽、慢查询与行锁等待排查

核对日期 2026-12-09，适用 MySQL 8.0 / 8.4。视图、权限和线程状态名称按实例版本核对。

## 1. 现象指纹与精确错误码

`1040`（`ER_CON_COUNT_ERROR`，SQLSTATE `HY000`，`Too many connections`）发生在接入，检查连接预算。`1205`（`ER_LOCK_WAIT_TIMEOUT`，`HY000`，`Lock wait timeout exceeded`）发生在语句等待，需定位锁。`1213`（`ER_LOCK_DEADLOCK`，`40001`）属于死锁回滚。应用层排队或超时还要结合池与数据库指标。慢 SQL、持锁和无节制重试都可能让连接长时间占用，先按事件阶段定位。 [MySQL 错误码](https://dev.mysql.com/doc/mysql-errors/8.4/en/server-error-reference.html) · [连接上限](https://dev.mysql.com/doc/refman/8.0/en/too-many-connections.html)

## 2. 排查决策树与分步只读取证

1. 在同一实例取两次短快照，记录时间和 `Uptime`。拒绝计数增长时，按应用池、实例数与后台任务核算峰值，区分代理和 mysqld 上限。保留 `CONNECTION_ADMIN` 运维接入。
2. 连接多且运行线程少时，核对池空闲保留、超时和负载回落。运行线程和接口 P95 同涨时，用慢日志指纹对照扫描行、耗时和流量。在等价环境对脱敏查询用普通 `EXPLAIN`。
3. `1205` 或行锁等待上升时，把 `data_lock_waits` 中的事务 ID 关联到 `information_schema.innodb_trx`，确认事务年龄。元数据锁等待应核对 DDL 时间。需要原始现场时，授权查 `SHOW FULL PROCESSLIST` 或 `SHOW ENGINE INNODB STATUS\G`，导出前去掉 SQL 和账号。

```sql
SHOW VARIABLES LIKE 'max_connections';
SHOW GLOBAL STATUS WHERE Variable_name IN
  ('Threads_connected','Threads_running','Connection_errors_max_connections','Uptime');
SELECT PROCESSLIST_COMMAND AS cmd, COUNT(*) AS sessions
FROM performance_schema.threads
WHERE TYPE = 'FOREGROUND' AND PROCESSLIST_ID IS NOT NULL
GROUP BY PROCESSLIST_COMMAND ORDER BY sessions DESC LIMIT 20;
SELECT REQUESTING_ENGINE_TRANSACTION_ID, BLOCKING_ENGINE_TRANSACTION_ID
FROM performance_schema.data_lock_waits LIMIT 20;
```

锁快照为空时检查采样时机和权限。 [行锁关系](https://dev.mysql.com/doc/refman/8.4/en/performance-schema-data-lock-waits-table.html)

## 3. 核心指标与参数阈值对照表

比较同业务窗口和采样间隔。阈值按配置与 SLO 校准，表内仅为示例。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| `Threads_connected / max_connections` | 随流量变动且有冗余 | 5 分钟持续超 85%，核算应用配额 |
| `Connection_errors_max_connections` 增量 | 0 | 大于 0 即查入口受影响范围 |
| `Threads_running` 与接口 P95 | 同流量时相对稳定 | 均超过两倍基线，比较锁、CPU 与磁盘 |
| 等待链数、最长锁等待 | 无持续链 | 多个等待者且超过 10 s，确认阻塞事务 |
| 归一化 SQL 指纹的耗时与扫描行 | 与选择性、行数相符 | 耗时或扫描行数超三倍基线，确认计划 |

核对慢日志是否启用及 `long_query_time`。慢日志在语句完成后写入，耗时不计获取初始锁的时间。 [慢查询日志](https://dev.mysql.com/doc/refman/8.4/en/slow-query-log.html)

## 4. 典型日志样本与解读

模拟脱敏样本。时间、实例和事务代号用于关联，原始参数和数据已去除。

```text
11:02:10+08:00 db=<DB1> req=<R1> errno=1040 state=HY000 msg="Too many connections"
11:02:12+08:00 db=<DB1> connected=198 max=200 running=51 rejected_delta=16
11:02:15+08:00 digest=<SQL_A> query_time_s=2.36 rows_examined=84000 rows_sent=1
11:02:16+08:00 wait_trx=<T2> blocker=<T8> wait_s=17 app=<API_A>
```

拒绝计数确认出现过接入耗尽。分别把慢扫描和锁等待关联到受影响请求。保留错误号、指纹、扫描行、锁类型、事务与应用代号，遮蔽账号、IP、绑定值及 SQL 对象名。

## 5. 常见误判反例与止血红线

- 稳定的 `Sleep` 多半来自池内空闲连接；突发增长及长事务才值得结合生命周期追溯。看到 `Sending data` 或 `Locked` 应先核实具体版本的状态释义和等待证据。
- 一条历史慢日志不能证明当前堵塞。慢日志为空还需确认阈值、采样权限及语句完成情况。
- 优先限制低优先级并发、暂停触发积压的任务、约束重试。禁止盲目提高 `max_connections` 或批量 `KILL` 写事务；被选中事务的回滚可能耗时并触发重放。 [InnoDB 排障](https://dev.mysql.com/doc/refman/8.0/en/innodb-troubleshooting.html)

## 6. 根治方案与恢复验收标准

按证据减少空闲池、缩短事务、修复索引或限制批任务。变更前保存原配额、索引和计划，确认资源、复制及 DDL 窗口。若灰度后拒绝、复制延迟或锁等待越线，恢复旧应用配置或 SQL，按已评估的步骤回退索引并保留现场。

相同请求构成和并发下复测原接口，记录状态、P95、同指纹扫描行数、保持连接数和拒绝计数。覆盖至少一个业务峰段，确认 `1040` 不再新增、锁链随事务结束消退、吞吐达到健康基线、回滚或重试无重复写入后，恢复被限流的任务。
