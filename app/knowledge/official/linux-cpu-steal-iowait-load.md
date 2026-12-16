# Linux：CPU steal、iowait 与系统负载升高排查

## 1. 现象指纹与精确错误码

接口 p95 与 `load average` 同升时，记录故障窗口和实际可用 CPU。Linux load 包含可运行和不可中断等待的任务。虚拟机 `%steal` 表示 vCPU 被迫等待宿主调度的时间。`%iowait` 是 I/O 等待相关的 CPU 记账，在多核等情况有局限。应用报 `context deadline exceeded` 或网关 504 时，按运行队列、阻塞队列和配额证据归因。[Linux proc 统计](https://docs.kernel.org/filesystems/proc.html) [loadavg 口径](https://man7.org/linux/man-pages/man5/proc_loadavg.5.html)

## 2. 排查决策树与分步只读取证

1. 对齐 UTC、业务 p95 和同负载的健康窗口。取数个 1 秒样本，`vmstat` 首行多数统计为开机以来平均值，使用后续间隔行。`r` 为可运行，`b` 为等待 I/O 完成。`mpstat` 查是单核还是所有 CPU 的 `%usr`、`%sys` 或 `%steal` 上升。
2. `r` 持续超过可用 CPU 且用户态或内核态忙时，用 `pidstat` 查进程。若节点总体空闲而容器有 CPU 压力，检查目标 cgroup v2 的 `cpu.max` 与 `cpu.stat`，比较两次采样的 `nr_throttled` 和 `throttled_usec` 增量。父级限制和有效 CPU 集合可继续收紧容量。[cgroup v2 CPU 配额](https://docs.kernel.org/admin-guide/cgroup-v2.html)
3. `b`、D 状态或 I/O 压力升高时，用 `iostat` 区分 I/O 等待、队列和吞吐，并核对设备是否承载故障路径。主要变化是 VM 的 `%steal` 时，对比同规格健康实例及宿主调度数据。孤立的 `%steal` 尖峰需按业务窗口确认影响。[PSI](https://docs.kernel.org/accounting/psi.html) [iostat](https://man7.org/linux/man-pages/man1/iostat.1.html)

```bash
pid=12345
date -u +%FT%TZ
nproc
cat /proc/loadavg /proc/pressure/cpu /proc/pressure/io
vmstat 1 6
mpstat -P ALL 1 5
iostat -xy 1 5
pidstat -u -d -p "$pid" 1 5
cat "/proc/$pid/cgroup"
# 用上行定位实际 cgroup v2 目录，替换下面的占位路径
cgroup_dir=/sys/fs/cgroup/example.slice/example.service
cat "$cgroup_dir"/{cpu.max,cpu.stat,cpuset.cpus.effective}
```

`mpstat`、`iostat`、`pidstat` 来自 sysstat，按怀疑方向选择。跨指标用相邻采样或既有监控的相同时间窗。没有 `/proc/pressure` 时核对内核配置。[sysstat](https://sysstat.github.io/) [vmstat 采样](https://manpages.debian.org/bookworm/procps/vmstat.8.en.html)

## 3. 核心指标与参数阈值对照表

| 指标 | 参考口径 | 判读 |
| --- | --- | --- |
| load1／可用 CPU | 大于 1 可作经验触发 | 接着查 `r/b`、I/O PSI 及配额，load 含不可中断等待 |
| `%steal` | 同规格实例作基线，持续 5% 可触发复核 | 对照业务波动与 guest CPU 消耗，确认 VM 是否受到竞争 |
| `await`／`aqu-sz` | 同设备及负载作基线 | `await` 含排队和服务时长，SSD/RAID 的 `%util` 须结合其他指标 |
| PSI `some avg10` | 近 10 秒至少有任务被该资源阻塞的时间比例 | CPU 和 I/O 分开比对，关注相对基线多窗口持续升高 |
| `cpu.max`／`nr_throttled` | quota/period 为名义配额，`max` 表示本层无限制 | 结合父级、有效核、节流增量及同段业务延迟 |

## 4. 典型日志样本与解读

```text
09:10:16Z host=vm-example cpu_count=4 load1=6.2 r=7 b=0 usr=31 sys=9 wa=0 st=21
09:10:17Z host=vm-example cpu some avg10=12.40 io some avg10=0.00
09:10:18Z api=api-example p95_ms=740 baseline_p95_ms=95
```

脱敏样例中 `r=7` 超过 4 个 CPU，`st=21` 表示样本里约 21% 的 vCPU 时间未分配给 guest。`b=0` 与 `io some avg10=0.00` 在本窗口不支持持续 I/O 堵塞。业务 p95 与 CPU 压力同升，接着和其他 VM 对比，并核对 cgroup 节流增量。

## 5. 常见误判反例与止血红线

- `%iowait` 高时确认受影响任务和设备。高 load 而 `%usr` 低时也要排查 D 状态增加。
- 节点整体空闲时仍可能有一核满负载或目标 cgroup 已达配额，应取实际运行范围的指标。
- 避免随意重启整机、清缓存或解除全部 CPU 限制。紧急降并发先限定目标任务，保留健康副本。

## 6. 根治方案与恢复验收标准

CPU 热点定位到进程和请求后，修复该热点或限制对应任务并行。I/O 根因先安排重写入任务错峰或改善受压设备容量。若持续 steal 已证实，先把小部分流量转到健康实例，比较同负载结果。保留原配额、并发和流量权重用于回滚。

按原请求与并发复测 p95、错误率和归因指标，记录 load、队列、PSI 和配额节流增量。覆盖一次原故障峰值，确认延迟与关键指标恢复基线且目标任务产出完整。
