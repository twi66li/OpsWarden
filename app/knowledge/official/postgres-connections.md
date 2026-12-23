# PostgreSQL：连接失败、连接数与活动事务检查

核对日期 2026-12-09，查询以 PostgreSQL 16 为准。其他版本先确认参数、视图字段和权限。

## 1. 现象指纹与精确错误码

先保留驱动原始错误、SQLSTATE、时间、源实例和目标端点。TCP 层 `connection refused` 一般表示到该地址端口建立连接被拒，先看监听、端口、代理和部署。服务端 `28P01`（`invalid_password`）和 `28000`（`invalid_authorization_specification`）转向凭证、认证规则及 TLS 匹配。服务端 `53300`（`too_many_connections`）转向连接配额，原文可能出现 `remaining connection slots are reserved` 或用户、数据库各自的连接限制。应用池等待超时另取池使用量和数据库连接快照。 [PostgreSQL 错误码](https://www.postgresql.org/docs/16/errcodes-appendix.html)

## 2. 排查决策树与分步只读取证

1. 从受影响工作负载记录客户端访问的 DNS 名、端口、SSL 模式及是否经过代理。与健康实例对照解析结果、监听和部署日志。同一机器上的容器各有网络命名空间，Docker 内的 `localhost` 指当前容器；部署切换后尤其要核实服务名与端口映射。
2. 报错带认证 SQLSTATE 时核对服务端同秒日志，确认请求到达预期实例，检查角色名、密钥版本、pg_hba.conf 匹配及生效状态。证据只保留认证方式和脱敏规则索引。连接数饱和时优先沿授权现有会话采样，按应用和状态归因。
3. 检查业务、迁移和运维连接的峰值。按目标数据库或角色下钻配额。对照应用池上限和实际 worker 数，计入水平扩容、滚动期间旧副本和多租户 Engine。怀疑会话持锁时记录最老事务，接着查阻塞关系。

```sql
SHOW max_connections;
SHOW reserved_connections;
SHOW superuser_reserved_connections;
SELECT state, count(*) FROM pg_stat_activity
WHERE backend_type = 'client backend' GROUP BY state;
SELECT application_name, state, wait_event_type,
       count(*) AS sessions, max(clock_timestamp() - xact_start) AS oldest_xact
FROM pg_stat_activity WHERE backend_type = 'client backend'
GROUP BY application_name, state, wait_event_type
ORDER BY sessions DESC LIMIT 20;
```

使用自动提交的短采样，隔一个窗口复查。可见性受角色限制，汇报时注明是否有 `pg_read_all_stats` 或等效可见范围。应用名可能由客户端为空或复用；必要时和代理池的来源映射对照。 [连接参数](https://www.postgresql.org/docs/16/runtime-config-connection.html) · [统计视图](https://www.postgresql.org/docs/16/monitoring-stats.html)

## 3. 核心指标与参数阈值对照表

用同端点、同业务时段健康曲线作为基线。以下为报警示例，低容量服务优先用绝对剩余连接数。

| 指标 | 健康基线 | 示例警戒线与动作 |
| --- | --- | --- |
| 普通连接预算 | `max_connections - reserved_connections - superuser_reserved_connections`，再分给各服务 | 剩余不足 10 个或利用率超过 85% 持续 5 分钟，查来源 |
| `53300` 发生数 | 新接入窗口为 0 | 首次出现就区分实例配额、角色配额和数据库配额 |
| `idle in transaction` 数与事务年龄 | 短暂出现，随请求结束恢复 | 超过 30 s 且影响多条请求时确认阻塞链 |
| 应用新建连接率及登录 P95 | 随负载稳定 | 登录耗时超过两倍基线并伴随重连，确认认证、代理或重试风暴 |

`idle` 表示会话等待客户端，可能是池内常驻连接。`idle in transaction` 表示事务仍开着，结合锁和事务起始时间处理。

## 4. 典型日志样本与解读

模拟脱敏样本。主机、角色和请求只保留稳定代号，数字用示例值。

```text
10:31:48+08:00 app=<APP_A> req=<R7> destination=<DB_PRI> SQLSTATE=53300
10:31:48+08:00 pg=<DB_PRI> FATAL: remaining connection slots are reserved for roles with the SUPERUSER attribute
10:31:54+08:00 sample=<S1> max_connections=150 reserved=0 superuser_reserved=3 client_sessions=147
10:31:54+08:00 app=<APP_A> rollout_workers_old=8 rollout_workers_new=8 idle_in_transaction=2 oldest_xact_s=63
```

保留实例、时区、错误原文、SQLSTATE、角色类别、客户端应用代号和版本窗口。图景指向普通连接余量耗尽，但事务持有与发布重复建池都可能贡献；比较发布前后的来源数量和池签出。连接串、口令、真实主机、SQL 参数不得外传。

## 5. 常见误判反例与止血红线

- 监控还能用保留连接登录，普通应用仍可能被拒。认证错误恰逢扩容，也可能只是新副本读取了失效的密钥版本。
- `idle` 多而稳定符合某些连接池策略；增长且无回落才需要定位来源。单个空样本先查权限、代理节点和采样时间。
- 饱和期暂停滚动扩量或限制低优先级并发，给重试加有界退避。禁止按 `idle` 状态批量终止连接。终止指定业务会话可能回滚事务并触发重连，须确认责任方、事务状态和可重入性。

## 6. 根治方案与恢复验收标准

收回无用池，修正事务退出路径，按并发和容量分配池上限。记录各服务配置、部署周期和数据库内存基线。增大 `max_connections` 前评估共享资源、重启窗口和主备配置，保留原值和回退窗口。若灰度出现频繁重连、阻塞或资源水位恶化，恢复池配额或切回已验证的配置并排空旧实例。

在相同网络位置和流量时段重试原接口，记录成功率、登录 P95、`53300` 增量和会话来源。至少覆盖一个滚动峰值或等价并发区间。普通与保留连接均有预期余量，应用未新增长事务、认证或网络错误，再撤销临时限流。
