# 级联故障：Webhook 证书链异常阻断 Kubernetes 准入与发布

核对日期 2026-12-09。适用 Kubernetes `admissionregistration.k8s.io/v1`、跨服务 HTTPS 回调和 OpenSSL 3.x。

## 1. 现象指纹与精确错误码

准入错误 `InternalError`、`failed calling webhook` 带 `x509: certificate signed by unknown authority` 或 `certificate has expired` 时，TLS 在 `AdmissionReview` 之前失败。`failurePolicy=Fail` 会拒绝匹配的变更，控制器可报告 `FailedCreate`。普通 HTTPS 回调也会因信任失败重试。与 `connection refused`、超时及已经收到的业务拒绝分开查。 [Kubernetes 动态准入控制](https://kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/)

## 2. 排查决策树与分步只读取证

1. 对齐 Webhook 名、资源操作与失败时间。核对配置中的地址、`failurePolicy`、`timeoutSeconds` 与 EndpointSlice。Service 引用要求证书覆盖 `<svc>.<namespace>.svc`。从批准的诊断端用 `caBundle` 解码出的 PEM 验证每个证书端点。为空时按 API Server 的系统根核对，控制面路径另查调用日志。
2. 普通 HTTPS 回调从发送方容器的网络位置使用其真实域名、SNI 与 CA 信任集复测。核对接收端实际发送的叶证书和中间证书，比较不同端点。浏览器信任成功不能替代发送方验证，客户端可能使用独立 CA 集。 [curl HTTPS 信任与验证](https://curl.se/docs/sslcerts.html)

```bash
kubectl get "$WEBHOOK_KIND" "$WEBHOOK_CONFIG" -o yaml
kubectl -n "$NS" get endpointslice -l "kubernetes.io/service-name=$SVC" -o wide
openssl s_client -connect "$TLS_ENDPOINT:$TLS_PORT" -servername "$TLS_NAME" \
  -verify_hostname "$TLS_NAME" -CAfile "$CALLER_CA_PEM" -no-CApath -no-CAstore \
  -verify_return_error -showcerts </dev/null
openssl x509 -in "$PUBLIC_LEAF_CERT" -noout -dates -fingerprint -sha256 -ext subjectAltName
```

`$CALLER_CA_PEM` 使用对应调用方的根信任 PEM 或该条目的 `caBundle`。分享公开证书指纹、到期、SAN 和校验结果，禁传私钥。 [OpenSSL s_client](https://docs.openssl.org/3.0/man1/openssl-s_client/)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与配置 | 判读 |
| --- | --- | --- |
| 调用方 CA 与送链 | 所有后端验证通过，剩 30 天预警 | 比较送链、信任集和 SAN |
| `timeoutSeconds` | 示例 5s，正常 Webhook p95 <100ms | 很快的 x509 失败不靠增大超时修复 |
| `failurePolicy` | 样例 `Fail`，Kubernetes 默认也是 `Fail` | TLS 失败导致匹配请求被拒，监控控制器失败 |
| 副本与 API 错误 | 健康 2 个端点校验都通过，`FailedCreate` 近 0 | 按端点证书指纹和轮换时间追查间歇故障 |

API Server 的 Webhook 超时可配 1～30s，缺省 10s。

## 4. 典型日志样本与解读

```text
2026-12-09T09:00:10Z apiserver audit=demo-7 error="failed calling webhook policy.demo.example: tls: failed to verify certificate: x509: certificate signed by unknown authority"
2026-12-09T09:00:11Z replicaset=api-demo type=Warning reason=FailedCreate request=pods.create
probe tls_name=policy.secops.svc endpoint=192.0.2.21 verify=ok
probe tls_name=policy.secops.svc endpoint=192.0.2.22 verify=unable_to_get_local_issuer_certificate
```

脱敏样本有一个端点校验失败。比较中间证书和 `caBundle`，区分漏送中间证书和轮换到未受信的 CA。

## 5. 常见误判反例与止血红线

- Service Ready 只验证就绪条件。`-showcerts` 仅展示送链，验收必须核对信任和主机名。禁止关闭 TLS 验证或放宽全局准入规则。
- 暂停受影响发布或限制回调重试。经审批恢复仍有效且受信的证书组合。CA 由控制器管理时沿其发布流程修复，避免配置被覆盖。

## 6. 根治方案与恢复验收标准

换 CA 时先信任新旧两套 CA，再滚动叶证书，所有端点通过后撤旧 CA。灰度失败回滚匹配组合。逐端点验证握手，准入允许 dry run 时，用合成对象验证规则正常通过及拒绝。普通回调用原调用方在测试租户复测签名验证、状态码与收到的事件数。观察 15 分钟无新增 x509 失败，发布恢复创建且回调积压消退。 [Kubernetes 准入 Webhook 实践](https://kubernetes.io/docs/concepts/cluster-administration/admission-webhooks-good-practices/)
