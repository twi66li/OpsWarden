# Celery：Worker 预取、可见性超时与重复投递排查

## 1. 现象指纹与精确错误码

区分 broker 待分发、worker 已预取未执行和执行中的任务。Ready 计数会漏掉在 reserved 中等待的部分。Redis broker 的 visibility_timeout 到期会重新投递未确认消息，可能与原先的任务同时执行。RabbitMQ 的重投与连接、通道和确认超时有关，不能套用 Redis 计时逻辑。

常见线索有 missed heartbeat from worker、SoftTimeLimitExceeded、TimeLimitExceeded、WorkerLostError，以及同 task_id 的多条 received/started。分辨业务主动 retry、相同业务键被发布为不同 task_id、broker 重投和心跳丢失。记录任务 ID、脱敏幂等键、投递、开始、完成和 ACK 的时间。

## 2. 排查决策树与分步只读取证

检查接收率、消费率、最老任务年龄、Ready/Unacked 和 active/reserved。下列只读 inspect 命令通过 broker 获取状态，限制指定 worker 和等待时间。输出可能带任务参数，只在授权终端查看、提交前脱敏。

```bash
celery -A "$CELERY_APP" inspect --timeout=3 --destination "$WORKER_NAME" stats
celery -A "$CELERY_APP" inspect --timeout=3 --destination "$WORKER_NAME" active
celery -A "$CELERY_APP" inspect --timeout=3 --destination "$WORKER_NAME" reserved
celery -A "$CELERY_APP" inspect --timeout=3 --destination "$WORKER_NAME" active_queues
journalctl -u "$WORKER_UNIT" --since "$SINCE" --until "$UNTIL" --no-pager -n 250
```

Ready 持续升高且槽位满，比较任务 P95 与下游 I/O。若少数 worker 预取深而其他空闲，查并发、路由与长短任务混合。Ready 低而 reserved 长期高，先解释提前取走的任务。心跳正常但 Active 无进度时查任务耗时、连接池或写入阶段。

同一个 ID 重复收到时对齐初次开始、投递标识、重试次数及 ACK。Redis 未确认时长接近 visibility_timeout 时查 ETA、排队和运行总时长。若 worker 在 ACK 前退出，核对进程退出、连接与 acks_late。不同 ID 指向同一业务键时查发布端幂等。RabbitMQ 通道关闭时按 broker 日志核对连接中断、消费者确认超时或正常关闭，再辨认重复失败的毒丸任务。

## 3. 核心指标与参数阈值对照表

按业务可接受等待和回放能力制定阈值，结合 ACK 策略。具体参数默认值按版本核对。

| 指标或参数 | 正常参照 | 预警或异常起点 | 解释 |
| --- | --- | --- | --- |
| 最老任务年龄 | 小于业务处理 SLO | 一直增加或超过等待预算 | 关注等待时间和完成进度 |
| active 和 reserved | 峰后回落、分配均衡 | reserved 集中在少数 worker | 验证预取、任务时长与路由 |
| worker_prefetch_multiplier | 结合任务时长和并发 | 少数 worker 提前拿走大量任务 | 乘并发槽近似预取预算 |
| visibility_timeout | Redis 覆盖正常未确认时长 | 重投间隔贴近有效配置 | 配太高会拖长故障恢复 |
| retry、redelivery 计数 | 低且可解释 | 同一 ID 多次重投或并行执行 | 区分毒丸、超时与主动重试 |
| 心跳及完成数 | 按周期出现且完成计数推进 | 心跳正常但完成停滞 | 继续验证业务进度 |

## 4. 典型日志样本与解读

以 Redis broker 为例，投递编号是模拟的应用观测字段。

```text
16:01:00Z worker=long-a task_id=demo-42 delivery=1 started acks_late=true
16:01:01Z ready=18 reserved=47 active=4
16:11:00Z worker=long-b task_id=demo-42 delivery=2 received redelivered=true
16:11:04Z worker=long-a task_id=demo-42 phase=awaiting_storage
16:11:06Z worker=long-b task_id=demo-42 event=duplicate_business_key_blocked
```

两次是同一个 ID，第一次还在等存储时第二次已收到。若 Redis 有效可见性超时是十分钟，时间差支持该原因，继续核对 ACK 与连接状态。幂等拦截保护业务写入，但积压仍需处理。reserved 远高于 active，核对该 worker 的预取和长任务路由。

## 5. 常见误判反例与止血红线

不要先清空队列或批量撤销，避免丢待处理业务和证据。为快速清账而提前 ACK 也可能在退出时丢失未完成任务。对不能安全重放的任务先核对状态与幂等。降低预取的实际效果受早确认、活动槽位和传输类型影响，需结合路由。

盲目延长 visibility_timeout 会拖长死亡 worker 的任务恢复。增加 worker 前看共享依赖负载。按队列限制新增压力并隔离毒丸重试，确认问题出在 ACK、等待或执行后再扩容。

## 6. 根治方案与恢复验收标准

记录路由、并发、确认、预取、visibility_timeout 和回退值。隔离长短任务，用稳定幂等键与原子提交去重。限制可重试错误的间隔和次数，停止重试后保留待人工处理状态。Redis 或 SQS 可见性超时按版本配置并统一应用。小批切换时保留暂停新增、处理在途和回退配置的路径。

复测正常、慢任务与隔离环境中的 worker 退出。确认最老任务年龄下降、Ready 与 reserved 回落，重投不会重复提交业务结果。观察至少覆盖一次典型长任务加相关重投窗口，在依赖压力及消费延迟恢复后再放量。 [Celery 预取](https://docs.celeryq.dev/en/stable/userguide/optimizing.html#prefetch-limits) · [Redis 可见性超时](https://docs.celeryq.dev/en/stable/getting-started/backends-and-brokers/redis.html#visibility-timeout)
