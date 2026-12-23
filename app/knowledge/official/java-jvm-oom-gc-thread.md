# Java / JVM：OutOfMemoryError、Full GC 停顿与线程死锁排查

## 1. 现象指纹与精确错误码

先按报错后缀分流。java.lang.OutOfMemoryError: Java heap space 指堆内无法满足分配，要看 GC 后存活量；Metaspace 查类加载及类加载器；Direct buffer memory 或 Cannot reserve ... bytes of direct buffer memory 查堆外缓冲区；unable to create native thread 同时核对线程栈、进程数和 cgroup pids 限制。容器 OOMKilled 或 exit 137 需要用内核或容器终止记录确认，可能根本没有 JVM 异常栈。

Full GC、Pause Full、GC overhead limit exceeded 说明停顿或回收效率异常，需要对照使用的收集器、选择的阶段与 GC 前后占用。长时间 BLOCKED、死锁摘要 Found one Java-level deadlock、WAITING 状态是另一条证据链。WAITING 可能只是线程池正常等待任务。把 JVM 日志、探针、容器终止原因按同一时窗排列，避免把堆外压力、回收停顿和应用锁当成一个问题。

## 2. 排查决策树与分步只读取证

从出错实例的 PID、JDK、容器内存限额和启动时间开始。下列 Java 诊断要求同一用户或已授权的 Attach 权限。堆信息与线程转储也有观察开销，选择异常单副本，在已确认的资源余量下间隔采样，避免开启长时间全量诊断。

```bash
ps -p "$PID" -o pid,etime,rss,nlwp,comm
grep -E 'VmRSS|VmSize|Threads' "/proc/$PID/status"
cat "$CGROUP_DIR/memory.current" "$CGROUP_DIR/memory.max" "$CGROUP_DIR/memory.events"
jcmd "$PID" GC.heap_info
jcmd "$PID" Thread.print -l
jcmd "$PID" VM.native_memory summary
journalctl -u "$UNIT" --since "$SINCE" --until "$UNTIL" --no-pager -n 250
```

第一条分支看 GC 日志中同负载下的 GC 后堆占用。若跨多个回收周期持续上升且与请求吞吐无关，检查长期引用、无界缓存、队列和批处理对象。若回收后能够降回基线，只在峰值快速分配时升高，优先识别分配速率、对象体量和并发峰值。GC 记录要区分已用堆、已提交堆、最大堆和暂停时间。

第二条分支看堆与 RSS 是否背离。RSS 接近 cgroup 限额而堆明显有余量时，查直接缓冲、线程栈、映射文件、JNI 与容器内其他进程。NMT 只有 JVM 已启用时才能提供相应视图，且无法归类所有外部本地分配。线程创建失败同时采 pids.current 和 pids.max，核对进程或用户限制与物理内存。cgroup 取正确目标，v1 改用对应的 memory 与 pids 控制器文件。

第三条分支看线程转储。等待者与持有者对同一锁有相互依赖时检查锁顺序。重复快照里同一批业务线程长期等待下游连接时，转查线程或连接池队列。若 CPU 高而线程多为 RUNNABLE，结合现有 CPU 采样看热点，线程状态本身不构成死锁证据。

## 3. 核心指标与参数阈值对照表

区间须按收集器、流量与服务 SLA 核对。下列阈值仅帮助决定下一步取证。

| 指标或参数 | 正常参照 | 预警或异常起点 | 解释 |
| --- | --- | --- | --- |
| GC 后存活量 | 近似并发下在稳定区间 | 多个周期持续爬升且峰后回不去 | 查长期引用和队列容量 |
| 堆提交量与 RSS | 峰值在 进程或容器预算内 | 堆平稳但 RSS 逼近 memory.max | 查堆外、页缓存和同容器其他对象 |
| 暂停时长与频率 | 沿用该服务的延迟基线 | 全回收增长且时间碰到探针、请求超时 | 核对收集器与分配速率 |
| pids.current | 峰期低于配额并有余量 | 等于 pids.max 或随流量单调攀升 | 线程与进程资源可能耗尽 |
| monitor 等待 | 持锁者有进展，短时可消散 | 两次转储重复同一持有环 | 用锁标识和拥有者确认阻塞 |
| memory.events 的 oom_kill | 正常无增量 | 与实例退出同窗增长 | 支持 cgroup 内存终止 |

## 4. 典型日志样本与解读

以下为模拟脱敏两组时间序列。记录代表不同故障分支。

```text
09:12:07.441Z [info][gc] GC(71) Pause Full (G1 Compaction Pause) 1996M->1932M(2048M) 287.3ms
09:12:10.825Z java.lang.OutOfMemoryError: Java heap space
09:13:28.051Z instance=demo-b heap_used_mib=790 rss_mib=1989 memory_limit_mib=2048
09:13:31.208Z instance=demo-b reason=OOMKilled exit_code=137 oom_kill_delta=1
```

第一行回收前 1996M，回收后仍有 1932M，与紧接的堆分配失败对应，应回查早期趋势和长期对象引用。后两行属于另一实例。低堆占用配合高 RSS 和 cgroup 杀进程说明先查容器总体用量，不能把第一实例的堆调整套用给它。若同窗还有死锁摘要，保留两个证据集及各自 PID。

## 5. 常见误判反例与止血红线

扩大 Xmx 会挤占直接缓冲、线程栈和本地库的空间；整体 RSS 已触顶时反而更易被平台终止。不要在线上高压节点触发 GC.run 或无审批做完整 heap dump。转储可能暂停进程、写满磁盘并包含用户数据。线程转储应控制次数和范围，避免用持续信号或无限轮询加重故障。

看到大量 WAITING 或 TIMED_WAITING 时先区分空闲队列等待、连接等待和锁环。全量重启会丢失现场线程及内存证据，也会带来请求迁移和新连接挤压。控制单副本流量并保留同窗数据，按已确认原因止血。禁止仅用一次 GC 成功把内存泄漏标为已解除。

## 6. 根治方案与恢复验收标准

记录原始堆上限、进程和容器内存预算、收集器、线程池与上一构建。分别修复无界对象持有、关闭堆外资源、限制线程增长或统一加锁顺序。变更前保留可回滚的 JDK 参数和版本，单副本按旧流量档位对照。留出容器堆外安全余量再调整堆。

同负载比较至少多个 GC 周期，GC 后存活量趋稳，暂停与接口 P99 回落，cgroup oom_kill 无新增。连接与线程能在峰后稳定回收，重复线程快照没有持久锁环。若堆改善却 RSS 更接近限额，或经恢复窗口仍出现异常暂停，撤回实验参数、复核真正增长的资源类别。 [Oracle JDK 诊断工具](https://docs.oracle.com/en/java/javase/21/troubleshoot/diagnostic-tools.html)
