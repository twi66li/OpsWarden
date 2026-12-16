# Node.js：堆内存溢出（Heap OOM）与事件循环阻塞排查

## 1. 现象指纹与精确错误码

FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory 指向 V8 的堆分配失败。容器 ExitCode 137 或 OOMKilled 应核对外部内存限制及事件，可能来不及产生 V8 报错。进程的 heapUsed 只统计 JS 堆，RSS 还包含代码、C++ 对象与 Buffer 内存等，external 或 arrayBuffers 与 heapUsed 的方向可能不同。

若内存曲线有余量，但 API P99、WebSocket 心跳或定时器一起延迟，检查事件循环阻塞。已有 perf_hooks 监控的 monitorEventLoopDelay 统计的是纳秒，需要在看毫秒仪表盘前正确转换。eventLoopUtilization 反映环路活跃时间比例，包括被长同步调用占住的时间，不能直接当作 CPU 利用率。将实例 PID、构建版本和入口流量放到同一时间轴。

## 2. 排查决策树与分步只读取证

先从已有监控读 heapUsed、heapTotal、RSS、external、arrayBuffers、GC 时间、事件循环延迟与 CPU，然后选一个异常进程查进程和容器量。命令里的变量定位授权工程或容器，日志仅采同一时段。

```bash
ps -p "$PID" -o pid,etime,rss,nlwp,pcpu,comm
grep -E 'VmRSS|VmHWM|Threads' "/proc/$PID/status"
cat "$CGROUP_DIR/memory.current" "$CGROUP_DIR/memory.events"
docker inspect --format '{{.State.OOMKilled}} {{.State.ExitCode}} {{.RestartCount}}' "$CONTAINER"
node --version
journalctl -u "$UNIT" --since "$SINCE" --until "$UNTIL" --no-pager -n 200
```

若 full GC 后 heapUsed 的低谷持续抬高，查看长期引用、缓存过期、连接监听器、异步任务闭包和未完成的定时器。用相近请求并发比对释放前后的低水位。若 RSS 增长而 heapUsed 稳定，同步追 external、arrayBuffers、worker 线程、流式缓冲与容器其他进程。不能因 JS 堆未满就宣称容器有足够可用内存。

若 lag 与 CPU 负载一起变坏，回看是否新增同步 JSON 序列化、压缩加密、正则处理、同步文件读写或大批循环；应用 CPU 不高但 ELU 升高也要找同步阻塞和 I/O 等待。若 lag 正常而某个下游请求变慢，转查该依赖的池等待、连接与读取时间。必要时从隔离样本或已有低开销监控定位热点，生产全量 heap snapshot 往往会停顿并临时占用额外内存。

## 3. 核心指标与参数阈值对照表

根据 Node.js 版本、容器预算、负载和延迟目标设阈值。直方图和累计计数先统一计量单位和时间窗。

| 指标或参数 | 正常参照 | 预警或异常起点 | 解释 |
| --- | --- | --- | --- |
| heapUsed GC 后低谷 | 同流量下稳定波动 | 多个回收周期不可逆上涨 | 查看持有对象和无界缓存 |
| RSS 与 cgroup memory.max | 有原生分配与缓冲余量 | 长时间逼近限额，并出现 oom 计数 | 直接关系容器终止 |
| external 与 arrayBuffers | 随传输完成可下降 | 堆平稳但外部缓冲不断积压 | 查看大文件或流背压及引用 |
| Event loop lag P99 | 接近采样分辨率及常态基线 | 高于基线数倍，吃掉心跳或请求预算 | 区分事件循环受阻与单下游变慢 |
| ELU 与 CPU | 随负载回落 | ELU 接近饱和且 P99 同窗抬升 | CPU 热点或阻塞，需结合线程状态 |
| GC 暂停与进程退出 | 峰值可回收并不触发 OOM | 连续老生代回收或 OOMKilled 增量 | 按堆与容器两条证据检查 |

## 4. 典型日志样本与解读

以下是模拟脱敏记录。毫秒已在监控出口统一换算。

```text
11:03:51.382Z pid=602 heap_used_mib=1370 rss_mib=1760 loop_lag_p99_ms=12
11:04:09.538Z pid=602 gc=major heap_after_mib=1412 pause_ms=153
11:04:22.115Z pid=602 FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory
11:07:18.008Z pid=631 heap_used_mib=510 loop_lag_p99_ms=390 elu=0.98 route=export-summary
```

前三行才构成堆耗尽线索，仍需更长窗口验证持有增长。另一个进程的高 lag 和高 ELU 独立出现，结合该路由的计算量和请求日志才好定位。聚合整服务的平均值会掩盖单进程口径。若容器记录 OOMKilled 而应用没有最后一行，则应查 cgroup 配额，而非按 JS 堆上限处理。

## 5. 常见误判反例与止血红线

把 --max-old-space-size 直接调到容器限额附近会挤掉堆外、线程与底层库的安全余量。提高副本数会改变流量和共享依赖负担，处理不了每实例泄漏。不要在已经接近内存上限的生产进程作完整快照或用信号临时开启它，需考虑瞬时内存放大、暂停、磁盘与敏感数据。

将所有同步代码改成 Promise 包装仍会在同一事件循环执行，阻塞不会自然消失。出现长时间滞留时，也避免仅靠重启反复恢复暂时可用，要保留 GC 低谷、外部缓冲和单路由耗时。通过流量切分控制异常请求范围，避免重试加倍。

## 6. 根治方案与恢复验收标准

记录原始老生代限制、容器预算、缓存容量、并发与上一可用版本。缓存设置明确上限及释放时机，流用背压并处理 close、error、取消；重计算移到受配额限制的 Worker 或后台。检查 Node.js Worker 也消耗进程总 RSS，调整前做同负载对照。小流量验证后逐步放量，保留原开关和构建可回退。

复测在正常峰值和峰后观察多个老生代回收周期，heapUsed 低谷与 RSS 回稳，无 OOMKilled 新增；同时确认 lag、P95 和心跳回到已知范围。流式中断、大输入、慢消费者纳入回归，检查缓存容量及资源完整回收。若修改仅使 OOM 推迟、低谷仍不断抬升，收小验证范围并恢复上一可用版本。 [Node.js 性能监控](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions) · [Node.js 内存快照注意事项](https://nodejs.org/en/learn/diagnostics/memory/using-heap-snapshot)
