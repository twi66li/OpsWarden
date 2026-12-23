# PostgreSQL：复制延迟、WAL 堆积与复制槽检查

核对日期 2026-12-09，适用 PostgreSQL 15 / 16。区分物理流复制、归档回放和逻辑订阅。

## 1. 现象指纹与精确错误码

副本陈旧读、同步提交变慢与主库 `pg_wal` 盘耗尽分别取证。日志 `requested WAL segment … has already been removed` 指向接收端需要的位置已不在发送端的 WAL 文件中；先确认归档覆盖与上游连接。复制槽的 `wal_status=lost` 表示该槽已不可用。`pg_stat_replication` 的 `replay_lag` 是近期写入到回放确认的测量，空闲追平后可能为 NULL；估算追平时间用字节差和相同窗口的进度。 [备用服务器](https://www.postgresql.org/docs/16/warm-standby.html) · [复制槽状态](https://www.postgresql.org/docs/16/view-pg-replication-slots.html)

## 2. 排查决策树与分步只读取证

1. 确认节点角色、时间线和下游拓扑。发送端查 `pg_stat_replication`，缺少预期下游时检查 WAL 接收器、网络和认证。归档异常另查 `pg_stat_archiver` 的失败增量和最近成功时间。
2. 追踪当前 WAL、发送、写入、刷盘与回放位置。发送位置卡住时查发送端和链路；接收后刷盘慢时查副本磁盘；刷盘移动而回放停滞时查恢复冲突、长查询及回放是否暂停。备库用 `pg_stat_wal_receiver` 和 `pg_last_wal_replay_lsn()` 对照。同步提交延迟要对照 `sync_state` 和写请求等待事件。
3. 主库 WAL 持续增长时，用最老 `restart_lsn` 和槽状态识别保留量，核对对应副本或订阅。物理槽的 `confirmed_flush_lsn` 为空，逻辑槽用这一位置跟踪消费者确认。保留段由最老约束共同决定，不把每个槽的近似字节量相加。 [复制统计](https://www.postgresql.org/docs/16/monitoring-stats.html#MONITORING-PG-STAT-REPLICATION-VIEW)

```sql
-- 只在已确认的发送源主库执行以下快照
SELECT application_name, state, sync_state, sent_lsn, write_lsn, flush_lsn, replay_lsn,
       pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_gap_bytes
FROM pg_stat_replication ORDER BY replay_gap_bytes DESC NULLS LAST LIMIT 20;
SELECT slot_name, slot_type, active, restart_lsn, confirmed_flush_lsn,
       wal_status, safe_wal_size,
       pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) AS retained_bytes_est
FROM pg_replication_slots ORDER BY retained_bytes_est DESC NULLS LAST LIMIT 20;
SELECT wal_bytes, stats_reset FROM pg_stat_wal;
SHOW max_slot_wal_keep_size;
```

与同窗卷容量对照，间隔取样计算写入和追赶速率。LSN 限同源、同时间线比较。 [WAL 位置函数](https://www.postgresql.org/docs/16/functions-admin.html)

## 3. 核心指标与参数阈值对照表

示例值按实际磁盘、写入峰值、RPO 和修复时长调整。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| 回放字节差及增长速率 | 写入峰后收敛 | 10 分钟净增长或超 1 GiB，按发送、刷盘、回放分段 |
| 刷盘到回放耗时、读数据延迟 | 满足服务读一致性预算 | 超 30 s 并且位点停滞，检查回放冲突 |
| 槽活动及 WAL 状态 | 消费位点按计划推进 | 槽长时间不活动且保留增长，或状态 `unreserved` / `lost`，立即找责任方 |
| WAL 卷容量、`safe_wal_size` | 能覆盖计划峰值和故障窗口 | 按净增长估算低于 30 分钟，启动磁盘与槽处置 |

`max_slot_wal_keep_size=-1` 时上限不受该参数约束，`safe_wal_size` 可为 NULL。配置有限值后槽可能在检查点失去所需 WAL，应按重建时间和磁盘容量协商。 [复制保留参数](https://www.postgresql.org/docs/16/runtime-config-replication.html)

## 4. 典型日志样本与解读

模拟脱敏样本。只用稳定的节点、槽代号和虚构 LSN。

```text
12:02:20+08:00 src=<DB1> slot=<S3> slot_type=logical active=false wal_status=extended retained_bytes_est=9663676416
12:02:25+08:00 src=<DB1> physical_standby=<DB2> state=streaming replay_gap_bytes=32768
12:02:40+08:00 volume=<VOL_A> free_gib=14 net_wal_growth_mib_per_min=600
```

物理副本位点正常，逻辑槽仍可能保留 WAL。应核对订阅停机时间、该槽是否是最老保留者和归档能否按时推进。报障保存位点差、状态和变化率，去除复制连接串、租户和真实服务器名。

## 5. 常见误判反例与止血红线

- 无写入时最后提交时间会变旧，当前及回放位置可能已一致。采样窗口不足会把空闲误报成卡住。
- 有 WAL 槽可防止所需段提前回收，也会消耗卷容量。禁止手工删 `pg_wal` 文件或盲目 drop / advance 槽。消费点跳过后不能仅靠重建同名槽补齐。
- 容量紧张先限制非关键写入，按预案增加卷空间。缺段时按恢复点选择可用归档、重建副本或重做逻辑初始加载。

## 6. 根治方案与恢复验收标准

修复接收端网络、I/O、回放阻塞或订阅失败根因后，补齐滞后告警和槽所有权。改设保留量、订阅或同步策略前，记录原参数、LSN、时间线、可恢复归档范围与业务 RPO。灰度后若同步提交延迟、盘水位或数据差异恶化，恢复原配置；已丢段或已跳位点则执行批准的重建和业务对账计划。

同写入速率下验证位置持续推进，字节差收敛、WAL 水位回落且归档成功。对比变更前后的副本读新鲜度、提交延迟和逻辑消费者确认点，检查队列或下游无缺失、无不可解释重复，再恢复全部写负载。
