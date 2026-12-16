# Docker：如何收集同一时段的容器日志

## 1. 现象指纹与精确错误码

入口报 502、503 或超时且应用无对应记录时，先记 UTC 时间、脱敏请求编号、入口状态码与 Docker context。`docker logs` 读取容器的 `stdout`、`stderr`。应用自写文件需从应用侧收集。`No such container` 应先核对守护进程、容器 ID 和是否刚被替换。出现 `configured logging driver does not support reading` 时先核对实际驱动和本地缓存。空日志只说明本次读取没有记录，仍要核对入口请求、实例和日志写入位置。[Docker 日志命令](https://docs.docker.com/reference/cli/docker/container/logs/) [Docker 双日志缓存](https://docs.docker.com/engine/logging/dual-logging/)

## 2. 排查决策树与分步只读取证

1. 将应用、入口和事件对齐到固定 UTC 窗口。临时看最近十分钟可用 `docker logs --since 10m --tail 100 --timestamps "$ctr"`，跨实例收集则复用相同起止时间。命中请求但缺少前文时，缩窄起止时间再增加行数。
2. 按 ID 对照启动时间和重启计数。若缺失时段跨替换窗口，查同名已退出实例或集中日志。Docker 事件历史最多返回最近 256 条，窗口过旧或事件量大时会缺记录。[Docker 事件](https://docs.docker.com/reference/cli/docker/system/events/)
3. 按请求编号找首条异常并对照正常样本。远程驱动先查缓存，再按实例和时段到远端查。应用自写日志走原收集入口；避免打开或截断 Docker 自管日志文件。[日志驱动配置](https://docs.docker.com/engine/logging/configure/) [JSON 文件驱动](https://docs.docker.com/engine/logging/drivers/json-file/)

```bash
ctr=api-example
t0=2026-12-09T01:20:00Z
t1=2026-12-09T01:25:00Z
docker context show
docker ps -a --no-trunc --filter "name=$ctr" --format '{{.ID}} {{.Names}} {{.Status}}'
docker inspect --format '{{.Id}} {{.State.StartedAt}} {{.RestartCount}} {{.HostConfig.LogConfig.Type}} {{index .HostConfig.LogConfig.Config "cache-disabled"}}' "$ctr"
docker logs --since "$t0" --until "$t1" --tail 200 --timestamps "$ctr"
docker events --since "$t0" --until "$t1" --filter "container=$ctr"
```

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 参考口径 | 怎么用 |
| --- | --- | --- |
| `--since`／`--until` | 初查围绕故障前后各 2–5 分钟，为经验取样范围 | 复盘时使用 UTC 或显式偏移；不带时区的绝对时间用客户端时区 |
| `--tail` | 先取 100–200 行，为样本预算 | 高吞吐容器按窗口分段取证，记录实际最早和最晚的采样时间 |
| `--timestamps` | Docker 追加 RFC3339Nano 时间戳 | 应用体内时间可能使用另一时区；跨机先做换算 |
| 双日志默认缓存 | 20 MB × 5 文件／容器，按压缩前口径 | 高输出时十分钟前的日志也可能已轮转，核对远端留存 |
| 请求编号覆盖率 | 在所查实例上，与正常同路径的出日志行为比较 | 批处理或健康探针可能本就没有请求编号，补路由或任务标识 |

## 4. 典型日志样本与解读

以下为脱敏样例。入口和应用独立采集，首列统一为 UTC，`req` 是用于跨层关联的编号。

```text
2026-12-09T01:22:17.102Z ingress req=req-example-01 upstream=api-example status=502 duration_ms=3009
2026-12-09T01:22:14.094000000Z INFO req=req-example-01 phase=request_received path=/health/dependency
2026-12-09T01:22:17.096000000Z ERROR req=req-example-01 upstream=cache.example.invalid error="context deadline exceeded" timeout_ms=3000
2026-12-09T01:22:18.220Z container die container=ctr-example exitCode=1
```

`phase` 标记请求起点，`duration_ms` 与 `timeout_ms` 指向上游约三秒的等待预算。`die` 晚于请求失败，需用容器 ID 和退出码对齐新实例首次健康请求。

## 5. 常见误判反例与止血红线

- 入口有 502、应用没有记录时，先确认实际选中的实例和入口上游错误。若该驱动仅有本地近期缓存，另查远端接收时间与丢失区间。
- 日志仅有新实例启动行时，按旧 ID 取证后再决定是否轮转。
- 提交前检查 Authorization、Cookie、数据库 URL、API key、用户邮箱和公网 IP。保留请求间的关联关系，同时替换原值。避免导出整个 `docker inspect`、`.Config.Env` 或使用可能展示日志附加属性的 `--details`。[日志附加属性](https://docs.docker.com/reference/cli/docker/container/logs/)

## 6. 根治方案与恢复验收标准

应用按请求开始、处理失败、请求完成输出结构化事件，保留 UTC 和可关联编号。若丢失来自轮转，按每实例峰值输出量和保留时长估算缓存，调整驱动策略时先在单实例试行，保留原部署参数和远端收集配置。Docker 的默认日志驱动更改只对新建容器生效，回滚时用原参数重建试点实例并核对接收链。[日志驱动生效范围](https://docs.docker.com/engine/logging/configure/)

在相同入口复测原路径，保存预期状态码、请求编号和应用日志首尾时间。确认入口、应用、远端收集均能找到同一编号。覆盖一段基线业务峰值并检查轮转边界无异常缺口；单实例灰度若丢失序列或原错误复现，恢复原配置和流量后重新取证。
