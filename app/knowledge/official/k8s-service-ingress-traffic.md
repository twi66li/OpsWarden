# Kubernetes：Service / Ingress 访问不通与探针失败排查

## 1. 现象指纹与精确错误码

通过 Service 或 Ingress 收到 503、502 或超时时，记录 Host、路径、协议、来源和 UTC 时间。503 可能由应用返回，也可能由 Controller 在没有可用上游时返回；502 常关联上游建连或协议失败，含义以实际日志为准。`Endpoints: <none>` 时核对选择器、Pod 就绪和 EndpointSlice。旧 `Endpoints` 可作对照，数据面以实际实现为准。[调试 Service](https://kubernetes.io/docs/tasks/debug/debug-application/debug-service/) [EndpointSlice](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/)

## 2. 排查决策树与分步只读取证

1. 按 Service `selector` 找 Pod，核对标签、`Ready`、探针事件、实际监听端口与协议。EndpointSlice 的 `ports[].port` 与地址给出后端入口。切片缺预期地址时查选择器；地址存在但 `conditions.ready=false` 时查就绪失败与终止状态。`publishNotReadyAddresses=true` 时另查真实就绪。
2. 从原调用方所在网络位置，按 Pod IP 加目标端口、Service DNS 加 Service port 顺序做授权健康 GET。Pod 直连成功而 Service 失败时，查 DNS 是否指向预期 ClusterIP、目标端口、数据面和两端 NetworkPolicy。命名 `targetPort` 要能对应 Pod 中的端口名。容器端口声明也需和实际监听核对。
3. Service 正常而 Ingress 失败时核对 IngressClass、Controller、Host、path/pathType、Service port 和 TLS。用原 Host 复测，并对齐 Controller 同秒的上游地址、状态与时延。落入默认后端时查规则匹配；已到正确上游时核对协议和路径改写。[Ingress 规则](https://kubernetes.io/docs/concepts/services-networking/ingress/) [NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/)

```bash
ns=example-ns
svc=api-example
ing=entry-example
kubectl get svc,endpoints,ingress -n "$ns"
kubectl describe svc "$svc" -n "$ns"
kubectl get endpointslices -n "$ns" -l "kubernetes.io/service-name=$svc" -o yaml
kubectl get pods -n "$ns" -l 'app=api-example' --show-labels
kubectl describe ingress "$ing" -n "$ns"
# 在已获授权的调用方网络内从实际健康地址取证
curl -sS --connect-timeout 2 --max-time 4 "http://$svc.$ns.svc:80/ready"
```

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 参考口径 | 判断条件 |
| --- | --- | --- |
| Ready Endpoint 数 | 按该 Service 期望就绪副本核对 | 为 0 且无意停服时查选择器、探针与发布状态 |
| `port`／`targetPort` | Ingress 引用 Service port，后端使用实际 Pod 端口 | 名称与数字对照清单及 EndpointSlice |
| `readinessProbe` 预算 | 取实际探针超时、失败次数和应用冷启动基线 | 探针失败可摘流，查真实响应和 Events |
| 连接／响应超时 | 2/4 秒是样例取证预算 | 分 DNS、连接、TLS、读响应阶段判读 |
| 502／503 比例 | 比较同 Host、路径和负载的基线 | 将响应来源与被选上游关联 |

## 4. 典型日志样本与解读

```text
2026-12-09T05:03:20Z kubelet pod=api-example-abc event=Unhealthy Readiness probe failed: HTTP probe failed with statuscode: 503
05:03:21Z endpointslice svc=api-example address=192.0.2.21 port=8080 ready=false serving=false
05:03:24Z ingress-controller req=req-example-24 host=api.example.invalid path=/orders status=503 upstream_status=- detail="no ready endpoints"
```

脱敏样例中，第一行的 `Unhealthy` 对应就绪检查收到 503，需查 `/ready` 依赖和启动进度。第二行的切片已有地址，但 `ready=false`，进一步对照 `terminating` 与 Pod 条件。入口记录 `upstream_status=-`，请求未收到上游 HTTP 状态，与样例控制器的无可用后端记录一致。

## 5. 常见误判反例与止血红线

- 直测 Pod 返回 200 时仍需从原请求所在网络走 Service 和入口。对照探针与业务的实际端口、路径以及 Host。
- 偶发失败时逐一关联被选 Endpoint 与节点，避免一次 200 掩盖部分坏副本。多端口 Service 应按目标端口逐项看切片。
- 避免关闭 readiness 或放开全局 NetworkPolicy 来恢复表面访问。只修复有证据的标签、端口及路由，并保留原 YAML。

## 6. 根治方案与恢复验收标准

修复范围限定在已证实的 Selector、监听端口、探针或 Ingress 规则。保持健康副本可用，灰度中核对 Service、Controller 与 Pod 三者关联。新设置无后端或增加错误路由时，回滚对应标签、探针、端口或规则，再读 EndpointSlice。

在原调用方网络和真实入口复测，确认切片地址、端口和预期就绪副本一致。用原 Host、路径核对上游和响应。覆盖一个滚动替换或业务峰值，统计超时、错误状态与延迟，确认恢复到正常基线。
