# FastAPI / Gunicorn：Worker 超时、事件循环阻塞与 422 / 500 排查

## 1. 现象指纹与精确错误码

网关 502 常表示与上游连接失败或错误关闭，504 常表示超过该阶段等待预算。FastAPI 422 是请求校验失败的默认行为之一，500 是应用错误的表现。Gunicorn 日志 WORKER TIMEOUT 意味着 master 判定 worker 沉默超过 timeout。同步 worker 可能长期被一个请求占用，异步 worker 也会因 CPU、同步 I/O 或心跳停顿而长时间无响应。timeout 的意义须按 worker 类型确认。

Uvicorn 日志中的 Exception in ASGI application、CancelledError 和 422 validation error 需要对应请求 ID、路由、上游连接时间、响应头等待与 worker PID。部署后只有新副本错误时，先从启动异常和就绪检查取证。断流要区分首个响应头超时与发出 200 后中止，后者常见于代理空闲超时、生成器或客户端断开。

## 2. 排查决策树与分步只读取证

固定同一时间窗，查网关请求、应用日志与进程存活。以下只查看授权容器或服务的有限日志。仅在已知低成本就绪接口做一次只读请求，勿拿业务写接口作探针。

```bash
journalctl -u "$UNIT" --since "$SINCE" --until "$UNTIL" --no-pager -n 300
docker inspect --format '{{.State.Status}} {{.State.OOMKilled}} {{.RestartCount}}' "$CONTAINER"
ps --ppid "$MASTER_PID" -o pid,ppid,stat,pcpu,rss,etime,comm
curl -sS --max-time 3 -o /dev/null -w '%{http_code} %{time_connect} %{time_starttransfer}\n' "$HEALTH_URL"
```

TCP 建连失败且就绪失败时，查启动、监听地址和容器退出。连接建立快但响应头等待变长时，对照 worker 存活与依赖池。若同一 worker 的无关路由和 SSE 心跳同时延迟、loop lag 也增大，检查 async def 中的同步数据库、阻塞 HTTP 或 CPU 重任务。若 loop lag 正常而某个依赖调用排队，比较数据库池、线程池和业务执行时间。

合法请求出现大量 422 时，抽取脱敏的校验位置与类型，比较客户端形状、媒体类型及发布前后的 schema。个别 500 继续串请求找到真实异常，配对应用堆栈和上游时间。若探针正常、SSE 已经开始又中断，核对代理发送、缓冲、最后帧时间和取消回收。

## 3. 核心指标与参数阈值对照表

按 worker 类型和上游链设置预算。以下起点须用服务 SLO 校准。

| 指标或参数 | 正常参照 | 预警或异常起点 | 风险含义 |
| --- | --- | --- | --- |
| Worker timeout 与重启 | 稳态期间无异常超时 | 同窗连续 WORKER TIMEOUT | 对齐 PID 与请求阶段 |
| 代理 connect 与 header time | 连接时间低于代理预算，应用耗时有界 | 头等待贴近 read timeout 或连接超时集中 | 区分依赖排队、网络和监听失败 |
| 事件循环 lag P99 | 同并发下接近基线 | 无关路由毛刺与 lag 同起 | 查同步阻塞、CPU 和心跳 |
| Worker RSS 与容器内存 | 总进程占用有余量 | 进程数增长伴随 RSS 逼近硬限制 | 查容量和 OOM 事件 |
| 422 比例 | 已知输入错误且字段一致 | 合法请求 422 集中于发布后 | 核对新 schema 或客户端 |
| 活跃连接和池等待 | 峰后回落，超时稳定 | 池占满且不断排队 | 增加 worker 可能放大数据库压力 |
| SSE 帧间隔 | 小于全链最短空闲预算 | 200 后久无事件或重复断开 | 对齐最后一帧与代理和客户端 |

## 4. 典型日志样本与解读

以下为模拟脱敏记录。

```text
14:02:13.218Z proxy request_id=demo-a upstream_connect_time=0.001 upstream_header_time=- status=504
14:02:13.219Z app pid=4211 request_id=demo-a stage=db_checkout wait_ms=29940
14:02:13.221Z app pid=4211 loop_lag_ms=28650
14:02:13.228Z gunicorn [CRITICAL] WORKER TIMEOUT (pid:4211)
14:02:14.010Z app pid=4220 request_id=demo-b status=422 field=body.items error=missing
```

连接已建立却迟迟没有响应头。报表请求停在获取连接，同 PID 的 loop lag 和超时一起升高，需确认连接调用是不是同步阻塞。最后一条 422 属于另一个请求和 PID，应单独校验入参。

## 5. 常见误判反例与止血红线

不要把代理与应用超时一起加倍。更久的等待会占住 worker 和连接，客户端先超时还可能重试。逐层辨认最先超时的环节。增加 worker 前重算数据库总连接数和每进程内存，不能用单 worker 配置推断整体容量。

不要把每个 422 重试成新的请求，也不要关闭校验来提高成功率。先比对合法形状，再回退契约变化。停止扩大故障批次流量时保存同 PID 样本，避免全量重启冲击连接池与会话。

## 6. 根治方案与恢复验收标准

保存 worker 数、类别、优雅关闭期限、代理超时和池限额。同步 I/O 归入短生命周期工作单元或采用异步驱动，CPU 重任务分离后台。schema 变动先做版本兼容。就绪检查避免昂贵业务。以单副本验证新参数，保留前一可用版本和流量回退路径。

用相同并发复测合法、非法输入和 SSE 断开。观察多个采样窗口，网关 502/504、应用 500、worker timeout 及连接池等待回到基线，422 仍反映预期的校验错误。若改善伴随资源超预算或重复断流，撤回金丝雀并重新对齐证据。 [FastAPI 服务进程](https://fastapi.tiangolo.com/deployment/server-workers/) · [Gunicorn 配置](https://gunicorn.org/reference/settings/)
