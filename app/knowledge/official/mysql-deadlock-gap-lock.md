# MySQL：InnoDB 死锁、间隙锁与锁等待排查

核对日期 2026-12-09，适用 MySQL 8.0 / 8.4 的 InnoDB 表。

## 1. 现象指纹与精确错误码

`1213`（`ER_LOCK_DEADLOCK`，SQLSTATE `40001`，`Deadlock found when trying to get lock`）表示检测到死锁并回滚一个事务。`1205`（`ER_LOCK_WAIT_TIMEOUT`，`HY000`）表示锁等到超时。InnoDB 行锁等待超时默认回滚超时语句，事务可能仍打开，需核对 `innodb_rollback_on_timeout` 和客户端的事务处理。间隙锁覆盖索引记录之间的插入范围，next-key 锁包含记录及其前面的间隙。 [InnoDB 死锁](https://dev.mysql.com/doc/refman/8.4/en/innodb-deadlocks.html) · [锁类型](https://dev.mysql.com/doc/refman/8.4/en/innodb-locking.html) · [超时参数](https://dev.mysql.com/doc/refman/8.4/en/innodb-parameters.html#sysvar_innodb_rollback_on_timeout)

## 2. 排查决策树与分步只读取证

1. 对齐错误号、索引、事务类型、连接号和发布时间。1213 查现有日志及 `SHOW ENGINE INNODB STATUS` 中的 `LATEST DETECTED DEADLOCK`，确认时间、两侧持有和等待的锁及被回滚事务。
2. 查看 `performance_schema.data_lock_waits` 与 `data_locks`，将事务 ID 关联到 `information_schema.innodb_trx` 的事务年龄和连接号。视图无行时核对是否等元数据锁、权限不全或采样错过。
3. 比对初始化连接的隔离级别和会话级覆盖。若写入或 `SELECT … FOR UPDATE` 走范围索引，结合持锁模式、语句指纹和普通执行计划解读间隙竞争。避免为复现直接在线执行加锁 SQL。

```sql
SHOW VARIABLES LIKE 'innodb_lock_wait_timeout';
SHOW VARIABLES LIKE 'innodb_rollback_on_timeout';
SELECT w.REQUESTING_ENGINE_TRANSACTION_ID AS waiting_trx,
       w.BLOCKING_ENGINE_TRANSACTION_ID AS blocking_trx,
       l.OBJECT_SCHEMA, l.OBJECT_NAME, l.INDEX_NAME, l.LOCK_TYPE, l.LOCK_MODE
FROM performance_schema.data_lock_waits AS w
LEFT JOIN performance_schema.data_locks AS l
  ON l.ENGINE = w.ENGINE AND l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
LIMIT 20;
SELECT trx_id, trx_state, trx_started, trx_wait_started, trx_mysql_thread_id
FROM information_schema.innodb_trx ORDER BY trx_started LIMIT 20;
```

用授权会话低频采样。事务结束后等待行会消失。 [锁等待关系](https://dev.mysql.com/doc/refman/8.4/en/performance-schema-data-lock-waits-table.html)

## 3. 核心指标与参数阈值对照表

按同表、同事务类型和相近吞吐比较。下列为示例警戒线。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| `Innodb_deadlocks` 或 1213 增量 | 低且重试后成功 | 单一事务指纹 5 分钟超过 3 次，重建加锁顺序 |
| 行锁当前等待数、等待年龄 | 短等待后消退 | 等待超过 5 s 且持续增长，查看阻塞事务 |
| 最老写事务年龄、扫描行数 | 随批次结束回落 | 大于健康峰值两倍，检查批次大小与索引 |
| 1205 比例、重试后成功率 | 错误与重复写量低 | 超过该接口 SLO 或重试仍失败，启用有限退避并告警 |
| 隔离级别及会话锁超时 | 与业务一致性和接口预算一致 | 同实例会话上线后配置分叉时查连接初始化 |

`innodb_lock_wait_timeout` 针对 InnoDB 行锁。延长超时可能增加阻塞和连接占用。

## 4. 典型日志样本与解读

模拟脱敏样本。持锁检测器、应用及快照以同一时间线表示。

```text
11:40:05+08:00 diag=<DB1> waiting_trx=<T1> blocking_trx=<T2> index=<IDX_A> lock_mode="X,GAP,INSERT_INTENTION"
11:40:06+08:00 diag=<DB1> waiting_trx=<T2> blocking_trx=<T1> index=<IDX_B> lock_mode=X
11:40:06+08:00 app=<API_A> trx=<T1> errno=1213 sqlstate=40001 digest=<Q_A> action=retry_complete_unit
```

等待形成环，其中一侧为插入意向。核对表和索引的访问顺序。保留错误号、锁模式、指纹和重试结果，去除键值、记录、账户和地址。

## 5. 常见误判反例与止血红线

- 1213 后只重试失败的一条语句可能漏掉已回滚的前序操作。1205 后应显式依据事务状态收尾，避免留下持锁事务。带外部支付或发送消息的事务需有幂等保障再自动重试。
- 使用唯一索引全键查到记录时通常只锁记录；范围和未命中要看访问路径。`READ COMMITTED` 下常规检索禁用 gap locks，但外键及重复键检查仍可能使用间隙锁。
- 高峰时限制冲突路径或减小批次，避免批量终止写事务、关闭死锁检测或切全局隔离级别。终止事务应先估算回滚体积并确认业务可补偿。 [死锁处置](https://dev.mysql.com/doc/refman/8.4/en/innodb-deadlocks-handling.html)

## 6. 根治方案与恢复验收标准

统一业务路径中表及主键处理顺序，缩短事务，并为锁定使用的范围提供合适索引。只重试可幂等的完整事务，使用有界次数和退避，把外部效果放到确认提交后的可靠流程。变更前记录原索引、隔离配置、基线等待图及错误比例。灰度若锁等待、数据差异或吞吐恶化，撤回该批 SQL 或并发配置，DDL 按已审批的索引回滚计划处理。

同分布并发下复测失败业务，观察 1213、1205 及等待链下降，验证成功量、对账差异、重复写与重试次数满足目标，并覆盖更新和插入并行的高峰。
