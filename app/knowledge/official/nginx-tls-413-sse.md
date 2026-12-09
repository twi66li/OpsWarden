# Nginx：HTTPS 证书异常、413 请求体过大与 SSE 流式断连排查

核对日期 2026-12-09。适用 Nginx 1.24 ～ 1.28 HTTP 反向代理，按终止 TLS 的层级和实际 `server`、`location` 排查。

## 1. 现象指纹与精确错误码

- HTTPS 握手失败可能没有 HTTP 状态码。`certificate has expired` 查有效期与客户端时间，`unable to get local issuer certificate` 查服务端送链和客户端信任，主机名校验失败查 SNI 与 SAN。
- 413（请求体过大）可来自接入层、Nginx 或应用。`client intended to send too large body` 与同一请求未接触上游才支持本层拒绝。SSE 可能先返回 200，再集中吐出分片或在固定静默间隔后断流。 [Nginx SSL 证书](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_certificate) · [请求体上限](https://nginx.org/en/docs/http/ngx_http_core_module.html#client_max_body_size)

## 2. 排查决策树与分步只读取证

1. 从受影响客户端网络带 SNI 验证实际接入层，使用与目标客户端等效的 CA 信任集。`-showcerts` 展示服务端发送列表，`-verify_hostname` 和 `-verify_return_error` 才把域名和链纳入失败判定。另查看叶证书有效期和签发者，两个命令各有用途。多入口时逐一核对证书指纹。 [OpenSSL s_client](https://docs.openssl.org/3.0/man1/openssl-s_client/)
2. 413 优先查现有失败时间，匹配 `$status`、`$upstream_status` 和错误日志。核对实际路由上各层允许的请求体字节数，multipart 的边界和表单字段也会占用限额。SSE 使用已授权的只读订阅，记录每个分片到达间隔，对照上游 flush、代理缓冲、压缩及负载均衡空闲超时。

```bash
openssl s_client -connect "$TLS_TARGET:443" -servername "$TLS_HOST" \
  -showcerts -verify_hostname "$TLS_HOST" -verify_return_error \
  -CAfile "$TRUSTED_CA_FILE" </dev/null
openssl x509 -in "$PUBLIC_LEAF_CERT" -noout -dates -issuer -fingerprint -sha256
nginx -T 2>&1 | rg 'ssl_certificate |client_max_body_size|proxy_buffering|proxy_read_timeout|gzip '
rg -F -- "$REQUEST_ID" "$ACCESS_LOG"
curl -NsS --max-time 130 -w '\nhttp=%{http_code} total=%{time_total}\n' "$READ_ONLY_SSE_URL"
```

详细记录限本地查看，分享校验结果与脱敏日志，禁传私钥。记下 `--max-time` 退出时间以区分探针停止与真实断流。

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线 | 异常分支 |
| --- | --- | --- |
| 证书有效期与链 | 准确时钟下每日验证，剩余 30 天触发续签排查 | 过期、缺中间链、SNI 或 CA 异常分开处理 |
| `client_max_body_size` | 默认 `1m`，案例上传专用路由为 `20m` | `0` 会关闭该层大小检查，继续核对前后各层 |
| SSE 分片与心跳 | 心跳 15s，示例代理读取超时 60s | 60s 无上游字节后断开，检查应用 flush 与最短空闲预算 |
| SSE 代理缓冲 | 示例路由 `proxy_buffering off` | 直连逐段到达、入口扎堆，检查缓冲或压缩 |

`proxy_read_timeout` 按相邻两次读取计时。上游的 `X-Accel-Buffering: no` 在配置允许处理该响应头时可关闭缓冲。 [Nginx 代理缓冲和超时](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_buffering)

## 4. 典型日志样本与解读

```text
tls probe: verify error:num=20:unable to get local issuer certificate, sent_certs=1
2026/12/09 10:11:02 [error] 210#210: *97 client intended to send too large body: 22020096 bytes
2026-12-09T10:11:02Z rid=up-97 route=/upload status=413 upstream_status=-
2026/12/09 10:12:00 [error] 210#210: *103 upstream timed out (110: Connection timed out) while reading upstream
2026-12-09T10:12:00Z rid=sse-103 status=200 upstream_status=200 first_event=0.200s last_gap=60.001s
```

这是三个独立的脱敏请求。第一行仅表示当前信任集无法连出链，补对照同一 SNI 的中间证书列表。第二组表示 21MiB 被本层 20MiB 上限拦截。最后一组已发 200，用户失败表现是流中途断开。

## 5. 常见误判反例与止血红线

- 客户端可因缓存或自带中间证书而成功。验收使用干净信任集，禁止用 `-k` 当作修复。一个路由返回 413 时先定位生效位置，避免将整个站点的大小限制解除。
- `curl -N` 只禁用客户端输出缓冲。确认上游已及时 flush 才调整代理。SSE 专用路由优先，避免全局关闭缓冲或放大读取超时造成连接与文件描述符长期占用。

## 6. 根治方案与恢复验收标准

证书文件先放叶证书，再放中间证书。只调整上传路由与上游对应上限，SSE 心跳短于链路最短空闲预算。保留原证书和配置，`nginx -t` 后平滑重载。握手、临时盘或连接退化时恢复最近有效的证书及配置。各入口验证域名和链。测试租户验证限额内上传成功，超 1 字节按约定返回 413。SSE 覆盖两倍故障间隔（示例 120s），每 15s 收到分片或心跳且无新增超时。 [Nginx 证书链顺序](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_certificate)
