# Docker：Bridge 网络、容器 DNS 与端口连通性排查

## 1. 现象指纹与精确错误码

容器访问同宿主机依赖时出现 `Could not resolve host`、`no such host`、`Temporary failure in name resolution`，先检查应用所在容器的解析行为。能解析到地址后出现 `Connection refused`，重点转向服务监听和目标端口。只有超时则继续核对容器路由、链路过滤和连接所在网络。默认 `bridge` 通常没有容器名自动发现，自定义 bridge 支持同网络容器名和别名。自定义网络内 Docker 嵌入式 DNS 地址为 `127.0.0.11`，外部域名查询由其转发给上游 DNS。[Bridge 网络](https://docs.docker.com/engine/network/drivers/bridge/) [Docker DNS 行为](https://docs.docker.com/engine/network/)

## 2. 排查决策树与分步只读取证

1. 确认服务名称、调用方、目的端口和 Docker context。核对两端所连接网络及实际别名，记录目标容器的容器 IP、网关和发布端口。多网络情况下，定位用于该服务发现的共同网络；同名错误连接时，查别名是否在多个目标重复，并比较 DNS 返回地址。
2. 在已经运行的调用容器内读取 `/etc/resolv.conf` 并尝试解析目标和已知正常的依赖。只执行镜像现有的读取工具；缺少 `getent` 时使用已授权的同网络诊断点或应用解析日志。若同网络名称解析成功、外部域名失败，排上游转发、搜索域和主机解析差异。若解析出 IP 但客户端超时，检查同一命名空间到该 IP 的路由，比较宿主机与容器网络的地址范围是否和 VPN 或上游网段重叠。
3. 对已获授权的健康路径只做有界 GET。先从调用方访问容器名加容器端口，再按原症状从宿主机入口核对发布地址与端口。若有代理或 TLS，保留原主机名以验证实际路由。到目标 IP 收到拒绝时核对应用监听地址；只监听容器内 `127.0.0.1` 无法接收另一容器发来的连接。

```bash
caller=api-example
target=dep-example
net=app-net-example
docker context show
docker inspect --format '{{.Name}} {{json .NetworkSettings.Networks}}' "$caller" "$target"
docker network inspect --format '{{.Driver}} {{.Internal}} {{json .IPAM.Config}}' "$net"
docker exec "$caller" cat /etc/resolv.conf
docker exec "$caller" getent ahosts "$target"
docker exec "$caller" curl -sS --connect-timeout 2 --max-time 4 "http://$target:8080/health"
docker exec "$target" ss -lnt 'sport = :8080'
docker port "$target"
```

只提交所需网络名、地址、别名与解析结果。若 Docker 根本未发布目标端口，`docker port` 可为空，同网络的应用仍可通过容器端口访问。[Bridge 网络端口与隔离](https://docs.docker.com/engine/network/drivers/bridge/)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 参考口径 | 判读 |
| --- | --- | --- |
| 共同自定义网络 | 调用方与目标需能在同一网络发现服务名 | 检查 Driver、网络名称和目标 Aliases |
| `127.0.0.11` | 自定义网络嵌入式 DNS 地址 | 查询本地服务名和外部名，分别定位注册或转发 |
| DNS 返回地址数 | 以服务期望副本和健康样本为准 | 单副本返回两个地址时检查别名冲突与旧实例 |
| 连接 2 秒／请求 4 秒 | 样例取证上限，替换为现网正常延迟基线 | DNS、建连、响应需分别记录，单次超时不定位丢包 |
| Published 与 TargetPort | 发布端口是宿主机入口，容器间使用容器端口 | 宿主机回环发布用于本机访问，外部接入需核对绑定地址 |

## 4. 典型日志样本与解读

```text
2026-12-09T03:15:44Z api-example req=req-example-03 dial tcp: lookup dep-example on 127.0.0.11:53: no such host
03:15:45Z inspect api-example networks=[app-net-example] dep-example networks=[bridge]
03:16:02Z api-example health-check target=dep-example:8080 result=resolve_failed
```

`dial tcp` 是应用连接阶段的上下文，`lookup` 和 `on 127.0.0.11:53` 给出失败阶段与查询所用解析器。`networks` 对照表明两个容器当前没有共同发现网络。`target` 里的 8080 是预期容器端口，日志中尚未建立连接，需在名称可解析后继续核对端口。

## 5. 常见误判反例与止血红线

- 宿主机解析成功时仍需在调用容器内测同一名称。容器内 `localhost` 指其自身网络命名空间，宿主机测试成功也不能验证容器内那一跳。
- 端口拒绝已经发生在某个可达地址上，先对照 DNS 解析的地址是否是预期实例，再找对应的监听进程。不要仅靠改 DNS 解决监听缺失。
- 避免把生产依赖临时暴露到所有主机地址或改用主机网络来绕过 bridge 隔离。发现网段重叠时先保留两端路由和发布清单，避免在多个服务共用的网络上直接重建。

## 6. 根治方案与恢复验收标准

在已管理的 Compose 或部署清单中明确调用方与依赖的自定义网络和别名。发布前采集原网络名、IPAM、暴露范围、容器端口与回环监听设置。先用一个副本验证新网络和原业务路径；若涉及网段或 DNS 上游变更，按应用边界灰度，保留原网络与上一版清单以便将试点实例恢复原接入。

分别在调用容器和真实入口复测，容器名解析到预计实例，容器端口健康检查和原请求返回预期状态码。记录冷启动后的首次解析，在一次滚动或副本替换后再测，确认 DNS 随服务地址更新且正常入口延迟回到基线。
