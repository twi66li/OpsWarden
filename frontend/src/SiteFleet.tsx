import { Alert, Button, Card, Empty, Progress, Skeleton, Space } from 'antd';
import {
  AlertOutlined,
  BellOutlined,
  RobotOutlined,
} from '@ant-design/icons';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { formatTime } from './api';
import { incidentAction, type ManagedHttpStats, type ManagedIncident, type ManagedNode } from './managedTypes';
import type { ProbePoint } from './types';
import { useControl, type Guardrails } from './controlState';

export type FleetSite = {
  id: string;
  name: string;
  history: ProbePoint[];
  node?: ManagedNode;
  http?: ManagedHttpStats;
  guardrails?: Guardrails;
};

function state(point: ProbePoint) {
  return point.state === 'normal'
    ? 'normal'
    : point.state === 'abnormal' || point.timed_out
      ? 'abnormal'
      : 'unknown';
}

function metricTone(kind: 'cpu' | 'mem' | 'disk', value?: number) {
  if (typeof value !== 'number') return 'muted';
  if (value >= 85) return 'err';
  if (value >= 75) return 'warn';
  return kind;
}

export default function SiteFleet({
  sites,
  incidents,
  selectedSiteId,
  loading,
  unavailable,
  canWrite = true,
  onSelectSite,
  onDetail,
  onOpenAction,
  onAskSite,
  onGuardrails,
  priority,
}: {
  sites: FleetSite[];
  incidents: ManagedIncident[];
  selectedSiteId?: string;
  loading?: boolean;
  unavailable?: boolean;
  canWrite?: boolean;
  onSelectSite?: (siteId: string) => void;
  onDetail: (siteId: string) => void;
  onOpenAction?: (path: string) => void;
  onAskSite?: (siteId: string, siteName: string) => void;
  onGuardrails?: (siteId: string) => void;
  priority?: ReactNode;
}) {
  const activeBySite = new Map<string, ManagedIncident>();
  incidents
    .filter(item => ['open', 'awaiting_approval'].includes(item.status))
    .forEach(item => {
      if (!activeBySite.has(item.site_id)) activeBySite.set(item.site_id, item);
    });

  const rows = sites.map(site => {
    const history = site.history.slice(-32);
    const latest = history.at(-1);
    const usable = history.map(state).filter(value => value !== 'unknown');
    const uptime = usable.length ? (usable.filter(value => value === 'normal').length / usable.length) * 100 : null;
    const activeIncident = activeBySite.get(site.id);
    const containers = site.node?.containers || [];
    const containerBroken = containers.some(c => c.status !== 'running');
    const slowTop = site.http?.slow_routes?.[0];
    const probeSlow =
      (typeof latest?.elapsed_ms === 'number' && latest.elapsed_ms >= 1200) ||
      (typeof slowTop?.p95_seconds === 'number' && slowTop.p95_seconds >= 1);
    const abnormal =
      Boolean(activeIncident) ||
      Boolean(site.node?.provisioned && !site.node.online) ||
      containerBroken ||
      (Boolean(latest) && state(latest!) === 'abnormal');
    const degraded = !abnormal && probeSlow;
    const healthy = !abnormal && !degraded && ((Boolean(latest) && state(latest!) === 'normal') || Boolean(site.node?.online));
    const verdict = activeIncident
      ? activeIncident.classification
      : site.node?.provisioned && !site.node.online
        ? 'Node Agent 离线'
        : containerBroken
          ? '容器异常退出'
          : abnormal
            ? '外部探针异常'
            : degraded
              ? '上游慢响应退化'
              : uptime !== null
                ? `近 32 次 SLA ${uptime.toFixed(1)}%`
                : '等待首次采样';

    return {
      ...site,
      history,
      latest,
      uptime,
      abnormal,
      degraded,
      healthy,
      activeIncident,
      containers,
      slowTop,
      verdict,
    };
  });

  const agentCount = rows.filter(site => site.node?.provisioned).length;
  const online = rows.filter(site => site.node?.online).length;
  const control = useControl();
  const pendingApprovals = control.pending_approvals;
  const percent = (value: number | null) => (value === null ? '—' : `${value.toFixed(1)}%`);

  const kpis = [
    {
      label: '在线服务器 / 总数',
      value: control.total !== undefined ? `${control.online ?? online} / ${control.total}` : loading ? undefined : `${online} / ${agentCount}`,
      sub: control.demo_agents ? '演示节点采样同步 · 点击管理' : '出站 WSS 心跳实时同步',
      to: '/nodes',
      tone: agentCount && online < agentCount ? 'warn' : 'ok',
      alertCard: false,
    },
    {
      label: '待批准的现场操作',
      value: pendingApprovals,
      sub: pendingApprovals ? `${pendingApprovals} 笔自愈待审批 · 点击直达` : '暂无待批准操作',
      to: '/operations',
      tone: pendingApprovals ? 'err' : 'ok',
      alertCard: Boolean(pendingApprovals),
    },
    {
      label: 'RAG 知识库',
      value: control.kb_doc_count !== undefined ? `${control.kb_doc_count} 篇` : control.kb_version,
      sub: control.kb_version ? `指纹 ${control.kb_version} · 混合检索` : '生效排障手册库',
      to: '/knowledge',
      tone: 'accent',
      alertCard: false,
    },
    {
      label: '今日 Token 消耗',
      value: control.tokens?.toLocaleString(),
      sub: control.daily_token_limit ? `日额度 ${control.daily_token_limit.toLocaleString()}` : '查看模型成本账本',
      to: '/aiops/config',
      tone: 'indigo',
      alertCard: false,
    },
  ];

  return (
    <>
      {priority}
      <section className="fleet-kpis" aria-label="站点关键指标">
        {kpis.map((kpi, index) => (
          <Link key={kpi.to} to={kpi.to} className="ops-kpi-link">
            <Card className={`fleet-kpi fleet-kpi-${index} is-${kpi.tone} ${kpi.alertCard ? 'is-alert-card' : ''}`}>
              <span className="fleet-kpi-label">{kpi.label}</span>
              {kpi.value === undefined ? (
                control.unavailable ? (
                  <span className="fleet-kpi-sub">暂不可用</span>
                ) : (
                  <Skeleton.Input active size="small" aria-label={kpi.label + '加载中'} />
                )
              ) : (
                <>
                  <strong className="mono">{kpi.value}</strong>
                  <span className="fleet-kpi-sub">{kpi.sub}</span>
                </>
              )}
              {index === 3 && !!control.daily_token_limit && (
                <Progress
                  showInfo={false}
                  percent={Math.min(100, (100 * (control.tokens || 0)) / control.daily_token_limit)}
                  size="small"
                />
              )}
            </Card>
          </Link>
        ))}
      </section>


      {loading && (
        <Card aria-label="正在加载站点健康态势">
          <Skeleton active paragraph={{ rows: 3 }} />
        </Card>
      )}
      {unavailable && !rows.length && <Alert type="warning" title="站点列表暂未加载，请刷新重试" />}

      {!!rows.length && (
        <div className="ops-section-head">
          <h2>服务器健康矩阵</h2>
          <span>支持自治等级分级、维护静默与单站 AI 运维须知</span>
        </div>
      )}

      {/* 原型对齐 4 段式等高站点矩阵卡 */}
      <section className="fleet-sites ops-sre-grid" aria-label="站点健康态势">
        {rows.map(row => {
          const action = row.activeIncident
            ? incidentAction(row.activeIncident, canWrite)
            : canWrite && row.node?.provisioned && !row.node.online
              ? { label: '检查 Agent 连接', to: '/observability/collect?site=' + encodeURIComponent(row.id) }
              : undefined;
          const isSelected = selectedSiteId === row.id;
          const cardTone = row.abnormal ? 'err' : row.degraded ? 'warn' : row.healthy ? 'ok' : 'muted';
          const probeState = row.latest ? state(row.latest) : 'unknown';
          const httpBadge = row.latest?.http_status
            ? `HTTP ${row.latest.http_status}`
            : row.latest?.timed_out
              ? 'HTTP 超时'
              : probeState === 'normal'
                ? 'HTTP 正常'
                : probeState === 'abnormal'
                  ? 'HTTP 异常'
                  : row.node?.online
                    ? 'Agent 在线'
                    : '待采样';
          const httpTone =
            probeState === 'abnormal' ? 'err' : row.degraded ? 'warn' : probeState === 'normal' || row.node?.online ? 'ok' : 'muted';
          const subtitle = row.node?.online
            ? `${row.latest?.elapsed_ms ? `探针 ${Math.round(row.latest.elapsed_ms)}ms · ` : ''}心跳 ${row.node.last_heartbeat_at ? formatTime(row.node.last_heartbeat_at) : '实时同步'}`
            : row.verdict;

          const metricsList: [string, 'cpu' | 'mem' | 'disk', number | undefined][] = [
            ['CPU', 'cpu', row.node?.online ? row.node?.metrics?.cpu_pct : undefined],
            ['MEM', 'mem', row.node?.online ? row.node?.metrics?.mem_pct : undefined],
            ['DISK', 'disk', row.node?.online ? row.node?.metrics?.disk_pct : undefined],
          ];
          const muted = Boolean(row.guardrails?.mute_until && Date.parse(row.guardrails.mute_until) > Date.now());
          const runningCount = row.containers.filter(c => c.status === 'running').length;

          return (
            <div
              key={row.id}
              className={`ops-site-card is-${cardTone} ${isSelected ? 'is-selected' : ''}`}
              onClick={() => onSelectSite?.(row.id)}
            >
              <div className="ops-site-card-body">
                {/* 1. 头部：状态点 + 站点名 + 自治等级与 HTTP 状态徽章 */}
                <div className="ops-site-card-top">
                  <div className="ops-site-card-title">
                    <div className="ops-site-name-row">
                      <i className={`ops-node-dot is-${cardTone}`} aria-hidden="true" />
                      <strong>{row.name}</strong>
                    </div>
                    <div className={`ops-site-verdict is-${cardTone}`}>{subtitle}</div>
                  </div>
                  <div className="ops-site-badges">
                    {row.guardrails &&
                      (canWrite ? (
                        <button
                          type="button"
                          className={`ops-autonomy-chip ${muted ? 'is-muted' : ''}`}
                          title="配置自治等级、维护静默与 AI 运维须知"
                          onClick={e => {
                            e.stopPropagation();
                            onGuardrails?.(row.id);
                          }}
                        >
                          {row.guardrails.autonomy_level}
                          {muted ? ' · 静默' : ''}
                        </button>
                      ) : (
                        <span className={`ops-autonomy-chip ${muted ? 'is-muted' : ''}`} title="站点自治等级">
                          {row.guardrails.autonomy_level}
                        </span>
                      ))}
                    <span className={`ops-http-badge is-${httpTone}`}>{httpBadge}</span>
                  </div>
                </div>

                {/* 2. 三等分迷你水平资源水位条（离线时齐整灰显） */}
                <div className="ops-metrics-row">
                  {metricsList.map(([label, kind, value]) => {
                    const pct = typeof value === 'number' ? Math.min(100, Math.max(0, value)) : null;
                    const tone = metricTone(kind, value);
                    return (
                      <div key={label} className="ops-metric-col">
                        <div className="ops-metric-head">
                          <span>{label}</span>
                          <strong>{pct === null ? '—' : `${pct.toFixed(0)}%`}</strong>
                        </div>
                        <div className="ops-metric-track">
                          <div className={`ops-metric-fill is-${tone}`} style={{ width: `${pct ?? 0}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* 3. AI 运维须知 / 关键运行摘要盒（每张卡对齐统一信息槽） */}
                {row.guardrails?.ops_notes ? (
                  <div className="ops-site-note" title={row.guardrails.ops_notes}>
                    <strong>AI 运维须知：</strong>
                    {row.guardrails.ops_notes}
                  </div>
                ) : row.node?.online && row.containers.length > 0 ? (
                  <div className="ops-site-note is-summary">
                    <strong>容器与性能：</strong>
                    {runningCount}/{row.containers.length} 运行
                    {row.slowTop ? ` · 最慢 P95 ${row.slowTop.p95_seconds.toFixed(2)}s` : ' · 运行平稳'}
                    {row.containers.slice(0, 2).map(c => (
                      <span key={c.name} className={`ops-inline-container ${c.status === 'running' ? 'is-ok' : 'is-err'}`}>
                        {c.name}
                      </span>
                    ))}
                  </div>
                ) : (
                  <div className="ops-site-note is-empty">
                    {row.node?.provisioned
                      ? 'Node Agent 已离线，主机水位与容器状态暂不可用。'
                      : '暂未填写单站 AI 运维须知，点击自治徽章可补充业务约束。'}
                  </div>
                )}
              </div>

              {/* 4. 底栏操作动作：左静默/紧急处置，右监控详情 + 问助手 */}
              <div className="ops-site-card-foot" onClick={e => e.stopPropagation()}>
                {action && onOpenAction ? (
                  <Button
                    size="small"
                    type="primary"
                    danger
                    icon={<AlertOutlined />}
                    onClick={() => onOpenAction(action.to)}
                  >
                    {action.label}
                  </Button>
                ) : canWrite && onGuardrails ? (
                  <button
                    type="button"
                    className="ops-mute-trigger"
                    onClick={() => onGuardrails(row.id)}
                  >
                    <BellOutlined /> {muted ? '静默中' : '静默 / 须知'}
                  </button>
                ) : (
                  <span className="ops-site-foot-meta">{row.verdict}</span>
                )}
                <Space size={6}>
                  <Button size="small" className="ops-card-sec-btn" onClick={() => onDetail(row.id)}>
                    监控详情
                  </Button>
                  {onAskSite && (
                    <Button
                      size="small"
                      type="primary"
                      className="ops-card-ai-btn"
                      icon={<RobotOutlined />}
                      onClick={() => onAskSite(row.id, row.name)}
                    >
                      问助手
                    </Button>
                  )}
                </Space>
              </div>
            </div>
          );
        })}
      </section>

      {!!rows.length && (
        <Card size="small" title="站点 SLA 脉冲" extra={<span className="muted">近 32 次探针 · 目标 99.9%</span>}>
          <div className="sla-list" aria-label="站点 SLA 脉冲条">
            {rows.map(row => (
              <div className="sla-row" key={row.id}>
                <button type="button" onClick={() => onDetail(row.id)}>
                  {row.name}
                </button>
                <div className="sla-pulses" aria-label={`${row.name}探针样本`}>
                  {row.history.length ? (
                    row.history.map((point, index) => (
                      <span
                        key={index}
                        className={`sla-pulse is-${state(point)}`}
                        title={`${formatTime(point.collected_at)} · ${point.http_status ?? point.state}`}
                      />
                    ))
                  ) : (
                    <span className="muted">待采样</span>
                  )}
                </div>
                <span className="sla-pct">{percent(row.uptime)}</span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {!rows.length && !loading && !unavailable && <Empty description="暂无站点" />}
    </>
  );
}
