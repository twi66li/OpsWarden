# Nginx：上游 Keepalive 复用连接重置与间歇性 502 排查

核对日期 2026-12-09。适用 Nginx 1.24 ～ 1.31 的 HTTP 上游复用，重点核对 1.29.7 的默认行为差异。

## 1. 现象指纹与精确错误码

间歇性 502 伴随 `recv() failed (104: Connection reset by peer) while reading response header from upstream` 或 `upstream prematurely closed connection`。若异常集中在一次空闲后的首个请求且新建连接成功，优先比较链路中应用、负载均衡和 Nginx 的连接空闲期限。收到 RST 或无响应头也可因上游进程退出、主动关闭和协议错误。命中第二上游时最终可能是 200，首跳错误仍会在错误日志中出现。 [Nginx 上游连接缓存](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#keepalive)

## 2. 排查决策树与分步只读取证

1. 在网关运行 `nginx -v` 并核对请求所属 `location` 与 `upstream`。HTTP/1.1 复用检查 `proxy_http_version` 和上送的 `Connection` 请求头，普通代理不应继承 `Connection: close`。区分 `upstream` 块内的 `keepalive_timeout` 与客户端到 Nginx 的同名指令。1.29.7 起默认启用上游空闲连接缓存，HTTP 代理默认使用 1.1。历史版本按有效配置判定。 [Nginx HTTP 上游协议](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_http_version)
2. 对齐 `$upstream_addr`、`$upstream_status`、`$upstream_connect_time`、`$upstream_header_time` 和上游连接关闭日志。比较故障是否集中于一个实例或滚动发布窗口。持续拒连或在新建连接也复现就先查进程、监听或网络。若固定空闲间隔后首请求才失败，取已有连接 ID 或四元组与上游空闲关闭时间对齐。

```bash
nginx -v
nginx -T 2>&1 | rg 'keepalive|proxy_http_version|proxy_set_header Connection|proxy_next_upstream'
rg -F -- "$REQUEST_ID" "$ACCESS_LOG"
rg 'reset by peer|prematurely closed|while connecting' "$ERROR_LOG" | tail -n 40
ss -Htin state established dst "$UPSTREAM_IP" dport = ":$UPSTREAM_PORT"
```

命令在批准的网关执行，只提交脱敏值。`ss` 快照用于对照连接分布，无法独立确认某请求复用了套接字。需要对照时，在隔离环境保持相同路由、相同副本，只改变 Nginx 到上游的连接复用策略，比较空闲后的只读请求。

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线或配置 | 判读 |
| --- | --- | --- |
| 应用与 LB 空闲期限 | 分别 75s 与 30s | 最短是 LB 的 30s，继续确认它实际如何关闭连接 |
| upstream `keepalive_timeout` | 原 60s，灰度缩短到 20s | 为空闲计时和调度差预留余量 |
| `keepalive` 槽位 | 每 worker 16 个空闲连接，4 worker | 最多缓存约 64 条该组空闲连接，活跃连接另计 |
| 重置率与建连量 | 样例空闲窗口首请求 2% 失败，平时近 0 | 同时观察新建连接与后端 CPU，防止压力转移 |

`keepalive_time` 约束连接的使用寿命，`keepalive_requests` 约束复用的请求数，两者与空闲期限各有作用。数值按链路最短超时和基线调整。 [Nginx 上游复用参数](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#keepalive_timeout)

## 4. 典型日志样本与解读

```text
2026/12/09 10:03:31 [error] 84#84: *95 recv() failed (104: Connection reset by peer) while reading response header from upstream, upstream: "http://192.0.2.55:8080/v1/items"
2026-12-09T10:03:31Z rid=ng-95 status=502 ua=192.0.2.55:8080 us=502 uct=0.000 uht=-
2026-12-09T10:03:31Z lb flow=demo-b17 close=idle_timeout timeout=30s last_activity=10:03:01Z
```

这是脱敏示例。网关进入读响应头阶段后收到 RST，LB 同期有 30s 空闲关闭。`uct=0.000` 也可能只是极快的新建连接。需用已关联的流记录或隔离环境的单变量复测补足证据，避免把无关的 LB 流当作同一条连接。

## 5. 常见误判反例与止血红线

- 只调整客户端 `keepalive_timeout` 不会改变上游连接池。`proxy_read_timeout` 约束读取静默，调大后不会修复已有 RST。看到发布时退出则优先修复后端 drain 与退出时序。
- 经审批可对小流量灰度组缩短空闲期限，观察建连开销。全量关闭复用前核对 TLS 握手开销、端口与连接跟踪容量。不要开启 `non_idempotent` 通用重试，客户端收到 502 时上游可能已提交写入。 [Nginx 条件重试](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_next_upstream)

## 6. 根治方案与恢复验收标准

将 Nginx 上游空闲期限设在全链路最短有效期限之前，校准负载均衡空闲计时与应用发布摘流，避免并行修改两个变量。回退时恢复已记录的代理配置，经 `nginx -t` 再按发布流程平滑重载。用批准的只读路由分两组复测，一组在空闲不足 20s 时调用，一组跨过原故障的 30s 空闲窗口再调用，确认两组都成功且首跳无重置。灰度覆盖一次正常发布和 15 分钟同类流量，检查重置率、502、上游新建连接速率和 CPU 均在容量预算内。超出预算时停止扩大，按原配置回滚灰度。
