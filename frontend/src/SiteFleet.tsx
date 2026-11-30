import { Button, Card, Empty, Progress, Space, Tag } from 'antd';
import {
  AlertOutlined,
  ArrowRightOutlined,
  CloudServerOutlined,
  HeartOutlined,
  RobotOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { formatTime } from './api';
import type { ManagedHttpStats, ManagedIncident, ManagedNode } from './managedTypes';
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

function barTone(value?: number) {
  if (typeof value !== 'number') return 'muted';
  if (value >= 80) return 'err';
  if (value >= 60) return 'warn';
  return 'ok';
}

export default function SiteFleet({
  sites,
  incidents,
  selectedSiteId,
  onSelectSite,
  onDetail,
  onOpenIncident,
  onAskSite,
  onGuardrails,
  priority,
}: {
  sites: FleetSite[];
  incidents: ManagedIncident[];
  selectedSiteId?: string;
  onSelectSite?: (siteId: string) => void;
  onDetail: (siteId: string) => void;
  onOpenIncident?: (incidentId: string) => void;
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
              : site.node?.online
                ? '双通道健康'
                : latest && state(latest) === 'normal'
                  ? '外部探针正常'
                  : '等待采集';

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
  const pendingApprovals = control.pending_approvals ?? incidents.filter(item => item.status === 'awaiting_approval').length;
  const percent = (value: number | null) => (value === null ? '—' : `${value.toFixed(1)}%`);

  return (
    <>
      <section className="fleet-kpis" aria-label="站点关键指标">
        {[
          {
            label: 'Node Agent 在线',
            value: `${control.online ?? online}/${control.total ?? agentCount}`,
            sub: '节点管理 · 出站 WSS',
            icon: <CloudServerOutlined />,
            to: '/nodes',
            tone: agentCount && online < agentCount ? 'warn' : 'accent',
          },
          {
            label: '待审批工单',
            value: pendingApprovals,
            sub: pendingApprovals ? `${pendingApprovals} 笔自愈待审批` : '当前无挂起审批单',
            icon: <WarningOutlined />,
            to: '/managed?view=incidents',
            tone: rows.some(row => row.abnormal) || pendingApprovals ? 'err' : 'ok',
          },
          {
            label: '知识库版本',
            value: control.kb_version || '—',
            sub: '当前可见的生效文档',
            icon: <HeartOutlined />,
            to: '/knowledge?tab=hybrid',
            tone: 'accent',
          },
          {
            label: '今日 Token',
            value: control.tokens?.toLocaleString() || '—',
            sub: control.daily_token_limit ? `日额度 ${control.daily_token_limit.toLocaleString()}` : '查看模型账本',
            icon: <RobotOutlined />,
            to: '/aiops/config',
            tone: 'accent',
          },
        ].map((kpi, index) => (
          <Link key={kpi.to} to={kpi.to} className="ops-kpi-link"><Card className={`fleet-kpi fleet-kpi-${index} is-${kpi.tone}`}>
            <span className="fleet-kpi-icon">{kpi.icon}</span>
            <span className="fleet-kpi-label">{kpi.label}</span>
            <strong className="mono">{kpi.value}</strong>
            <span className="fleet-kpi-sub mono">{kpi.sub}</span>
            {index===3&&!!control.daily_token_limit&&<Progress showInfo={false}
              percent={Math.min(100,100*(control.tokens||0)/control.daily_token_limit)} size="small"/>}
          </Card></Link>
        ))}
      </section>

      {priority}

      {/* 高密度双通道 SRE 站点态势卡片网格 */}
      <section className="fleet-sites ops-sre-grid" aria-label="站点健康态势">
        {rows.map(row => {
          const isSelected = selectedSiteId === row.id;
          const cardTone = row.abnormal ? 'err' : row.degraded ? 'warn' : row.healthy ? 'ok' : 'muted';
          const probeState = row.latest ? state(row.latest) : 'unknown';
          const probeText = row.latest?.http_status
            ? `HTTP ${row.latest.http_status}${typeof row.latest.elapsed_ms === 'number' ? ` (${Math.round(row.latest.elapsed_ms)}ms)` : ''}`
            : row.latest?.timed_out
              ? '请求超时'
              : probeState === 'normal'
                ? '探针正常'
                : probeState === 'abnormal'
                  ? '探针异常'
                  : '待采样';
          const probeTone =
            probeState === 'abnormal' ? 'err' : row.degraded ? 'warn' : probeState === 'normal' ? 'ok' : 'muted';
          const agentTone = row.node?.online ? 'ok' : row.node?.provisioned ? 'err' : 'muted';
          const agentText = row.node?.online
            ? `WSS 在线${row.node.last_heartbeat_at ? ` · ${formatTime(row.node.last_heartbeat_at)}` : ''}`
            : row.node?.provisioned
              ? 'Agent 离线'
              : '未接入 Agent';

          const metricsList: [string, number | undefined][] = [
            ['CPU', row.node?.metrics?.cpu_pct],
            ['内存', row.node?.metrics?.mem_pct],
            ['磁盘', row.node?.metrics?.disk_pct],
          ];

          return (
            <div
              key={row.id}
              className={`ops-site-card is-${cardTone} ${isSelected ? 'is-selected' : ''}`}
              onClick={() => onSelectSite?.(row.id)}
            >
              <div className="ops-site-card-top">
                <div className="ops-site-card-title">
                  <div className="ops-site-name-row">
                    <strong>{row.name}</strong>
                    {row.uptime !== null && <span className="ops-uptime-chip mono">SLA {percent(row.uptime)}</span>}
                  </div>
                  <div className={`ops-site-verdict mono is-${cardTone}`}>判定: {row.verdict}</div>
                </div>
                <span className={`ops-status-pill is-${cardTone}`}>
                  <i className="ops-status-dot" />
                  {row.abnormal ? '告警异常' : row.degraded ? '慢响应' : row.healthy ? '运行健康' : '待采样'}
                </span>
              </div>

              {row.guardrails&&<div className="ops-site-guardrails">
                <Space wrap size={4}><Tag>{row.guardrails.autonomy_level}</Tag>
                  {row.guardrails.mute_until&&Date.parse(row.guardrails.mute_until)>Date.now()&&<Tag color="gold">维护静默</Tag>}
                  <Button type="link" size="small" onClick={e=>{e.stopPropagation();onGuardrails?.(row.id);}}>自治与静默</Button>
                </Space>
                {row.guardrails.ops_notes&&<p className="muted" title={row.guardrails.ops_notes}>{row.guardrails.ops_notes}</p>}
              </div>}

              {/* 双通道实时状态条 */}
              <div className="ops-dual-channels mono">
                <div className={`ops-channel-row is-${probeTone}`}>
                  <span>外部 HTTP 探针</span>
                  <strong>{probeText}</strong>
                </div>
                <div className={`ops-channel-row is-${agentTone}`}>
                  <span>Node Agent</span>
                  <strong>{agentText}</strong>
                </div>
              </div>

              {/* 宿主机三列紧凑水位条 */}
              <div className="ops-metrics-row">
                {metricsList.map(([label, value]) => {
                  const pct = row.node?.online && typeof value === 'number' ? Math.min(100, Math.max(0, value)) : null;
                  const tone = pct === null ? 'muted' : barTone(pct);
                  return (
                    <div key={label} className="ops-metric-col">
                      <div className="ops-metric-head mono">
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

              {/* 白名单容器与慢接口速览 */}
              <div className="ops-site-containers">
                <div className="ops-site-sec-label">
                  <span>白名单容器</span>
                  <span className="mono">
                    {row.slowTop ? `最慢 P95 ${row.slowTop.p95_seconds.toFixed(2)}s` : `${row.containers.filter(c => c.status === 'running').length}/${row.containers.length} 运行`}
                  </span>
                </div>
                {row.containers.length > 0 ? (
                  <div className="ops-container-chips mono">
                    {row.containers.slice(0, 4).map(c => {
                      const ok = c.status === 'running';
                      return (
                        <span key={c.name} className={`ops-container-chip ${ok ? 'is-ok' : 'is-err'}`}>
                          <i />
                          {`${c.name} · ${c.oom_killed ? 'OOM' : c.status}`}
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <div className="ops-container-empty mono">
                    {row.node?.online ? '未配置白名单容器' : '接入 Node Agent 后实时上报容器状态'}
                  </div>
                )}
              </div>

              {/* 底栏操作动作 */}
              <div className="ops-site-card-foot" onClick={e => e.stopPropagation()}>
                {row.activeIncident && onOpenIncident ? (
                  <Button
                    size="small"
                    type="primary"
                    danger
                    icon={<AlertOutlined />}
                    onClick={() => onOpenIncident(row.activeIncident!.id)}
                  >
                    去审批自愈
                  </Button>
                ) : (
                  <Button
                    size="small"
                    type={isSelected ? 'primary' : 'default'}
                    ghost={isSelected}
                    icon={<ArrowRightOutlined />}
                    onClick={() => onDetail(row.id)}
                  >
                    下钻 {row.name}
                  </Button>
                )}
                <Space size={4}>
                  {row.activeIncident && (
                    <Button size="small" type="text" onClick={() => onDetail(row.id)}>
                      下钻 {row.name}
                    </Button>
                  )}
                  {onAskSite && (
                    <Button size="small" type="text" icon={<RobotOutlined />} onClick={() => onAskSite(row.id, row.name)}>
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
        <Card size="small" title="站点 SLA 脉冲" extra={<Tag className="mono">近 32 个探针样本 · 目标 99.9%</Tag>}>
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
                <Space wrap size={6}>
                  <strong className="mono">{percent(row.uptime)}</strong>
                  <Tag>目标 99.9%</Tag>
                </Space>
              </div>
            ))}
          </div>
        </Card>
      )}

      {!rows.length && <Empty description="暂无站点" />}
    </>
  );
}
