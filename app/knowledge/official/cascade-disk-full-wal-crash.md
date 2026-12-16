# 级联故障：PostgreSQL WAL 所在磁盘写满导致 PANIC 与连接失败

核对日期 2026-12-09。适用 Linux 或容器卷，数据库分支覆盖 PostgreSQL 16 与 MySQL 8.4。

## 1. 现象指纹与精确错误码

`No space left on device`（ENOSPC）指写入空间不足。PostgreSQL 数据或临时文件写失败可局限于某条 SQL，WAL 卷写满则可能 `PANIC`、断连，应用随之报 502/504 或 `57P03`。MySQL 源库 binlog 写、刷盘失败时，默认 `binlog_error_action=ABORT_SERVER` 可能停库。副本 relay log 失败则可能停复制并拉大延迟。仅应用日志报错时先核实数据库提交与日志盘。 [PostgreSQL 磁盘写满](https://www.postgresql.org/docs/16/disk-full.html) · [MySQL binlog 错误处理](https://dev.mysql.com/doc/refman/8.4/en/replication-options-binary-log.html#sysvar_binlog_error_action)

## 2. 排查决策树与分步只读取证

1. 从错误日志的写入路径定位实际卷。在对应挂载命名空间对 PGDATA、`pg_wal`、binlog、relay log、应用日志分别确认块和 inode。`df` 有余量时看配额、保留块和实例权限。只有日志盘异常时，核查轮转与文件仍被进程打开的情况，同时对照数据库是否持续完成事务。
2. PostgreSQL 查归档失败与复制槽保留量。MySQL 源库核对 binlog 路径、报错与动作，副本查 `Replica_IO_Running`、`Last_IO_Error` 和 relay log 所在卷，结合日志区分本地写失败和接收异常。重启循环时先用监控和文件系统，恢复连接后再低频取 SQL。 [MySQL 副本状态](https://dev.mysql.com/doc/refman/8.4/en/show-replica-status.html)

```bash
findmnt -T "$WRITE_PATH"
df -hP -- "$WRITE_PATH"
df -iP -- "$WRITE_PATH"
journalctl -u "$SERVICE_UNIT" --since '-20 min' --no-pager -n 150
```

```sql
SHOW archive_mode;
SELECT archived_count, failed_count, last_archived_time, last_failed_time
FROM pg_stat_archiver;
SELECT slot_name, active, wal_status,
       pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) AS retained_bytes
FROM pg_replication_slots WHERE restart_lsn IS NOT NULL;
```

```sql
SHOW VARIABLES WHERE Variable_name IN
  ('log_bin_basename','relay_log_basename','log_error','binlog_error_action');
SHOW BINARY LOG STATUS;
SHOW REPLICA STATUS\G
```

MySQL 的 `\G` 在 `mysql` 客户端使用。PostgreSQL 槽距离以主库为准，多个槽保留量不可相加。 [PostgreSQL WAL 保留](https://www.postgresql.org/docs/16/wal-configuration.html)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与触发条件 | 判读 |
| --- | --- | --- |
| 实际写入卷的块与 inode | 健康余量 >25%，事件中可用块 0 | 查实际挂载，单查数据库目录可漏独立日志卷 |
| 剩余可写时间 | 例 6GiB ÷ 30MiB/s 约 3.4 分钟 | 按观测净增长率、扩容及恢复时长预警 |
| 归档与槽滞留 | 正常归档在近 2 分钟，故障失败增长且 20 分钟无成功 | 联查归档目标、复制槽、备份与恢复要求 |
| `max_wal_size` | 例 4GiB，磁盘实际 `pg_wal` 可能远超 | 是检查点软阈值，不能作为磁盘容量上界 |

容量阈值根据写入峰值和可操作的恢复时间设定。

## 4. 典型日志样本与解读

```text
2026-12-09 10:42:04Z [256] LOG: archive command failed with exit code 1
2026-12-09 11:02:17Z [1402] PANIC: could not write to log file 00000001000000000000003E at offset 8192, length 8192: No space left on device
2026-12-09 11:02:18Z [1405] FATAL: the database system is in recovery mode
2026-12-09T11:02:22Z app rid=wal-demo db_error=connection_refused status=503
2026-12-09T11:05:01Z mysql-replica channel=demo storage=relay_log error=ENOSPC io_running=No
2026-12-09T11:10:01Z log-sink path=/var/log/demo/app.log write_errno=28 db_commit=ok
```

前三条库日志与第一条应用日志展示 WAL 归档失败到断连的链路。检查 `failed_count`、归档目标和容量。后两条为独立分支，分别查副本盘和应用日志盘。

## 5. 常见误判反例与止血红线

- 严禁手删 `pg_wal`、binlog 或 relay log，勿运行 `pg_resetwal` 试错或伪造归档成功。日志清理须确认卷和用途，数据库日志须保护复制与 PITR。
- 经批准扩容或释放 WAL 卷上已确认可清理的非库文件，同时暂停非关键写入。先恢复足够余量，再按值班流程重启或切换。切主前确认副本回放和 RPO，隔离旧主，防止双主写入。

## 6. 根治方案与恢复验收标准

按原因修复归档、复制或日志轮转，并补齐容量监控。配置灰度失败时恢复已核验的版本，保持安全余量。样例观察 30 分钟余量 >25% 且没有新增 ENOSPC。PostgreSQL 复核主库可写和新 WAL 可归档，MySQL 复核 binlog 新事件可读、收到并应用，应用日志检查轮转后仍能落盘。测试租户完成受控写读对账，再恢复写流量。
