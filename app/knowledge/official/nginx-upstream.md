# Nginx：反向代理 502 / 504 排查

核对日期 2026-12-09。适用 Nginx HTTP 反向代理，配置以当前实例版本和实际命中的 `location` 为准。

## 1. 现象指纹与精确错误码

同一入口的 502 和 504 都先按请求对齐网关与上游。`connect() failed (111: Connection refused) while connecting to upstream` 指向建连被拒，`upstream timed out (110: Connection timed out) while connecting to upstream` 指向建连超时，`while reading response header from upstream` 指向等待响应头。若日志记录上游正常返回 502/504 且有首部耗时，应继续追下一跳。网关错误页、重试与内部重定向都可能改变最终状态。 [Nginx HTTP 代理模块](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)

## 2. 排查决策树与分步只读取证

1. 先在故障网关上按 UTC 时间和请求 ID 对齐访问、错误、应用三路日志。保留 `$status`、`$upstream_addr`、`$upstream_status`、`$upstream_connect_time`、`$upstream_header_time` 和 `$upstream_response_time`，连同 `request_time` 对比成功请求。多次尝试按地址、状态、耗时的位置对齐，逗号分隔多次尝试，冒号可分隔内部重定向切换的上游组。 [Nginx 上游变量](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#variables)
2. 在同一网关网络命名空间确认 `proxy_pass` 的协议、地址、端口、Host 和实际 DNS。用批准的只读业务路由单次探测。HTTPS 上游用域名 URL 配合 `--resolve` 保持正确 SNI。普通 HTTP 虚拟主机也要对齐 Host。直连失败就查监听、端点、网络或证书。直连成功时对照实际命中副本和路由配置，再查持久连接或应用对请求头的差异处理。

```bash
nginx -T 2>&1 | rg 'proxy_pass|proxy_.*timeout|upstream|resolver|proxy_ssl_(name|server_name)'
rg -F -- "$REQUEST_ID" "$ACCESS_LOG"
tail -n 100 "$ERROR_LOG"
getent ahosts "$UPSTREAM_NAME"
curl -sS -o /dev/null --connect-timeout 2 --max-time 6 \
  -H "Host: $UPSTREAM_HOST_HEADER" \
  -w 'http=%{http_code} connect=%{time_connect} ttfb=%{time_starttransfer}\n' \
  "http://$UPSTREAM_NAME:$UPSTREAM_PORT$READ_ONLY_PATH"
```

在批准的网关用运行实例对应参数执行 `nginx -T`，仅分享脱敏摘录。拒连先查目标端口是否监听。建连成功但首部超时则按请求 ID 查应用排队、连接池与依赖耗时。

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与触发条件 | 判读 |
| --- | --- | --- |
| `upstream_connect_time` | 健康 p95 为 20ms，异常接近该路由的 2s 建连超时 | 先查 TCP 路径或 HTTPS 握手 |
| `upstream_header_time` | 平时 p95 低于 250ms，故障无头且错误集中在 5s | 对照该路由的读取超时与应用预算 |
| `proxy_read_timeout` | 案例 5s，超时按相邻读取间的静默计 | 响应持续有数据时，总时长可以超过 5s |
| 上游尝试次数 | 健康多为 1 次，同一请求出现 2 个地址 | 统计首跳失败，区分被重试掩盖的退化 |

取值来自该路由的配置与健康对照。`proxy_send_timeout` 同样约束相邻写操作之间的等待。 [Nginx 超时与重试指令](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_read_timeout)

## 4. 典型日志样本与解读

```text
2026/12/09 10:00:02 [error] 213#213: *47 connect() failed (111: Connection refused) while connecting to upstream
2026-12-09T10:00:02Z rid=ex-47 status=502 ua=192.0.2.31:8080 us=502 uct=- uht=- urt=0.001
2026/12/09 10:00:09 [error] 213#213: *52 upstream timed out (110: Connection timed out) while reading response header from upstream
2026-12-09T10:00:09Z rid=ex-52 status=504 ua=192.0.2.32:8080 us=504 uct=0.003 uht=- urt=5.004
```

上例为脱敏网关片段。`.31` 立即拒绝，`.32` 在 3ms 建连后等待首部约 5s。按连接编号、上游和时间匹配两类请求。若在响应头发出后才超时，用户可能看到截断的 200 响应，结合客户端收包判断。

## 5. 常见误判反例与止血红线

- 只在笔记本访问后端成功，仍需从故障网关核对相同 Host、路径和副本。HTTP 客户端证书校验失败时保留错误，禁止用忽略证书的结果作为验收。
- 确认单副本拒连且余量足够时，经审批摘除故障端点。等待上游首部时先约束排队或回退故障发布，避免全站拉长超时。禁止为已发送到上游的非幂等请求通用开启重试。 [Nginx 切换上游条件](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_next_upstream)

## 6. 根治方案与恢复验收标准

修正端口、就绪检查或依赖引发的排队，让应用的依赖等待预算留出网关响应时间。改代理配置前保存上一版本，执行 `nginx -t` 再由发布流程平滑重载。出现新 5xx 或健康端点过载时，用同样流程恢复原配置。以出错路由、原网关和同类成功流量低频复测，示例连续 15 分钟无新增同阶段错误，5xx 与首部 p95 回到同负载基线，首跳失败率和副本负载同时恢复。记录请求 ID、上游地址、各阶段耗时与配置版本。 [Nginx 命令行参数](https://nginx.org/en/docs/switches.html)
