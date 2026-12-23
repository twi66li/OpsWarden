# Uvicorn：WebSocket 断连风暴与文件描述符泄漏排查

## 1. 现象指纹与精确错误码

握手成功可见 101 Switching Protocols；HTTP 403、400、426 或 502 需要区分鉴权、代理升级和上游可用性。客户端 close code 1006 表示未收到正常关闭帧，是本地观察结果。1000 常用于正常关闭，1001 常见于端点离开或滚动替换。查看服务端的关闭理由和最后帧时间。

ConnectionClosedError、WebSocketDisconnect、RuntimeError: Cannot call send once a close message has been sent 常在重连中叠加。握手正常但 FD、任务或 CLOSE-WAIT 逐步升高时，查应用回收。Uvicorn 的 ws-ping-interval 和 ws-ping-timeout 支持范围依 WebSocket backend 与版本核对。区分协议 ping/pong 与应用心跳。

## 2. 排查决策树与分步只读取证

先从网关日志聚合同一时窗的状态、连接存续与发布事件，再对照应用连接 ID、PID、最后帧及 loop lag。只在授权实例取样，避免采集客户端令牌或 URL 查询值。

```bash
journalctl -u "$UNIT" --since "$SINCE" --until "$UNTIL" --no-pager -n 260
ps -p "$PID" -o pid,etime,pcpu,rss,nlwp,comm
ls -1 "/proc/$PID/fd" | wc -l
grep 'Max open files' "/proc/$PID/limits"
ss -tanp state close-wait
ss -s
```

握手一直失败时，确认路由和鉴权、代理 Upgrade 头、上游就绪。握手后断开时，比较存续时间分布。若集中在固定秒数并接近代理空闲阈值，核对最后帧和关闭事件。若大量不相关连接同时丢心跳且实例 loop lag 抬升，查同步 I/O、长 CPU 回调和发送队列；只有某条网络路径失败时按代理与出口分组。

如果连接数回落而 FD 或任务数持续增长，检查异常、取消、关闭后是否移除了注册项、等待发送者退出、关闭下游客户端。CLOSE-WAIT 只提示对端已关闭而本端尚未收尾，需要关联进程。软限制临近时搜索 Too many open files，并区分普通文件、监听 socket 和客户端 socket。只比较近似流量的同一个进程。

## 3. 核心指标与参数阈值对照表

为每 worker 建立基线。阈值随代理空闲、流量和协议设置校准。

| 指标或参数 | 正常参照 | 预警或异常起点 | 解释 |
| --- | --- | --- | --- |
| 握手 101 成功率 | 正常路径高且稳定 | 400/403/502 与新版本集中 | 从鉴权、升级与上游分流 |
| 连接存续时间 | 贴合实际使用 | 大量在同一秒数断开 | 核对空闲计时器和心跳 |
| ping RTT 与 missed pong | 在网络基线内 | 超过心跳裕量或单进程同时丢失 | 区分循环和链路问题 |
| FD 及 CLOSE-WAIT | 峰后回落 | 稳定负载持续抬升或逼近软限制 | 查连接清理 |
| 当前连接与任务数 | 建立和关闭可解释 | 断开后发送或订阅任务累计 | 检查取消与归属 |
| 发送队列与 loop lag | 短时可消散 | 慢客户端积压且 lag 抬升 | 控制内存占用和等待 |

## 4. 典型日志样本与解读

模拟记录。1006 为客户端报告。

```text
13:44:10.001Z gateway cid=demo-19 upstream=worker-a status=101
13:44:50.010Z worker pid=1804 cid=demo-19 pending_send=41 loop_lag_ms=870
13:45:10.012Z gateway cid=demo-19 event=read_idle_timeout last_server_frame_age_ms=60003
13:45:10.032Z browser cid=demo-19 close_code=1006
13:46:11.225Z worker pid=1804 fd_total=861 close_wait=177 active_ws=83
```

101 证明握手已通过。网关空闲 60 秒与客户端 1006 对齐，说明关闭前未收到正常关闭帧。队列与 lag 偏高，继续核对其是否导致应用无帧输出。最后一行要与峰前同负载比较后再判是否泄漏。

## 5. 常见误判反例与止血红线

1006 本身不足以定位证书或后端崩溃。不要为压低异常码关心跳，或在慢消费者问题未解决前扩大队列或超时。这样会掩盖泄漏并延长占用。逐层记录活动时间，使最短代理空闲边界与实测心跳配合。

避免全量强制断开并让客户端同时立即重连，防止放大握手、鉴权和 Redis 负载。保持 TLS 校验与现有访问控制。保留正常、超时、主动关闭三类样本，避免仅凭瞬时 FD 总数终止副本。

## 6. 根治方案与恢复验收标准

记录代理 idle timeout、Uvicorn 后端、ping 周期和缓冲上限。清理连接在 finally 收口，等待取消的发送任务，为每连接设置有界缓冲，把阻塞任务移出循环。客户端重连带抖动退避，滚动发布时停止接新连接并有界地处理存量。一次只调一个超时或清理行为，保留可回退配置。

按相同并发验证正常会话、主动关闭、慢客户端、空闲重连和滚动切换。跨多个心跳周期及一次流量回落，比较 101、关闭码、FD 与任务回收、队列和重连率。若正常关闭后仍有资源滞留，或改动使心跳漏发增长，撤回改动并用更小的样本复现。 [Uvicorn WebSocket 配置](https://uvicorn.dev/settings/#implementation)
