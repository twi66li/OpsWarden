# 级联故障：RabbitMQ 积压和过量预取引发 Worker OOM 重投

核对日期 2026-12-09。适用 RabbitMQ 4.2 AMQP 0-9-1 手动确认消费者与 Kubernetes 1.30+ Worker。

## 1. 现象指纹与精确错误码

队列先积压，Worker 获得大量投递后内存逼近上限并 `OOMKilled`，重启后未确认消息重新入列，重投与积压进一步升高。区分 `messages_ready` 等待投递与 `messages_unacknowledged` 已投递未确认。ready 增加也可由消费者离线、处理能力不足或发布量突增触发。`PRECONDITION_FAILED` 需查完整原因，确认超时或未知 delivery tag 都能关闭通道并引发重投。 [RabbitMQ 消费确认与重新入列](https://www.rabbitmq.com/docs/4.2/confirms)

## 2. 排查决策树与分步只读取证

1. 在授权 vhost 取两份队列与消费者快照，关联已有分钟级 publish、deliver、ack、redeliver 速率和应用上报的最老任务年龄。ready 涨而消费者少时查部署和连接。unacked 涨而 ack 降时查业务完成时长、DB/IO 等待、预取与本地无界队列。broker 有告警时核对其节点资源与生产者流控。
2. 按 Worker 的 Pod UID、镜像版本和消费者实例对齐内存、上次退出和重新投递。核对消费者数量、每个 consumer 的 prefetch，以及 SDK 或框架另有的本地缓冲。`basic.qos` 的预取并非 worker 并发。RabbitMQ 默认按 consumer 应用非全局的 prefetch，`0` 表示无上限。 [RabbitMQ Consumer Prefetch](https://www.rabbitmq.com/docs/4.2/consumer-prefetch)
3. 按合成或脱敏任务 ID 比较重投分布。同一任务在多个健康 Worker 上反复遇到相同解析或业务异常，且重投集中在少量 ID，支持毒丸消息。大量不同任务在 OOM 后同窗重投，健康 Worker 可以消费，并伴随 unacked 随预取上限整体上涨，优先修复过量预取。Quorum Queue 可补 `x-delivery-count`，其他队列使用应用已有尝试计数。 [RabbitMQ 毒丸消息处理](https://www.rabbitmq.com/docs/4.2/quorum-queues#poison-message-handling)

```bash
rabbitmqctl list_queues -p "$VHOST" name messages_ready messages_unacknowledged \
  message_bytes_unacknowledged consumers
rabbitmqctl list_consumers -p "$VHOST"
kubectl -n "$NS" describe pod "$WORKER_POD"
kubectl -n "$NS" logs "$WORKER_POD" -c "$WORKER" --previous --timestamps --tail=80
```

只在已有批准 CLI 的环境取统计，勿导出 Erlang cookie、任务参数或真实消息体。消息体字节数不含协议或对象反序列化开销，预算需测 Worker 真正的内存。 [RabbitMQ CLI 字段定义](https://www.rabbitmq.com/docs/4.2/man/rabbitmqctl.8)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与触发条件 | 判读 |
| --- | --- | --- |
| 消费者预取 | 单 Pod 4 个消费者各由 16 改为 200 | 预取窗口从 64 变为 800 条，乘以消息处理成本 |
| Worker 内存预算 | 512MiB 限制，基础 192MiB，峰值单条暂按 2MiB | 64 条约占 128MiB，验证额外缓冲及并发后再调 |
| ready 与最老任务 | 基线 <500 条且年龄 <1 分钟，示例升至 24000 条 | 年龄比单个深度值更接近用户影响 |
| 流速 | 当前发布 130/s、有效 ack 60/s，持续积压 | 恢复期间有效处理率需高于新消息输入并压住重投 |

参数是容量估算，需用典型与大消息压测，结合处理时长和下游库预算限制并发。

## 4. 典型日志样本与解读

```text
2026-12-09T12:00:04Z broker queue=jobs-demo ready=24000 unacked=746 publish_s=130 ack_s=60
2026-12-09T12:00:06Z worker pod=jobs-demo-1 consumers=4 prefetch=200 rss_mib=495
2026-12-09T12:00:07Z kube pod=jobs-demo-1 reason=OOMKilled exitCode=137
2026-12-09T12:00:12Z worker job=demo-z11 redeliver=true attempt=2 result=committed
2026-12-09T12:00:12Z worker job=demo-z12 redeliver=true attempt=2 result=committed
```

脱敏样本中不同任务随 OOM 重投后能提交，支持预取过大。若单个任务多次重投且反复报同一异常，检查该任务是否触发确定性故障。

## 5. 常见误判反例与止血红线

- 禁止清队列、提前 ack 丢弃任务或并行重启所有消费者。扩容前检查数据库、外部 API 与节点容量。处理毒消息依使用方策略限制重试，经批准进入保留可审计的死信处理。
- 经批准先从可延后生产者限流，单灰度组回退已核验的 prefetch 和并发。关闭消费连接会重新入列未确认消息，务必验证业务提交与 ack 边界和去重机制。

## 6. 根治方案与恢复验收标准

为消费端限制预取、解码内存与任务并发，提交后 ack，以业务幂等键处理重投。隔离压测以大消息和一次 Worker 终止覆盖重投。若 ack 或内存继续恶化，回到上个稳定消费者版本，保留积压和审计记录。示例生产观察 30 分钟无新增 OOM，处理速率持续大于输入，ready 与最老任务年龄回到原基线，合成任务重投结果没有重复提交，观察下游容量后逐档放开生产速率。
