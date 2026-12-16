# 级联故障：CoreDNS 转发超时与 ndots:5 放大上游请求等待

核对日期 2026-12-09。适用 Kubernetes 1.30+、CoreDNS `forward` 插件及使用搜索域规则的 Pod 解析器。

## 1. 现象指纹与精确错误码

应用报 `getaddrinfo EAI_AGAIN` 或名称解析超时，HTTP 尚未建连时网关或客户端总预算已被消耗。Kubernetes Pod 常见 `ndots:5`，不带尾点且不足 5 个点的名字可能先按 `search` 逐级求解。A 和 AAAA 及重试进一步增加查询。若 CoreDNS 的 `forward` 到递归 DNS 本身超时，查询放大和等待叠加。`NXDOMAIN`（RCODE 3）表示名称不存在，`SERVFAIL`（2）表示解析失败，客户端完全收不到响应则需查传输路由。 [Kubernetes DNS 排查](https://kubernetes.io/docs/tasks/administer-cluster/dns-debugging-resolution/) · [Linux resolver 搜索规则](https://man7.org/linux/man-pages/man5/resolv.conf.5.html)

## 2. 排查决策树与分步只读取证

1. 在受影响 Pod 和健康对照各检查 `/etc/resolv.conf`，记录 DNS 地址、search 列表与 `ndots`。在获准的现有诊断环境或容器内使用已安装命令，控制查询次数。分别比较集群已知服务 FQDN、故障外部 FQDN 和应用实际名称。直接用 `dig` 验证指定 DNS 的路由，`getent` 用于对照 glibc/NSS。应用使用自带解析器时以真实客户端时序为准。
2. 集群内外都失败，先查 Service、EndpointSlice、Pod 与 UDP/TCP 53 路径。仅外部绝对名失败时查 Corefile 实际转发范围、每上游 RCODE、延迟与网络。绝对名快而应用名慢，则查搜索域和后缀扩展。DNS 查询快、HTTPS 仍慢时，按地址检查 TCP/TLS 与 HTTP 依赖。

```bash
kubectl -n "$NS" exec "$POD" -c "$APP" -- cat /etc/resolv.conf
kubectl -n kube-system get endpointslice -l kubernetes.io/service-name=kube-dns
kubectl -n kube-system get cm coredns -o jsonpath='{.data.Corefile}'
kubectl -n kube-system logs -l k8s-app=kube-dns --since=10m --tail=40 --prefix
# 在同一网络位置执行，域名变量填写无尾点的授权目标
dig @"$DNS_IP" "$CLUSTER_SERVICE_FQDN." A +time=1 +tries=1
dig @"$DNS_IP" "$UPSTREAM_FQDN." A +time=1 +tries=1
timeout 6 getent ahosts "$UPSTREAM_FQDN"
```

若 UDP 问询超时，单次 `dig +tcp` 验证同名，不默认认定故障是防火墙。经批准可从 CoreDNS 网络位置对配置中的递归地址取同名对照。 [CoreDNS forward 转发机制](https://coredns.io/plugins/forward/)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与触发条件 | 判读 |
| --- | --- | --- |
| Pod `options ndots` | `5` 与 3 个搜索域，`api.vendor.example` 有 2 个点 | 跟踪实际查询名，比较尾点用于绝对查询的控制组 |
| DNS p95 与 RCODE | 集群 <20ms、递归 <80ms，异常外部 p95 >1s | 按 DNS 上游地址拆分，别只看集群汇总 |
| `forward` 并发与时长 | 示例常态 <100 并发，实际 `max_concurrent=300` | 超限回 `REFUSED`，结合拒绝计数及上游延迟 |
| 应用 DNS 预算 | 例 1s，故障多次搜索后超预算 | 对齐客户端拨号前的解析阶段 |

阈值按故障时的 CoreDNS 版本和 SLO 设定。可用版本以 `coredns_proxy_request_duration_seconds` 按 `proxy_name="forward"`、`to`、`rcode` 观察。 [CoreDNS forward 指标](https://coredns.io/plugins/forward/#metrics)

## 4. 典型日志样本与解读

```text
2026-12-09T10:50:06Z [ERROR] plugin/errors: 2 api.vendor.example. A: read udp 192.0.2.53:53716->192.0.2.54:53: i/o timeout
2026-12-09T10:50:07Z app rid=dns-demo host=api.vendor.example dns_error=EAI_AGAIN dns_ms=1001 connect_attempts=0
probe cluster_service=NOERROR latency_ms=8 external_fqdn=timeout
```

脱敏样本中 Pod 能解析集群服务，外部绝对名也超时，所以已有递归转发故障证据。要认定 `ndots` 放大，还需查该 Pod 的实际搜索域尝试或同域名解析时序。

## 5. 常见误判反例与止血红线

- 后缀扩展产生的 `NXDOMAIN` 常见，不能直接认定 CoreDNS 挂掉。禁止把所有 Pod 改为外部公共 DNS。这可能破坏集群服务发现或内部域路由。
- 经审批仅回退最近的 Corefile 或修复确认证据指向的递归节点。限制应用同步重试，启用临时绝对名称前验证客户端接受度与 TLS Host/SNI，保留原解析策略备用。

## 6. 根治方案与恢复验收标准

让递归服务有足够容量和正确的内外域转发路径，部署前演练单上游不可用。若应用确有搜索放大，仅小范围测试 `dnsConfig` 或客户端策略并复核短服务名。以两类业务 Pod 分别复测短服务名、集群绝对域名、外部 FQDN 和真实 HTTPS 读请求。示例连续 15 分钟外部 p95 <80ms、超时恢复至基线且无 `EAI_AGAIN` 峰值。变更导致内域失败、TCP/UDP 路径退化或外域错误升高时回滚上版配置和工作负载，重验两类域名。
