# Go：Goroutine 泄漏、高 CPU 与 pprof 只读采样排查

## 1. 现象指纹与精确错误码

一段峰值后流量回落，但 runtime.NumGoroutine 连续增长且 RSS 或连接数也不回落，优先查没有完成的 goroutine、下游读写、channel 与定时器。goroutine 大多处于 IO wait 或 chan receive 可能是正常等待池，需要同并发基线和应用生命周期佐证。fatal error: all goroutines are asleep - deadlock! 与单个业务请求长期等待不同，网络服务也可能有局部死锁而没有这个运行时错误。

CPU 毛刺要区分单进程计算、GC assist、锁竞争引发的吞吐下降和节点系统负载。heap profile 可区分在用空间和累积分配，累计分配持续增加是预期现象。运行时追踪、CPU profile 与内存/协程快照具有不同开销，取证先使用已有授权诊断入口，pprof 保留在内网或回环地址并限制访问。

## 2. 排查决策树与分步只读取证

先读现有 goroutine、请求量、资源和容器限额。选一个已启用且经授权的实例进行短采样。下面仅拉取已有只读诊断端点。若没有启用 block、mutex profile，不在故障主机临时开全量采样。debug=1 用于聚合栈，避免输出不可控的全量状态。

```bash
ps -p "$PID" -o pid,etime,rss,nlwp,pcpu,comm
curl -fsS --max-time 4 "$PPROF_URL/debug/pprof/goroutine?debug=1" | sed -n '1,150p'
curl -fsS --max-time 4 "$PPROF_URL/debug/pprof/heap?debug=1" | sed -n '1,80p'
go tool pprof -top -timeout=20 "$PPROF_URL/debug/pprof/profile?seconds=10"
```

若协程增量集中在网络读取，确认 context deadline 是否传递给下游以及响应 Body 是否在所有退出路径关闭。若大量栈停在相同的 chan send，检查消费者是否已经退出或下游关闭导致写入阻塞。若停在 chan receive、sync.WaitGroup 或锁上，用调用方的退出条件与任务数量对照，区分等待者、持有者和设计上的常驻后台。两次相同并发的聚合栈比单次总数更能说明泄漏。

若 CPU 上升但 goroutine 数量稳定，先以短 CPU profile 检查消耗集中到业务函数、编解码、内存分配或 GC。锁竞争用等待时间观察，与 CPU 样本分开解释。若应用 CPU 并不高而延迟上涨，结合 cgroup CPU throttling、节点 iowait 和下游延迟排除误归因。开启下一种采样前记录上一次设备与采样时窗，在流量尖峰时避免同时读取多个 profile。

## 3. 核心指标与参数阈值对照表

按相同版本和同类负载校准。pprof 样本衡量取样时间或对象空间，不能直接等同请求时长。

| 指标或参数 | 正常参照 | 预警或异常起点 | 解释 |
| --- | --- | --- | --- |
| goroutine 数与栈分布 | 峰后回到近似常量 | 同栈数量跨多个窗口增长 | 看是否有不再结束的工作 |
| inuse_space 与 alloc_space | 存活空间稳态，累计值持续 | inuse 跨 GC 不回落或分配速率骤升 | 区分保留对象和 GC 压力 |
| CPU profile 的 top/cum | 与实际负载路径相符 | 少数热点随延迟同步突然变重 | 关注实际计算栈和调用来源 |
| 下游连接活跃及等待 | 释放后池回稳 | 发出请求结束后仍有大量读写等待 | 核对超时传播与响应关闭 |
| mutex 或 block 等待 | 与同类高峰基线相近 | 少数锁占等待样本的大头 | 需结合栈与锁粒度 |
| cgroup CPU throttling | 保持在容量预算内 | 延迟尖峰与节流时间同窗增加 | 降低并发或核对 CPU 配额 |

## 4. 典型日志样本与解读

模拟摘要，数字为进程同一时窗采样，stack 为聚合后的应用相关帧。

```text
10:16:00Z pid=520 requests_per_s=120 goroutines=410
10:19:00Z pid=520 requests_per_s=118 goroutines=1615
10:19:00Z pprof=gordump count=1140 state=chan_send stack=example.export.sendRows
10:19:03Z worker=export event=consumer_exit cause=context_canceled
```

前两行在近似吞吐下协程总量持续上升。聚合栈集中在发送端，消费者报告已退出，值得检查中止时发送路径是否继续等待。日志时间不能证明具体请求之间的因果，进一步关联任务标识与取消时刻。不把例中的 chan send 推广到所有 goroutine 增长。

## 5. 常见误判反例与止血红线

不要将 goroutine 全量栈带参数暴露给外网，也不要对每个副本并发做长时间 profile。读取 heap 时避免通过 gc=1 强制回收来规整数字，这会改变被观察系统。仅增加缓存、worker 或 channel 缓冲可能延后耗尽，不能修复消费停止。无上限地增加重试会制造更多 goroutine 并把压力转给依赖。

禁止在未记录热点和场景前直接整批强杀进程。若发生过载，先控制受影响入口的新流量，保护低延迟依赖和队列。锁等待和网络阻塞对信号反应不同，先确保服务退出能释放连接和任务。

## 6. 根治方案与恢复验收标准

记录原并发、队列容量、下游超时、Go 版本和 cgroup 配额。让所有请求的子任务接收有效取消信号，发送分支等待 channel 或 context 二选一，消费者退出时约定生产端结束条件。检查 Body 按依赖协议及时关闭，并对任务与定时器建立清晰所有者。CPU 热点优化分支需同流量对照，避免一次同时更换 GC 配置、线程配额和算法。

覆盖请求成功、超时取消、消费者提前退出与优雅关停。峰后协程数、连接数、存活堆与系统延迟应回到基线，同栈增长消失，CPU 采样的热点下降且吞吐无恶化。若延迟下降仅靠扩大队列、资源仍长期上升，恢复原并发配置并继续追查退出路径。 [Go Diagnostics](https://go.dev/doc/diagnostics) · [net/http/pprof](https://pkg.go.dev/net/http/pprof)
