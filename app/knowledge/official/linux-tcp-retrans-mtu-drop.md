# Linux：TCP 重传、路径 MTU 与丢包排查

## 1. 现象指纹与精确错误码

握手和小请求成功，大响应或 TLS 大包停住且同一流重传时，核对路径 MTU（PMTU）和 ICMP 反馈。大小请求均抖动或多流同时升高时，查队列、拥塞和链路计数。`Connection timed out`、`i/o timeout` 表示期限内未完成；`Message too long` 对应 `EMSGSIZE`，也可能由本机已知接口或路径限制触发。记录端点、方向、报文大小与同秒连接统计。[TCP PMTU 黑洞](https://www.rfc-editor.org/info/rfc2923/) [ss TCP 字段](https://man7.org/linux/man-pages/man8/ss.8.html)

## 2. 排查决策树与分步只读取证

1. 在原连接所在网络命名空间按目的地址与端口取 `ss -tin`，查看 `rtt`、`pmtu`、`mss`、`retrans` 和 `bytes_retrans`。同流间隔采样确认发送重传增长，短连接已关闭时用已有监控还原。`nstat` 和网卡 `RX/TX dropped` 都按首尾增量和原业务方向判断。[TCP 计数器](https://docs.kernel.org/networking/snmp_counter.html) [接口统计](https://docs.kernel.org/networking/statistics.html)
2. 用 `ip route get` 核对出口、网关与源地址，再检查中间隧道和两端 MTU。只在大包失败时，可向获准端点发少量无分片探测并用 `tracepath` 读路径反馈。IPv4 无选项时，ICMP 负载加 28 字节为 IP 报文总长。ICMP、UDP 的探测结果要用原 TCP 流复核。
3. 大小包都不稳定时，用同窗口的重传、延迟、接口丢包与对端排队定位。只在隧道或某方向复现时，继续对照封装开销、回程路径及 ICMP 是否到达。ARP、路由或接收处理延迟也可导致超时。

```bash
peer=192.0.2.20
port=443
iface=eth0
ip route get "$peer"
ss -tin "( dst $peer and dport = :$port )"
nstat -asz TcpOutSegs TcpRetransSegs
ip -s link show dev "$iface"
sysctl -n net.ipv4.tcp_mtu_probing
# 仅对已获授权的指定端点做低频探测
ping -4 -M do -s 1352 -c 2 -W 1 "$peer"
ping -4 -M do -s 1472 -c 2 -W 1 "$peer"
tracepath -n -m 8 "$peer"
```

以实际路由的出接口替换 `iface`。IPv6 按 ICMPv6 Packet Too Big 与相应头部长度判断。[ip route](https://man7.org/linux/man-pages/man8/ip-route.8.html) [ping](https://man7.org/linux/man-pages/man8/ping.8.html) [tracepath](https://man7.org/linux/man-pages/man8/tracepath.8.html)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 参考口径 | 判读 |
| --- | --- | --- |
| `TcpRetransSegs`／`TcpOutSegs` | 比较同负载窗口增量，1% 可作经验复核触发 | 属于命名空间趋势，单流仍查 `ss` |
| `ss retrans`／`bytes_retrans` | 用同流间隔样本，结合 `rtt` 与 `mss` | 大报文伴随该项增长时查 PMTU；多流同步时查拥塞 |
| 接口 MTU／PMTU | 1500 仅为常见示例，以实际路径为准 | 有封装时扣除相关报头，确定允许的 IP 报文大小 |
| `tcp_mtu_probing` | 0 关闭，1 检测疑似黑洞时启用，2 始终启用 | 读取现值，结合路由与变更历史判断 |

[Linux TCP 探测参数](https://docs.kernel.org/networking/ip-sysctl.html#tcp-mtu-probing)

## 4. 典型日志样本与解读

```text
10:02:13Z app=api-example peer=192.0.2.20:443 tls=established error="read tcp: i/o timeout"
10:02:14Z ss peer=192.0.2.20:443 rtt=16.0/2.4 pmtu=1500 mss=1448 retrans=1/14 bytes_retrans=20272
10:02:18Z df-probe payload=1352 reply=2/2 payload=1472 reply=0/2
10:02:20Z tracepath peer=192.0.2.20 path_mtu=1380
```

脱敏样例中 TLS 已建立，超时发生在读数据阶段。`rtt` 的两个值为往返时间和波动估计，单位毫秒。`pmtu` 为该流已知 PMTU，`mss` 是发送段大小。`retrans=1/14` 表示尚未确认的重传段与累计重传段，`bytes_retrans` 为累计重传字节。1352 与 1472 的探测负载分别对应约 1380 和 1500 字节，需核实隧道 MTU、反馈和双向路由。[ss 输出实现](https://raw.githubusercontent.com/shemminger/iproute2/main/misc/ss.c)

## 5. 常见误判反例与止血红线

- ICMP echo 失败也可能因为探测被过滤，结合原 TCP 报文大小与连接日志判断。
- 网卡丢包累计很大时按窗口增量核对，同时确认物理口、虚拟口与容器出口职责。
- 避免直接全局调低 MTU、改写所有 MSS 或全开 ICMP。先保存原出口、命名空间及配置，把变更限于故障路径。

## 6. 根治方案与恢复验收标准

核实隧道两端 MTU 与封装开销，在已证实的故障路径恢复必要的 ICMP Fragmentation Needed／Packet Too Big 传递，或在目标链路试点正确 MTU。若是设备拥塞则先降低目标流量，记录原路径规则、流量权重和 MTU 作为回滚依据。

用同源同方向复测原大小请求及小请求，检查 TLS、完整响应、重传增量、接口丢包和 p95。覆盖原失败报文大小和业务峰值，确认关键数据回到同路径健康基线。
