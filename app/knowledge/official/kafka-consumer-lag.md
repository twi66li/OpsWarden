# Kafka：消费组积压（Lag）与 Rebalance 抖动排查

核对日期 2026-12-09，适用 Kafka 3.x。示例 CLI 和字段根据 Kafka 3.9 手册核对。

## 1. 现象指纹与精确错误码

消费延迟先定位到组、主题与分区。CLI 的 `LAG` 是查询到的分区末端位置与组已提交位置的差；`CURRENT-OFFSET` 尚无提交时可能为 `-`。关注 `CommitFailedException`、`RebalanceInProgressException` 与 `max.poll.interval.ms` 相关日志；`Revoking partitions` 是生命周期线索，单次滚动期间出现可正常。先区分下游处理耗时、热分区、频繁重平衡与 Broker 故障。 [消费组管理](https://kafka.apache.org/39/operations/basic-kafka-operations/#managing-consumer-groups) · [客户端异常](https://kafka.apache.org/39/javadoc/org/apache/kafka/clients/consumer/KafkaConsumer.html)

## 2. 排查决策树与分步只读取证

1. 使用现有授权运维环境，只查受影响的消费组。记录 `CURRENT-OFFSET`、`LOG-END-OFFSET`、`LAG`、分区、成员数、组状态和采样时间。隔 1 到 5 分钟再取一轮，用位置变化区分进量上升和消费停滞，核对采样的组和集群。
2. 单个或少量分区积压时对照流入速率、分配成员和该成员处理耗时，核实 Key 倾斜、单分区毒消息或某实例资源异常。全组分区一起积压时，对照下游写库、RPC、批大小、GC、CPU 和提交速率。Broker 同时报分区不可用或请求队列延迟时，核对主题各分区状态和 Broker 指标。
3. 成员不稳定时，按时间对齐发布、消费者重启、GC、心跳、poll 间隔和提交失败。`max.poll.interval.ms` 限制消费应用调用 poll 的间隔，查一批消息处理时间和实际 poll 间隔，再评估长尾。记录已完成业务的进度，以辨别处理慢和提交延迟。

```bash
kafka-consumer-groups.sh --bootstrap-server "$KAFKA_BROKER" \
  --command-config "$KAFKA_CLIENT_PROPERTIES" --describe --group "$KAFKA_GROUP"
kafka-consumer-groups.sh --bootstrap-server "$KAFKA_BROKER" \
  --command-config "$KAFKA_CLIENT_PROPERTIES" --describe --group "$KAFKA_GROUP" --state
kafka-consumer-groups.sh --bootstrap-server "$KAFKA_BROKER" \
  --command-config "$KAFKA_CLIENT_PROPERTIES" --describe --group "$KAFKA_GROUP" --members
```

配置文件由既有凭据机制提供，不打印文件内容。导出时替换 Broker、组、主题、客户端 ID 和主机。 [消费者配置](https://kafka.apache.org/39/configuration/consumer-configs/)

## 3. 核心指标与参数阈值对照表

以同分区、同流量区间作为基线。以下警戒线按消息时效、归档和下游能力调整。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| 分区 Lag 与净增长 | 流量峰值后回落 | 10 分钟持续净增长或最老事件超 5 分钟，查入流与完成速率 |
| 最大分区 Lag / 同主题分区中位数 | 分布与路由预期一致 | 中位数非零时超五倍，确认热点与成员差异 |
| poll 间隔 P99 / `max.poll.interval.ms` | 远低于上限 | 超过 80% 或出现超时导致的重平衡，缩短批处理 |
| Rebalance 和提交失败 | 发布后稳定 | 10 分钟内超过 3 次且有积压，查变动来源 |
| Broker 不可用分区、抓取请求延迟 | 不可用为 0，延迟平稳 | 不可用新增或抓取延迟随 Lag 同涨，转 Broker 排障 |

客户端 `records-lag-max` 基于消费者当前位置，CLI 的 lag 使用已提交位置。基于 offset 差估算追赶速度时仅作趋势，并用事件年龄和业务成功量对照。 [Kafka 指标定义](https://kafka.apache.org/39/operations/monitoring/)

## 4. 典型日志样本与解读

模拟脱敏样本。使用相同的组和成员代号，偏移量为虚构数据。

```text
15:05:00+08:00 group=<G1> topic=<T1> partition=4 CURRENT-OFFSET=880000 LOG-END-OFFSET=910000 LAG=30000
15:06:00+08:00 group=<G1> topic=<T1> partition=4 CURRENT-OFFSET=880000 LOG-END-OFFSET=925000 LAG=45000
15:06:02+08:00 consumer=<C2> batch_id=<B1> poll_gap_ms=301040 max_poll_interval_ms=300000
15:06:03+08:00 consumer=<C2> event="Revoking partitions" exception=CommitFailedException
```

分区提交位置停住且积压上升，poll 超时与回收分区提示重平衡正在中断提交。核对同一批是否已写下游及其确认阶段。保留分区、偏移、异常类型与批次时长，移除消息体、键值、地址、凭据和 SASL 配置。

## 5. 常见误判反例与止血红线

- 已处理但未提交的批次会抬高 CLI lag，必须核对业务完成与提交点。空组或未提交的 `-` 不能按零积压处理。
- 一个热点分区同时只能在同组分配给一个消费者；增加成员超过订阅的总分区数只会留下空闲成员。
- 优先暂停低优先级输入，降低批大小并限制重试。禁止用 `--reset-offsets` 或换组掩盖积压，改提交位置可能跳过消息或引发重复。

## 6. 根治方案与恢复验收标准

根据证据修复下游耗时，调小批处理时间，在分区数和下游承载范围内灰度扩容。热点键重分布前明确分区有序性与过渡读写，避免直接换分区把同键旧消息顺序打散。保存组配置、成员分配、分区偏移和基线异常。灰度若重平衡、下游错误或重复量增加，恢复旧批大小、并发或发布版本并保留组位置；由业务幂等键处理重投。

同入口速率下连续观察两个窗口，Lag 及最老事件年龄收敛，成员和提交稳定，下游吞吐、失败与重复均符合目标。原慢路径用同类样本验证，确认未造成漏处理后恢复入口流量。
