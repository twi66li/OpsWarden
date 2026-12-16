# 级联故障：连接跟踪表或本地临时端口耗尽导致上游建连失败

核对日期 2026-12-09。适用 Linux 5.15/6.x 的 TCP 出站、Netfilter conntrack 及使用这些机制的节点或 NAT 网关。

## 1. 现象指纹与精确错误码

大量短连接后新建请求失败。Netfilter 表满的节点可记录 `nf_conntrack: table full, dropping packet`，客户端 SYN 等不到回复，表现为 `ETIMEDOUT` 或网关 504。应用对未绑定 TCP 套接字隐式分配临时端口失败时，`connect()` 可返回 `EADDRNOTAVAIL`（常见 `Cannot assign requested address`），网关也可能返回 502。检查 `bind` 报错或显式源地址已经消失的情况。两类问题可以同时存在。外部 SNAT 端口耗尽还需读取 NAT 层指标。 [Linux connect(2) 错误码](https://man7.org/linux/man-pages/man2/connect.2.html)

## 2. 排查决策树与分步只读取证

1. 从出错应用定位发起连接的网络命名空间、实际源地址和目标地址端口，再标记流量途经的 conntrack/NAT 节点。按两份短快照比较相关节点的跟踪条目与丢包。若表接近上限且日志或事件同窗出现，沿表空间或异常新建连接定位。若只有某个目的地超时而其他节点也同样失败，查目标和中间路径。
2. 出现 `EADDRNOTAVAIL` 时在客户端命名空间核对源地址、端口范围、保留端口及目标 TCP 连接分布。按源地址和目标地址端口对齐，多个目的端点可以复用相同源端口。全机 `TIME-WAIT` 总数无法直接判定耗尽。可用同位置低频只读业务探针与健康节点对照。 [Linux IP 临时端口参数](https://docs.kernel.org/networking/ip-sysctl.html)

```bash
# 在经批准的 conntrack 节点网络命名空间执行
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
journalctl -k --since '-10 min' --no-pager | rg -i 'conntrack.*table full' | tail -n 20
# 在实际发起连接的命名空间执行
sysctl net.ipv4.ip_local_port_range net.ipv4.ip_local_reserved_ports
ip route get "$UPSTREAM_IP"
ss -s
ss -Htan dst "$UPSTREAM_IP" dport = ":$UPSTREAM_PORT" | awk '{print $1, $4}' | head -n 30
ss -Htan state time-wait dst "$UPSTREAM_IP" dport = ":$UPSTREAM_PORT" | wc -l
```

使用现有的 `conntrack -S` 可额外只读比较 `drop`、`early_drop` 的窗口增量。实例未启用该模块或当前命名空间无相应统计时，沿实际路径找实施状态跟踪的组件。应用和 NAT 计数在不同位置，记录位置再比较。 [Linux conntrack 计数](https://docs.kernel.org/networking/nf_conntrack-sysctl.html)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 示例基线与触发条件 | 判读 |
| --- | --- | --- |
| `nf_conntrack_count/max` | 健康 <65%，故障 262144/262144 | 结合内核丢包或增量，不以高占比单独定因 |
| 临时端口范围 | 示例 32768～60999 共 28232 个，减去区间内保留端口 | 按实际源地址和目标端点估算余量 |
| 同目标 `TIME-WAIT` | 从约 2500 升至 27880，并伴随 `EADDRNOTAVAIL` | 对齐单源/同目标与其他活跃状态 |
| 出站新建与失败率 | 样例新建平时 500/s，故障 2400/s | 关联重试、轮询和连接复用变化 |

阈值取历史峰值、节点内存和拓扑校准。扩大一层的资源不等于修好另一层。 [iproute2 ss 状态过滤](https://man7.org/linux/man-pages/man8/ss.8.html)

## 4. 典型日志样本与解读

```text
2026-12-09T12:10:08Z node-demo-a kernel: nf_conntrack: table full, dropping packet
2026-12-09T12:10:09Z gateway node=demo-a rid=ct-49 upstream=192.0.2.70:443 connect=ETIMEDOUT status=504
2026-12-09T12:12:10Z client node=demo-b rid=port-81 upstream=192.0.2.70:443 connect=EADDRNOTAVAIL local_tw=27880
```

脱敏样本展示两个独立位置。A 有表满和超时待关联具体链路，B 在本地分配端口阶段失败，核对源地址和保留范围。单纯抓到某次 SYN 未回应不能确定是哪一跳丢弃。

## 5. 常见误判反例与止血红线

- `TIME-WAIT` 是连接关闭过程的一部分。不要为清理数字直接改 `tcp_tw_reuse`、刷新 conntrack 表或全量重启节点，既有流量可能中断。
- 先经批准回退引发短连接或重试暴增的客户端配置，或把明确可迁移流量渐移到有余量的路径。调整内核或 NAT 容量前先验证资源预算与租户影响，留存原设定。

## 6. 根治方案与恢复验收标准

采用有界的连接池、与链路空闲期限匹配的复用和带抖动的退避，按峰值连接创建速率规划 conntrack 与 NAT 余量。隔离环境复测同目的地和多个目的地的等量正常业务，正式灰度观察至少 15 分钟。样例新建率回到约 500/s，失败节点跟踪占比低于约定预警且 drop 不再增长，客户端不再报端口分配错误，原路由没有连接阶段的 502/504。若灰度出现连接保活重置、内存超预算或新错误，按原客户端和网络配置回滚，重新核对两层资源。
