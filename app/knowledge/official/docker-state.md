# Docker：容器退出、重启和内存异常

## 1. 现象指纹与精确错误码

`docker ps -a` 显示 `Exited`、`Restarting` 或 `Dead` 时，按完整 ID 记录状态。`Status=running` 表示主进程存在，仍会因探针失败或依赖超时而不可用。`restarting` 时查上次退出与同时间日志。`ExitCode=137` 常见于 SIGKILL。用 `OOMKilled`、`oom` 事件及内核日志区分内存杀进程与外部强制停止。保留 `.State.Error` 中的失败信息。[容器状态读取](https://docs.docker.com/reference/cli/docker/container/inspect/) [Docker 事件类型](https://docs.docker.com/reference/cli/docker/system/events/)

## 2. 排查决策树与分步只读取证

1. 用 `docker inspect --format '{{json .State}}' "$ctr"` 核对状态，按 ID 对齐启停时间与重启策略。健康探针输出可能夹带敏感参数，外发仅用指定字段。
2. 有 `oom` 事件时，对齐退出时刻、内核 victim PID 或 cgroup。若容器的 cgroup v2 仍在，查 `memory.events` 中 `oom_kill` 增量、`memory.max` 与 `memory.current`。Docker CLI 内存用量会扣除部分缓存；配额排查另看 cgroup 峰值。[容器内存统计口径](https://docs.docker.com/reference/cli/docker/container/stats/) [cgroup v2 内存事件](https://docs.kernel.org/admin-guide/cgroup-v2.html)
3. 退出 1 或 2 时查首条启动报错、参数和挂载。退出 0 且本应持续服务时，核对包装脚本是否把真实进程放到后台。仅探针失败则分别验证探针和业务路径。

```bash
ctr=api-example
t0=2026-12-09T02:10:00Z
t1=2026-12-09T02:15:00Z
id=$(docker inspect --format '{{.Id}}' "$ctr")
docker inspect --format '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}} {{.State.StartedAt}} {{.State.FinishedAt}} {{.RestartCount}} {{.HostConfig.RestartPolicy.Name}} {{.HostConfig.Memory}}' "$id"
docker logs --timestamps --since "$t0" --until "$t1" --tail 160 "$id"
docker events --since "$t0" --until "$t1" --filter "container=$id"
docker stats --no-stream --format '{{.MemUsage}} {{.MemPerc}} {{.PIDs}}' "$id"
journalctl -k --utc --since '2026-12-09 02:10:00 UTC' --until '2026-12-09 02:15:00 UTC' --no-pager
```

## 3. 核心指标与参数阈值对照表

| 字段或指标 | 参考口径 | 判定用途 |
| --- | --- | --- |
| `ExitCode`／`OOMKilled` | 137 与 `true` 同时出现时核对同次退出 | 单独 137 仍要查 Docker `kill`、停止超时和内核事件 |
| `RestartCount` | 5 分钟内增加 ≥3 次可作为经验告警 | 用同一容器 ID 两次采样，发布重建后计数重新开始 |
| 重启间隔 | Docker 运行命令文档描述从 100 ms 退避，上限 1 分钟 | 健康检查与重启间隔各有配置；成功运行至少 10 秒后重置退避 |
| `HostConfig.Memory` | 正值为配置的字节上限，0 表示未设此硬限制 | 结合上层 cgroup 与宿主机容量，优先使用故障峰值和增量 |
| 内存峰值余量 | 初查可用峰值达配额 85% 作经验触发 | 压测后按实际流量、缓存及并行任务重设预警线 |

记录 `on-failure`、`always` 或 `unless-stopped` 配置与上层编排行为。[重启策略与退避](https://docs.docker.com/reference/cli/docker/container/run/)

## 4. 典型日志样本与解读

```text
02:12:09Z kernel: Memory cgroup out of memory: Killed process 12345 (api-example) anon-rss:482304kB
02:12:09Z docker event container=ctr-example action=oom
02:12:09Z docker event container=ctr-example action=die exitCode=137
02:12:10Z inspect container=ctr-example Status=restarting OOMKilled=true RestartCount=4
```

`anon-rss` 是受害进程的匿名常驻内存，不代表整个容器配额；应用仍需结合并发、堆大小和同 cgroup 的其他进程定位增长来源。`action=oom` 与 `die` 按同一 ID 和时刻关联，`RestartCount=4` 是累计值，必须另有基准采样才能计算这段时间增加几次。

## 5. 常见误判反例与止血红线

- 若 137 之前有 `kill signal=9` 且没有匹配 OOM 信号，追查停止链、安全超时或维护记录。主机日志缺失时保留待核实结论，并对照容器 ID 与启动时间。
- `unhealthy` 在独立 Engine 上应先查健康命令输出和实际请求。容器自动替换是否发生，还取决于外部编排。
- 保存退出前日志与事件后再考虑重启。内存紧张时避免同时重启整组实例或无上限扩大配额；放大单实例限额会压缩同宿主机的其他服务余量。

## 6. 根治方案与恢复验收标准

配置错误时在单副本恢复已知正常镜像摘要、入口参数或挂载，保留原部署清单。内存证据与并发峰值吻合时先减少目标实例的任务并行度或切走部分流量，待同负载测出堆、缓存和限额用量后调整。回滚使用原镜像和资源参数，且提前核对入口仍有足够健康副本。

复测原失败路径和空闲健康检查，达到部署的预期状态码与延迟；持续观察一个业务峰值，至少跨一次原重启间隔。记录同一 ID 的 `RestartCount`、内存和 OOM 事件增量，退出计数稳定、事件无新增并持续通过业务检查后结束。
