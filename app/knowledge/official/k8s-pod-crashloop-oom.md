# Kubernetes：Pod CrashLoopBackOff、OOMKilled 与镜像拉取失败排查

## 1. 现象指纹与精确错误码

`CrashLoopBackOff` 是容器反复结束后 kubelet 暂缓重启的状态。定位时看目标容器的 `Last State`、`Reason`、`Exit Code` 与重启次数。`OOMKilled` 常伴随 `Exit Code: 137`，137 单独出现需查外部强杀与节点事件。`ErrImagePull` 或 `ImagePullBackOff` 说明镜像拉取有问题，容器可能还没有应用日志。Pod `Evicted` 则按节点资源压力排查。[Pod 生命周期](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/) [镜像拉取](https://kubernetes.io/docs/concepts/containers/images/)

## 2. 排查决策树与分步只读取证

1. 固定集群、命名空间、Pod UID 与容器名。`describe` 区分 init 容器、主容器与 sidecar。先保存 `Events` 和失败容器的 `--previous` 日志，再取当前容器日志以对齐退出时间。取不到上一个实例时，核对是否从未启动、Pod 已被替换或旧日志已不可用。[Pod 排查](https://kubernetes.io/docs/tasks/debug/debug-application/debug-pods/) [kubectl logs](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_logs/)
2. 若是镜像失败，按 Events 中的 `manifest unknown`、`unauthorized` 或超时分支查标签、`imagePullSecrets` 和节点到仓库的网络。核对同命名空间 Secret 的引用及有效期，避免导出内容。
3. 若为 `OOMKilled`，核对容器内存 limit、峰值、应用堆和并发，结合 Node 事件分清容器超限和节点压力。退出 1 或 2 时找首个配置、挂载或依赖错误。有 `Unhealthy` 与 `Killing` 时检查 startup 或 liveness 是否触发重启；仅 readiness 失败则跟踪摘流和依赖。[容器资源限制](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/) [探针机制](https://kubernetes.io/docs/concepts/workloads/pods/probes/)

```bash
ns=example-ns
pod=api-example-abc
container=api
kubectl config current-context
kubectl get pod "$pod" -n "$ns" -o wide
kubectl describe pod "$pod" -n "$ns"
kubectl logs "$pod" -n "$ns" -c "$container" --previous --timestamps --tail=150
kubectl logs "$pod" -n "$ns" -c "$container" --timestamps --tail=80
kubectl top pod "$pod" -n "$ns" --containers
```

`top` 依赖指标 API，记录采样时刻。导出前剔除明文环境变量、仓库凭据及含秘密的启动参数。

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 参考口径 | 判读 |
| --- | --- | --- |
| 容器重启退避 | 常规规则为 10、20、40 秒递增，封顶 300 秒 | 同一个 Pod UID 内计数，稳定运行 10 分钟后重置退避 |
| 镜像拉取退避 | 上限 300 秒 | 查 Events 的镜像原因，等待重试无法修复错误标签 |
| 内存 limit／峰值 | 峰值达配额 85% 可作起始经验预警 | `top` 瞬时样本可能漏掉峰值，结合节点压力与 `OOMKilled` |
| 启动探针窗口 | 按 `initialDelaySeconds`、`periodSeconds`、`failureThreshold` 估算 | 以实际镜像、依赖和卷的冷启动为基线，另看单次超时 |
| Ready／重启增量 | 期望容器都 Ready，例如单容器 1/1 | 过原来会失败的窗口，重启计数应保持稳定 |

## 4. 典型日志样本与解读

```text
01:33:07Z app=api-example source=previous batch_size=128 stage=cache_warmup
01:33:08Z pod=api-example-abc container=api Last State: Terminated Reason: OOMKilled Exit Code: 137
01:33:09Z Warning BackOff pod=api-example-abc Back-off restarting failed container api
01:37:24Z Warning Failed pod=job-example-xyz Failed to pull image registry.example.invalid/team/worker:example: manifest unknown
```

上面为两组脱敏样例。`Last State` 记录上一次终止，`BackOff` 是重试调度结果。`batch_size` 与 `stage` 可关联冷启动内存曲线。另一 Pod 的 `manifest unknown` 则应向镜像构建记录核对标签。

## 5. 常见误判反例与止血红线

- 容器 `Running` 而 Pod `Ready=0/1` 时检查探针和依赖，扩大内存无法处理错填的端口或路径。
- SIGKILL 前应用未必来得及写错误，正常的最后一行仍需与退出原因和资源采样关联。
- 取证前暂缓反复删 Pod。未查明增长来源时避免无上限调内存；临时缓压优先限制目标任务并行且保留健康副本。

## 6. 根治方案与恢复验收标准

在原控制器修复镜像摘要、配置挂载、探针预算或经验证的内存设置，先灰度单副本并保留原 YAML。若没有历史峰值，用同镜像和并发测一次冷启动及稳定段；加配额时同时核对节点可调度容量。回滚按上一版镜像、探针和资源参数恢复。

从完整冷启动到原负载窗口核对 Ready、重启增量、Events 及同一业务路径。复测达到预期状态码与延迟，无新增 `CrashLoopBackOff`、`OOMKilled` 或拉取失败。记录 Pod UID 与采样窗口。
