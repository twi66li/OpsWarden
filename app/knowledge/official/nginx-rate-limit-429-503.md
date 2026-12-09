# Nginx：请求限流返回 429 / 503 与限流键误聚合排查

核对日期 2026-12-09。适用提供 `$limit_req_status` 的 Nginx 1.17.6 及以上版本。

## 1. 现象指纹与精确错误码

入口返回 429 或 503 时核对 `$limit_req_status`、`$upstream_status` 和 error log。`limiting requests, excess: … by zone` 配合 `REJECTED` 且无上游，支持本层 `limit_req` 拒绝。`limit_req_status` 默认返回 503，配置可改为 429。若 `PASSED` 且上游返回 429/503，则查看应用、下一跳配额或熔断。`DELAYED` 表示排队，可增大延迟但仍返回 200。 [Nginx 请求限流](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html)

## 2. 排查决策树与分步只读取证

1. 查询实际命中的 `server`、`location` 和 `limit_req_zone` 键、`rate`、`burst`、`delay`/`nodelay`。当前层有任意 `limit_req` 时，上一层的 `limit_req` 不会被继承。核对前置 CDN 或负载均衡与真实客户端地址恢复规则。多实例部署按各实例观察，除非已启用并验证支持的同步机制。 [Nginx 限流继承和共享区域](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html#limit_req)
2. 探针对同一授权入口低频读取一次。用生产已有访问日志比较同一路由和同一脱敏键的峰值，核实是否许多独立客户端都被计入 NAT 或前置代理地址。若拒绝与真实每键突增无关，检查是否 `limit_conn` 拒绝或共享区容量不足。仅在已启用可信代理地址链的部署，从原始代理地址和恢复后的客户端地址辨认误聚合。 [Nginx 客户端地址恢复](https://nginx.org/en/docs/http/ngx_http_realip_module.html)

```bash
nginx -T 2>&1 | rg 'limit_req|limit_conn|real_ip|set_real_ip_from|log_format'
rg -F -- "$REQUEST_ID" "$ACCESS_LOG"
rg 'limiting requests|delaying requests|could not allocate node|limiting connections' "$ERROR_LOG" | tail -n 50
curl -sS -o /dev/null --max-time 5 -w 'http=%{http_code} total=%{time_total}\n' "$READ_ONLY_URL"
```

如现有格式缺字段，记录证据缺口，待批准后仅在灰度实例增加状态与匿名化后的键观测。查看完整配置和客户端标识限本地，不导出认证材料。

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与设置 | 判读 |
| --- | --- | --- |
| 按键 `rate` | `/search` 每键 10r/s，平时 3～6r/s | 同一代理地址下每键 45r/s，核查键被合并 |
| `burst` | 示例 20 | 超速请求可进入有限余量，超过仍拒绝 |
| `nodelay` / `delay` | 示例用 `burst=20 nodelay` | 余量立即通过并占用额度。纯 `burst` 通常延迟超速请求 |
| `$limit_req_status` | 拒绝率健康 <0.2%，灰度按路由观察 | `REJECTED_DRY_RUN` 是观测态，不等同实际拦截 |
| zone 容量 | 示例 10m，按键规模和节点对比 | 高基数可能挤压状态，结合内存分配错误判断 |

数值为对照样例。空 key 不计入该区域，任何依赖身份键的规则都要验证空值流量是否被有意覆盖。 [NGINX 限流状态变量](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html#variables)

## 4. 典型日志样本与解读

```text
2026/12/09 10:01:08 [error] 73#73: *302 limiting requests, excess: 20.440 by zone "search_ip", client: 192.0.2.10, request: "GET /search HTTP/1.1"
2026-12-09T10:01:08Z rid=lim-302 route=/search status=503 us=- lrs=REJECTED key_hash=demo-19
2026-12-09T10:02:07Z rid=app-411 route=/search status=429 us=429 lrs=PASSED key_hash=demo-20
```

这是脱敏对照。首请求的超额量超过 20，Nginx 按默认 503 拒绝。另一请求通过本网关限流，429 来自上游。对 `demo-19` 查故障前后键分布，若一直集中在同一个前置代理，需核对可信代理配置后才能认定误限流。

## 5. 常见误判反例与止血红线

- `burst` 是允许的超额量，不能代替持续速率。单个 503 也可能由 `limit_conn` 或上游返回。区分 `$limit_conn_status`、错误日志与各跳状态再处理。 [Nginx 连接数限制](https://nginx.org/en/docs/http/ngx_http_limit_conn_module.html)
- 仅信任明确批准的代理地址范围，禁止直接采用任意客户端提供的转发头作为身份。不要为止血关掉全站限流。经审批可回退新规则，保留原有全局容量保护。`dry_run` 允许超额请求到达上游，限于可承受的灰度。

## 6. 根治方案与恢复验收标准

校准可信代理链，按业务已验证身份或真实来源设配额，并让超限响应与客户端退避策略一致。记录上一版 zone、键、模块与路由映射，执行 `nginx -t` 后平滑重载。隔离灰度用正常键速率、超阈速率和两个独立授权客户端分别复测。样例正常 6r/s 时成功，保持 30r/s 超过 `burst` 后按约定返回 429，另一键仍成功，过载解除后验证自然恢复。正式灰度观察 15 分钟，正常请求拒绝率回到 <0.2% 基线，上游 CPU 与 p95 留在预算内。若公平性或容量退化，撤销该灰度并恢复经验证的原规则。
