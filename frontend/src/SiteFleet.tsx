import { Alert, Button, Empty, Skeleton } from 'antd';
import type { ReactNode } from 'react';
import StatusTag from './StatusTag';
import StatusStrip, { probesToStripSlots } from './ui/StatusStrip';
import { incidentAction, type ManagedHttpStats, type ManagedIncident, type ManagedNode } from './managedTypes';
import type { ProbePoint } from './types';
import type { Guardrails } from './controlState';

export type FleetSite = {
  id: string;
  name: string;
  history: ProbePoint[];
  node?: ManagedNode;
  http?: ManagedHttpStats;
  guardrails?: Guardrails;
};

function pointState(point: ProbePoint) {
  return point.state === 'normal'
    ? 'normal'
    : point.state === 'abnormal' || point.timed_out
      ? 'abnormal'
      : 'unknown';
}

// 站点运行列表：以行式 StatusStrip 与 StatusTag 替代旧 KPI 卡片墙与高密度健康矩阵卡片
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
    const history = site.history.slice(-24);
    const latest = history.at(-1);
    const activeIncident = activeBySite.get(site.id);
    const containers = site.node?.containers || [];
    const containerBroken = containers.some(c => c.status !== 'running');
    const slowTop = site.http?.slow_routes?.[0];
    const probeSlow =
      (typeof latest?.elapsed_ms === 'number' && latest.elapsed_ms >= 1000) ||
      (typeof slowTop?.p95_seconds === 'number' && slowTop.p95_seconds >= 1);
    const isSevereIncident = Boolean(
      activeIncident && ['P0', 'P1'].includes(String(activeIncident.severity || '').toUpperCase()),
    );
    const abnormal =
      isSevereIncident ||
      Boolean(site.node?.provisioned && !site.node.online) ||
      containerBroken ||
      (latest ? pointState(latest) === 'abnormal' : false);
    const degraded = !abnormal && (Boolean(activeIncident) || probeSlow);
    const healthy = !abnormal && !degraded && ((latest ? pointState(latest) === 'normal' : false) || Boolean(site.node?.online));
    const statusKey = abnormal ? 'err' : degraded ? 'warn' : healthy ? 'healthy' : 'info';
    const statusLabel = abnormal ? '故障' : degraded ? '待处理' : healthy ? '正常' : '待采样';

    return {
      ...site,
      history,
      activeIncident,
      statusKey,
      statusLabel,
      action: activeIncident ? incidentAction(activeIncident, canWrite) : undefined,
    };
  });

  if (loading && !sites.length) {
    return (
      <section className="fleet-list-section" aria-label="正在加载站点健康态势">
        <Skeleton active paragraph={{ rows: 4 }} />
      </section>
    );
  }

  return (
    <section className="fleet-list-section" aria-label="站点 SLA 脉冲条">
      {priority}
      {unavailable && <Alert type="warning" showIcon title="站点状态暂时无法更新，请稍后重试。" />}
      {!rows.length ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无纳管站点" />
      ) : (
        <div className="fleet-rows">
          {rows.map(row => (
            <div
              key={row.id}
              className={`fleet-row ${selectedSiteId === row.id ? 'is-selected' : ''}`}
            >
              <div className="fleet-row-main">
                <button
                  type="button"
                  className="fleet-row-name"
                  onClick={() => onSelectSite?.(row.id)}
                >
                  {row.name}
                </button>
                <StatusStrip
                  slots={probesToStripSlots(row.history)}
                  ariaLabel={`${row.name}最近 24 小时状态`}
                />
                <StatusTag status={row.statusKey} label={row.statusLabel} />
              </div>
              <div className="fleet-row-actions">
                {row.action && onOpenAction && (
                  <Button type="link" size="small" onClick={() => onOpenAction(row.action!.to)}>
                    {row.action.label}
                  </Button>
                )}
                {onGuardrails && (
                  <Button type="link" size="small" onClick={() => onGuardrails(row.id)}>
                    静默
                  </Button>
                )}
                <Button type="link" size="small" onClick={() => onDetail(row.id)}>
                  监控
                </Button>
                {onAskSite && (
                  <Button type="link" size="small" onClick={() => onAskSite(row.id, row.name)}>
                    排查
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
