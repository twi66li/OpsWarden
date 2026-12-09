# 级联故障：容器 OOMKilled 后流量转移引发更多副本过载

核对日期 2026-12-09。适用 Kubernetes 1.30+ 与 Linux cgroup v2 容器。

## 1. 现象指纹与精确错误码

首个容器 `lastState.terminated.reason=OOMKilled`，通常伴随退出码 137。就绪端点减少后，近似不变的入口流量被更少副本承接，幸存者的并发、内存和排队上升，再出现 OOM 或 502/503/504。要证明级联，记录首个 OOM 与各副本每秒请求、工作内存和端点数量的先后顺序。退出码 137 也可能来自其他 SIGKILL。Pod `Evicted` 伴随节点 `MemoryPressure` 要按节点驱逐分支核对。 [Kubernetes 容器资源管理](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/#troubleshooting)

## 2. 排查决策树与分步只读取证

1. 采集失败容器、Pod UID、上次退出、节点和请求轨迹。先区分容器 limit、节点全局 OOM、内存驱逐和人为终止。cgroup v2 比较 `memory.current`、`memory.max`、`memory.events.local` 与 `memory.stat`，结合内核记录定位。容器重建后路径、计数可能变化。`oom_kill` 计数含任何类型的 OOM killer 杀死本组进程，配合 `max`、`oom` 及节点事件区分来源。 [Linux cgroup v2 内存控制器](https://docs.kernel.org/admin-guide/cgroup-v2.html)
2. 对比端点变动前后相同路由每个副本的 RPS、在途请求与内存，检查 LB 是否均匀、重试是否放大。若端点尚未减少就有多副本内存持续上涨，先定位发布引入的泄漏、批量请求或依赖反压。若全节点有压力，查同节点其他工作负载与可分配容量。 [Kubernetes 节点压力驱逐](https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/)

```bash
kubectl -n "$NS" describe pod "$POD"
kubectl -n "$NS" logs "$POD" -c "$APP" --previous --timestamps --tail=80
kubectl -n "$NS" get endpointslice -l "kubernetes.io/service-name=$SVC" \
  -o custom-columns='PODS:.endpoints[*].targetRef.name,READY:.endpoints[*].conditions.ready'
kubectl -n "$NS" top pod -l "$POD_SELECTOR" --containers
# 采用批准的节点终端和已确认的容器 cgroup 路径
cat "$CGROUP/memory.current" "$CGROUP/memory.max" "$CGROUP/memory.events.local" "$CGROUP/memory.stat"
journalctl -k --since '-15 min' --no-pager -n 100
```

如没有 Metrics API 或历史 cgroup，取平台已有每 Pod 时序和 Kubelet 事件。`kubectl top` 是近期采样，单次低读数可发生在重启后，不能推翻峰值。

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与触发条件 | 判读 |
| --- | --- | --- |
| 容器 `memory.max` | 512MiB，健康 p95 320MiB | 接近限制且 `oom`/`oom_kill` 增长时查内存构成 |
| 就绪端点与每副本 RPS | 6 个各约 200r/s，跌到 3 个各约 400r/s | 按真实流量分布核对，包含重试但区分用户 RPS |
| 在途请求与健康容量 | 示例 p95 每副本 30 升至 75，压测稳定上界 50 | 优先做预算内限流和有余量的容量补充 |
| 恢复观察窗 | 示例 30 分钟、覆盖一次同类高峰 | 新增 OOM 为 0 且幸存者内存回落 |

阈值取自本服务的历史与压测，容器限制、节点余量和应用缓冲应分别观测。

## 4. 典型日志样本与解读

```text
2026-12-09T11:10:01Z kube pod=api-demo-1 container=web reason=OOMKilled exit=137
2026-12-09T11:10:03Z cgroup path=demo-web memory.max=536870912 oom_delta=1 oom_kill_delta=1
2026-12-09T11:11:10Z service=api-demo ready_endpoints=3 ingress_rps=1201
2026-12-09T11:11:12Z pod=api-demo-2 rps=398 inflight=72 memory_current_mib=501
```

这是脱敏样本。结合故障前 6 个端点和幸存者接近 512MiB 的轨迹，再看第二个容器是否也 OOM。若节点同期全局回收，内核 cgroup 归属比仅看退出码更关键。

## 5. 常见误判反例与止血红线

- 全量重启会暂时移除更多端点，扩大单副本负载。不要直接删内存上限或将新副本堆到已紧张节点。先通过业务限流、关闭高内存可选入口或恢复已知健康发布保护在线副本。
- 处理端点时保留最小可用容量，逐个校验新增端点可接真实请求。就绪错误或摘流滞后应单独修复，收敛超时重试。 [Kubernetes 端点终止与摘流](https://kubernetes.io/docs/tutorials/services/pods-and-endpoint-termination-flow/)

## 6. 根治方案与恢复验收标准

修复单请求内存、长期增长或队列无限缓冲，用真实负载校准 limits、requests、单 Pod 并发与跨节点容量并保留故障余量。先用隔离环境运行掉一个端点的演练，确认其余副本稳定。灰度若新增 OOM、端点再次下降或内存 p95 失控，恢复已记录的上一版应用与配额。示例恢复至至少 6 个就绪端点并观察 30 分钟，原接口成功、按副本内存 p95 回到约 320MiB、无新增 OOM、网关错误回到基线，再逐档放开临时限流。
