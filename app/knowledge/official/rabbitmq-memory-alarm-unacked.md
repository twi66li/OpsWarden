# RabbitMQ：内存告警、发布阻塞与 Unacked 积压

核对日期 2026-12-09，适用 RabbitMQ 4.2。本手册以 AMQP 0-9-1 确认为例。

## 1. 现象指纹与精确错误码

内存或磁盘资源超限会触发集群级发布阻塞。客户端可收到 `connection.blocked`，告警解除后收 `connection.unblocked`；对照 Broker 告警类型和节点。连接显示 `flow` 还可能是常规流控。队列 `messages_unacknowledged`（Unacked）表示消息已经投递但尚未收到确认。如果收到 `PRECONDITION_FAILED`（AMQP 406），要结合 `delivery acknowledgement … timed out` 原文确认是消费者确认超时。 [资源告警](https://www.rabbitmq.com/docs/4.2/alarms) · [消费者确认超时](https://www.rabbitmq.com/docs/4.2/consumers#acknowledgement-timeout) · [流量控制](https://www.rabbitmq.com/docs/4.2/flow-control)

## 2. 排查决策树与分步只读取证

1. 按集群、节点、vhost 和队列对齐告警起止、内存账目、容器上限和磁盘。若任一节点有内存告警，查看其内存分项及队列分布。生产与消费共用连接时，确认是否同时影响消费侧。
2. 比对 `messages_ready`、`messages_unacknowledged`、消费者数量和 publish、deliver、ack rates。Ready 上升但 Unacked 低，查消费者是否在线、路由是否正常和分配是否均衡。Unacked 上升且 ack rate 下降时，查下游延迟、prefetch、处理线程和确认路径。Ready 与 Unacked 同时上升时核对入口速率与下游吞吐。
3. 若发布确认慢，先核对是否真的有资源告警；告警为空时对照网络、持久化和队列副本状态。排查消费者确认时区分业务是否已提交与 ack 是否成功。不同信道的 delivery tag 分开关联，保留客户端幂等标识代号。

```bash
rabbitmq-diagnostics -n "$RABBIT_NODE" alarms
rabbitmq-diagnostics -n "$RABBIT_NODE" memory_breakdown
rabbitmqctl -n "$RABBIT_NODE" list_queues -p "$RABBIT_VHOST" \
  name messages_ready messages_unacknowledged consumers memory
```

仅从已有授权运维环境使用本地认证，按 vhost 限定范围。大集群优先读现有监控，CLI 仅取短快照。输出中的节点、队列、vhost 和账号应脱敏。 [RabbitMQ 监控](https://www.rabbitmq.com/docs/4.2/monitoring) · [队列 CLI](https://www.rabbitmq.com/docs/4.2/man/rabbitmqctl.8)

## 3. 核心指标与参数阈值对照表

下表为示例。用实际消息大小、吞吐、队列类型和延迟目标校准。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| 节点内存 / 告警水位 | 业务峰仍有安全余量 | 超过水位 85% 持续 5 分钟或告警已置位，分解内存 |
| Unacked / Ready 与 ack 速率 | 批次确认后回落，峰后无堆积 | Unacked 连续上涨而 ack 掉至基线 50%，查消费者 |
| prefetch 与最老在途时长 | 受控且满足消费者处理预算 | 长时间达到预取上限且延迟上升，定位持有者 |
| 发布 confirm P95 与超时比例 | 与队列规模和写盘基线一致 | P95 超两倍且 blocked 新增，限入口并核实告警 |
| 重投率和下游差异 | 无持续重投，业务一致 | 重投增长与 ack 超时同时出现，保留幂等记录并减压 |

RabbitMQ 4.2 默认相对内存阈值为可检测 RAM 的 60%。容器部署应按实际限制查绝对值；实际 RSS 可能越过告警阈值。协议参数 `prefetch=0` 表示不设预取限制，队列类型仍可另设上限。 [内存阈值](https://www.rabbitmq.com/docs/4.2/memory) · [消费者预取](https://www.rabbitmq.com/docs/4.2/consumer-prefetch)

## 4. 典型日志样本与解读

模拟脱敏样本。发布者、节点、队列和 vhost 均使用占位符。

```text
08:45:20+08:00 broker=<N2> alarm=set resource=memory used_mib=1700 watermark_mib=1536
08:45:21+08:00 publisher=<P1> event=connection.blocked reason=memory
08:45:26+08:00 vhost=<V1> queue=<Q4> ready=12300 unacked=4600 ack_per_s=12 consumers=5
08:45:30+08:00 consumer=<C3> downstream=<DB_A> result=timeout processing_p95_ms=5500
```

资源告警解释发布阻塞，但 Unacked 要和投递、确认速率及下游错误一起判断。需要保存时区、告警类型、节点、队列种类、确认和重投计数，去除 payload、路由键、Cookie、凭据和真实地址。

## 5. 常见误判反例与止血红线

- Publisher confirm 表示发布沿服务端协议的确认，consumer ack 是消费处理的确认。发布 confirm 超时未必表示未入队；直接补发可能重复。 [发布与消费确认](https://www.rabbitmq.com/docs/4.2/confirms)
- Unacked 按处理耗时和预取量会有合理高峰，告警还可能来自消息体内存、连接或其他节点。先把水位、队列和业务时序对齐。
- 暂停非关键发布并按下游能力恢复消费，避免无限重发和批量 requeue。禁止通过清空队列、全量断开消费者或简单抬水位处理内存告警；这些操作可能引发丢失、重投风暴或容器重启。

## 6. 根治方案与恢复验收标准

发布和消费使用独立连接，按消息大小和处理时长设置有限预取，在业务提交后确认并按幂等键去重。修复下游瓶颈，节点按实测内存分项与容器余量扩容。变更前保存原 prefetch、阈值、消费者并发和入口速率。若重投、超时或数据差异升高，先撤回当批消费者配置并限制入口；确认状态不明的发布记录按幂等键对账。

在相近流量和消息大小下验证所有节点资源告警解除，发布确认恢复，Ready 与 Unacked 随 ack 增长而收敛。检查重复处理、死信和业务端对账，覆盖一轮正常高峰后再逐步撤回限速。
