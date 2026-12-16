# 级联故障：新版本缺配置启动退出，网关出现 502

核对日期 2026-12-09。适用 Kubernetes 1.30+ Deployment 与 Nginx HTTP 反向代理，应用日志以实际启动框架为准。

## 1. 现象指纹与精确错误码

更新后新 ReplicaSet 的容器报 `Missing required setting` 并快速退出，重启次数持续增加，等待原因可能转为 `CrashLoopBackOff`。若旧副本仍可接流量，故障可能仅限灰度。网关连到仍被路由的错误端点或无监听端口时可返回 502 `connection refused`。某些控制器在无可用端点时返回 503，状态与控制器实现有关。以新旧副本、就绪端点和入口报错时间验证这条链路。 [Kubernetes Pod 生命周期](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/)

## 2. 排查决策树与分步只读取证

1. 先对齐发布修订、镜像摘要、Pod UID、容器退出时间、EndpointSlice 状态和入口请求 ID。收集前一容器日志与 Pod 事件，防止再次重启后线索被覆盖。若容器尚未启动且事件指向 ConfigMap 或 Secret 键，走引用检查。进程主动退出则读启动校验报错。若有探针失败或 `OOMKilled`，按对应事件调查。
2. 比较新旧模板的镜像、配置资源名称、版本和键名。下面仅输出 ConfigMap 键名。Secret 通过变更清单核对引用和键，Pod 明细只留在受控终端。 [Kubernetes ConfigMap 使用方式](https://kubernetes.io/docs/concepts/configuration/configmap/)

```bash
kubectl -n "$NS" rollout history deploy/"$DEPLOY"
kubectl -n "$NS" describe pod "$POD"
kubectl -n "$NS" logs "$POD" -c "$APP" --previous --timestamps --tail=80
kubectl -n "$NS" get endpointslice -l "kubernetes.io/service-name=$SVC" \
  -o custom-columns='SLICE:.metadata.name,PODS:.endpoints[*].targetRef.name,READY:.endpoints[*].conditions.ready'
kubectl -n "$NS" get configmap "$CONFIG_MAP" \
  -o go-template='{{range $key, $value := .data}}{{println $key}}{{end}}'
```

将 Pod 内失败时间与 `proxy_pass` 目标对照。新旧 Pod 都 Ready 但某些连接被拒时，核对 Service `targetPort`、网关地址缓存和应用监听。别将并发出现的启动错误直接归因到每个 502。 [Kubernetes 读取前一容器日志](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_logs/)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与触发条件 | 判读 |
| --- | --- | --- |
| 启动时长与退出 | 同镜像平时 10～20s Ready，故障 <1s 退出码 1 | 读应用首个配置错误及退出来源 |
| `restartCount` 与新 Pod Ready | 灰度 2 副本稳定无重启，故障计数从 0 到 4 且 0/2 Ready | 阻止扩大灰度，保留故障实例的日志 |
| 服务就绪端点 | 高峰需至少 4 个经验证的端点 | 确认旧副本容量、端点摘除与入口一致 |
| 发布进度 | 示例 `progressDeadlineSeconds=600` | `ProgressDeadlineExceeded` 是异常报告，控制器不会仅凭它自动回滚 |

示例容量和时长需按该服务历史和流量校准。就绪探针控制接流量，启动探针可给慢启动预留时间。 [Kubernetes Deployment 回退及进度](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#rolling-back-a-deployment)

## 4. 典型日志样本与解读

```text
2026-12-09T08:00:03Z pod=orders-v42-demo level=ERROR startup: missing required setting ORDER_RULESET
2026-12-09T08:00:04Z pod=orders-v42-demo lastState=Terminated reason=Error exitCode=1
2026-12-09T08:00:07Z level=error rid=req-42 status=502 upstream=192.0.2.24:8080 connect_error=ECONNREFUSED
2026-12-09T08:00:10Z deployment=orders revision=42 ready=0/2
```

脱敏样本中配置校验先于入口错误。核对故障端点 `192.0.2.24` 当时确属该副本，并查入口为何仍持有该地址。无匹配时按两条并发故障分别排查。

## 5. 常见误判反例与止血红线

- `CrashLoopBackOff` 是重启退避表现，具体原因从前次退出状态和日志找。删 Pod、修改探针窗口或调大 Nginx 超时无法补上缺失配置，还可能丢失取证线索。
- 先暂停灰度并确认旧副本能扛流量。经审批回退已知健康的镜像及其配套配置修订。回滚 Deployment 只恢复 Pod 模板，原地更新的同名 ConfigMap 或 Secret 可能仍是故障内容。不要临时填入猜测值或泄露密钥。

## 6. 根治方案与恢复验收标准

以版本化配置引用绑定镜像，在发布前校验必填项和启动。灰度必须同时通过就绪、真实只读接口与端点路由检查。回滚前保存故障修订、退出原因及缺键名。回滚后以 2 个新 Pod 按样例窗口 20s 内 Ready、服务达到原端点容量、重启计数 15 分钟无增量，再从原网关重跑只读路由确认无新增同类 502。若修复发布再次失败，恢复整套已验镜像与配置并重验受影响路由。 [Kubernetes 探针](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
