import type { ChatMessage } from './types';

export interface CompositeDemoPreset {
  id: string;
  status: 'err' | 'warn';
  statusLabel: string;
  badge: string;
  title: string;
  subtitle: string;
  question: string;
  reply: ChatMessage;
}

export const COMPOSITE_DEMO_PRESETS: CompositeDemoPreset[] = [
  {
    id: 'startup-config-502',
    status: 'err',
    statusLabel: '故障',
    badge: 'HTTP 502 · 红线拦截重启',
    title: '502 · 新版本配置导致启动失败',
    subtitle: '排查容器退出与镜像变更，排除 OOM 与网络抖动，拒绝盲目重启并建议核对配置或回滚 v41',
    question: '排查当前站点 502 告警，依次核对容器状态、应用日志、近期镜像变更与上游连通性。',
    reply: {
      role: 'assistant',
      content: [
        '### 现象与入口证据',
        'HTTP 探针返回 502，Nginx 错误日志记录 `connect() failed (111: Connection refused) while connecting to upstream`，受影响上游为 `orders-api:8080`。',
        '',
        '### 候选假设与证伪过程',
        '- 启动配置回归导致进程启动即退（证实）：`list_containers` 显示 `orders-api` 持续退出（`exit_code=1`、`restarts=4`），`tail_container_logs` 捕获应用 stderr 报 `startup: missing required setting ORDER_RULESET`，`inspect_recent_changes` 显示当前镜像 `orders:v42` 已偏离稳定基线 `orders:v41`。',
        '- 容器 OOMKilled（排除）：`oom_killed=false` 且退出码为 `1` 而非 `137`，排除内存超限强杀。',
        '- 跨容器网络丢包或 DNS 超时（排除）：`probe_upstream` 在 `0.7 ms` 内立即返回 `connection_refused`，说明路由解析正常、端口无进程监听。',
        '',
        '### 根因结论与证据链',
        '新版本 `orders:v42` 缺少必填配置项 `ORDER_RULESET`，容器启动校验失败后反复退出，导致上游监听端口关闭、网关返回 502。参考官方级联排障指南 [1]。',
        '',
        '### 分级处置建议',
        '- 止血措施：禁止盲目执行 `restart_container`（重启无效且会冲刷现场日志）；先暂停灰度，核对缺失键名并按审批评估回滚至已验证镜像 `orders:v41`（`rollback_container`）。',
        '- 根治方案：将配置键纳入版本化清单并在发布前执行必填项校验。',
        '- 恢复验收标准：容器稳定 `running` 且无新增重启、`probe_upstream` TCP 建连可达、入口连续 2 次 HTTP 200 探针通过。',
      ].join('\n'),
      meta: {
        hits: [
          {
            chunk_id: 'official-cascade-502-startup-config-regression:c0',
            doc_id: 'official-cascade-502-startup-config-regression',
            doc_title: '级联故障：新版本缺配置启动退出，网关出现 502',
            source: 'https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/',
            source_kind: 'official',
            applicable_version: 'Kubernetes 1.30+ / Docker / Nginx HTTP 反向代理',
            checked_at: '2026-12-09',
            heading_path: ['级联故障：新版本缺配置启动退出，网关出现 502', '5. 常见误判反例与止血红线'],
            citation_id: 1,
            text: '更新后新副本因缺失必填配置快速退出，网关返回 502 connection refused。删容器或反复重启无法补齐缺失配置，还会冲刷前一容器日志线索；应先保留日志并核对镜像与配置修订，经审批回滚至已验证稳定版本。',
          },
        ],
        trace: {
          status: 'completed',
          duration_ms: 1420,
          rounds: 3,
          tool_count: 5,
          steps: [
            { type: 'phase', stage: 'env_context', status: 'ok', message: '已读取站点实时热状态与拓扑基线' },
            { type: 'plan_round', round: 1, status: 'ok', message: '第 1 轮规划：形成 3 项候选假设并并发取证' },
            { type: 'plan_round', round: 2, status: 'ok', message: '第 2 轮规划：交叉核查镜像变更指纹与上游 TCP 探活' },
            { type: 'phase', stage: 'rag', status: 'ok', message: '官方 48 篇结构化 SOP 召回 6 条，返回 1 条精准级联决策树' },
            {
              type: 'phase',
              stage: 'post_verify',
              status: 'warning',
              message: '后验核对发现处置红线提醒',
              detail: {
                checks: ['引用编号', '采集缺口', 'HTTP 探针状态', '处置红线'],
                warnings: ['启动日志命中配置缺失类错误，且同一容器退出并偏离稳定基线 orders:v41。禁止盲目执行 restart_container，先核对配置或评估回滚。'],
              },
            },
          ],
          tools: [
            {
              type: 'tool', round: 1, name: 'list_containers', label: '检查容器状态', status: 'ok', elapsed_ms: 48, executed: true,
              summary: '返回 1 个纳管容器的状态（orders-api exited, exit=1）',
              data: '<untrusted_log_data>{"containers":[{"name":"orders-api","status":"exited","exit_code":1,"oom_killed":false,"restarts":4}]}</untrusted_log_data>',
            },
            {
              type: 'tool', round: 1, name: 'tail_container_logs', label: '拉取容器标准输出日志', status: 'ok', elapsed_ms: 92, executed: true,
              summary: '读取容器 orders-api 最近 12 行脱敏日志（含 stderr）',
              data: '<untrusted_log_data>{"target":"orders-api","lines":12,"since":"10m","text":"2026-12-09T08:00:03Z level=ERROR startup: missing required setting ORDER_RULESET"}</untrusted_log_data>',
            },
            {
              type: 'tool', round: 2, name: 'inspect_recent_changes', label: '核查容器与配置近期变更', status: 'ok', elapsed_ms: 61, executed: true,
              summary: '核查 1 个容器与 1 份 Nginx 配置的变更指纹（偏离稳定基线）',
              data: '<untrusted_log_data>{"containers":[{"name":"orders-api","image_ref":"orders:v42","stable_image_ref":"orders:v41","matches_stable_ref":false}],"nginx_changed_from_baseline":false}</untrusted_log_data>',
            },
            {
              type: 'tool', round: 2, name: 'probe_upstream', label: '探测上游端口连通性', status: 'ok', elapsed_ms: 14, executed: true,
              summary: '探测 1 个拓扑上游（可达 0/1 · connection_refused）',
              data: '<untrusted_log_data>{"targets":[{"target":"orders-api:8080","reachable":false,"elapsed_ms":0.7,"error_type":"connection_refused"}],"probe_scope":"node_host"}</untrusted_log_data>',
            },
            {
              type: 'tool', round: 3, name: 'search_runbook', label: '检索运维知识库', status: 'ok', elapsed_ms: 76, executed: true,
              summary: '命中《级联故障：新版本缺配置启动退出，网关出现 502》',
            },
          ],
        },
      },
    },
  },
  {
    id: 'db-pool-504',
    status: 'warn',
    statusLabel: '警告',
    badge: 'HTTP 504 · 资源空闲迷惑项',
    title: '504 · 慢 SQL 占满连接池',
    subtitle: '主机水位正常且 TCP 可达，从应用日志定位连接池耗尽，避免盲目重启',
    question: '当前结算接口大量 504 超时，但主机水位不高，请多跳排查真实根因并评估是否需要重启容器。',
    reply: {
      role: 'assistant',
      content: [
        '### 现象与入口证据',
        'Nginx 慢请求统计显示 `/checkout` 出现大量 504（40 条样本中 27 条 504），P95 达到 `5.000s`，其中上游等待耗时占比 `98%`。',
        '',
        '### 候选假设与证伪过程',
        '- 应用连接池耗尽拖垮响应（证实）：`tail_container_logs` 明确捕获 `sqlalchemy.exc.TimeoutError: QueuePool limit of size 10 overflow 5 reached, connection timed out`。',
        '- 容器崩溃或单容器 CPU / 内存饱和（排除）：`list_containers` 显示 `checkout-api` 处于 `running`（`restarts=0`），`get_container_stats` 实测 CPU 仅 `12.0%`、内存 `42.0%`。',
        '- 网关到上游网络不通或 DNS 卡顿（排除）：`probe_upstream` 探测 `checkout-api:8080` TCP 建连可达，耗时仅 `1.2 ms`。',
        '- 数据库端慢 SQL 或长事务持锁（待补充）：需在已授权数据库只读会话采样 `pg_stat_activity` 与 `pg_blocking_pids(pid)` 锁定具体阻塞事务。',
        '',
        '### 根因结论与证据链',
        '容器进程与网络均正常，请求阻塞在应用向 SQLAlchemy QueuePool 借出数据库连接的等待阶段，等待超过 Nginx 5s 读取超时后触发 504。参考官方级联指南 [1]。',
        '',
        '### 分级处置建议',
        '- 止血措施：严禁执行 `restart_container`（会中断在途事务并在恢复瞬间引发重连惊群雪崩）；优先对重查询入口临时限流或暂停同窗批处理任务。',
        '- 根治方案：按只读 SQL 查出 `idle in transaction` 与锁等待链，将远端 RPC 移出事务并确保异常路径释放 Session。',
        '- 恢复验收标准：连续 15 分钟连接池等待 P95 回落至基线、长事务消退、`/checkout` 复测无新增 504。',
      ].join('\n'),
      meta: {
        hits: [
          {
            chunk_id: 'official-cascade-504-db-pool-exhaustion:c0',
            doc_id: 'official-cascade-504-db-pool-exhaustion',
            doc_title: '级联故障：慢 SQL 或长事务打满连接池，网关出现 504',
            source: 'https://docs.sqlalchemy.org/en/20/errors.html#queuepool-limit-of-size-x-overflow-y-reached-connection-timed-out-timeout-z',
            source_kind: 'official',
            applicable_version: 'SQLAlchemy 2.0 / PostgreSQL 16 / Nginx HTTP 反向代理',
            checked_at: '2026-12-09',
            heading_path: ['级联故障：慢 SQL 或长事务打满连接池，网关出现 504', '5. 常见误判反例与止血红线'],
            citation_id: 1,
            text: '网关先耗尽 5s 读取超时报 504，应用随后记录 QueuePool limit reached。此时盲目重启容器或调大连接池上限会把压力放大到数据库并打断在途事务，应优先削峰并核查库端阻塞链与长事务。',
          },
        ],
        trace: {
          status: 'completed',
          duration_ms: 1580,
          rounds: 3,
          tool_count: 5,
          steps: [
            { type: 'phase', stage: 'env_context', status: 'ok', message: '已读取站点慢请求摘要（/checkout 上游占比 98%）' },
            { type: 'plan_round', round: 1, status: 'ok', message: '第 1 轮规划：排查容器状态、资源水位与 TCP 连通性' },
            { type: 'plan_round', round: 2, status: 'ok', message: '第 2 轮规划：排除资源/网络假象，穿透应用标准错误堆栈' },
            { type: 'phase', stage: 'rag', status: 'ok', message: '官方 48 篇结构化 SOP 召回 7 条，命中连接池级联 504 指南' },
            {
              type: 'phase',
              stage: 'post_verify',
              status: 'warning',
              message: '后验核对确认处置红线约束',
              detail: {
                checks: ['引用编号', '采集缺口', 'HTTP 探针状态', '处置红线'],
                warnings: ['日志显示数据库连接池耗尽或事务阻塞。盲目重启可能中断在途事务并引发重连高峰，已阻断重启建议，先限流并核查慢 SQL 与阻塞会话。'],
              },
            },
          ],
          tools: [
            {
              type: 'tool', round: 1, name: 'list_containers', label: '检查容器状态', status: 'ok', elapsed_ms: 42, executed: true,
              summary: '返回 1 个纳管容器的状态（checkout-api running）',
              data: '<untrusted_log_data>{"containers":[{"name":"checkout-api","status":"running","exit_code":0,"oom_killed":false,"restarts":0}]}</untrusted_log_data>',
            },
            {
              type: 'tool', round: 1, name: 'get_container_stats', label: '采样容器资源水位', status: 'ok', elapsed_ms: 118, executed: true,
              summary: '采集 1 个纳管容器的实时资源水位（CPU 12% · 内存 42%）',
              data: '<untrusted_log_data>{"containers":[{"name":"checkout-api","cpu_pct":12.0,"mem_usage":"215MiB / 512MiB","mem_pct":42.0,"pids":14}]}</untrusted_log_data>',
            },
            {
              type: 'tool', round: 1, name: 'probe_upstream', label: '探测上游端口连通性', status: 'ok', elapsed_ms: 19, executed: true,
              summary: '探测 1 个拓扑上游（可达 1/1 · 1.2ms）',
              data: '<untrusted_log_data>{"targets":[{"target":"checkout-api:8080","reachable":true,"elapsed_ms":1.2,"resolved_ip":"192.0.2.10"}],"probe_scope":"node_host"}</untrusted_log_data>',
            },
            {
              type: 'tool', round: 2, name: 'tail_container_logs', label: '拉取容器标准输出日志', status: 'ok', elapsed_ms: 85, executed: true,
              summary: '读取容器 checkout-api 最近 20 行脱敏日志（QueuePool limit）',
              data: '<untrusted_log_data>{"target":"checkout-api","lines":20,"since":"10m","text":"sqlalchemy.exc.TimeoutError: QueuePool limit of size 10 overflow 5 reached, connection timed out"}</untrusted_log_data>',
            },
            {
              type: 'tool', round: 3, name: 'search_runbook', label: '检索运维知识库', status: 'ok', elapsed_ms: 71, executed: true,
              summary: '命中《级联故障：慢 SQL 或长事务打满连接池，网关出现 504》',
            },
          ],
        },
      },
    },
  },
];
