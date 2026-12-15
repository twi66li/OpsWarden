import { useEffect, useState } from 'react';
import { Alert, Button, Empty, Select, Space, Tabs } from 'antd';
import { PlusOutlined, RobotOutlined } from '@ant-design/icons';
import { Link, useSearchParams } from 'react-router-dom';
import { api, formatTime } from './api';
import PageHeader from './ui/PageHeader';
import StatusTag from './StatusTag';
import { SiteCheckup } from './SiteOperations';
import SiteOperationsCenter from './SiteOperationsCenter';
import VisitorSiteOperations from './VisitorSiteOperations';
import SiteHistoryPanel from './SiteHistoryPanel';
import MetricMonitorPanel from './MetricMonitorPanel';
import { SiteTopologyGraph, SlowRoutesBarList } from './SiteTopologyView';
import AgentOnboardingWizard, { GuardrailPanel } from './AgentOnboardingWizard';
import { useAssistant } from './assistantContext';
import { type ManagedNode, type ManagedIncident, type ManagedTopology } from './managedTypes';

const titles = { nodes: 'Agent 节点管理', rules: '告警规则', collect: '采集与白名单', backups: '备份管理' };
const descriptions = {
  nodes: '配置单节点自治等级、维护静默与 AI 运维须知，观测主机水位、拓扑与慢请求。',
  rules: '配置站点 5xx、P95 延迟与主机资源告警规则，支持基于历史样本试算。',
  collect: '管理白名单日志与指标采集范围、接入自检及 Agent 配置文件。',
  backups: '查看写前自动快照与定时备份产物，支持完整性校验与隔离恢复。',
};
type Site = { id: string; name: string; url?: string };

export default function NodeWorkspace({ page, readOnly }: { page: keyof typeof titles; readOnly: boolean }) {
  const [search, setSearch] = useSearchParams();
  const [sites, setSites] = useState<Site[]>([]);
  const [node, setNode] = useState<ManagedNode>();
  const [topology, setTopology] = useState<ManagedTopology['data']>();
  const [incidents, setIncidents] = useState<ManagedIncident[]>([]);
  const [error, setError] = useState('');
  const [wizard, setWizard] = useState(false);
  const { open, setSite } = useAssistant();
  const requestedSite = search.get('site');
  const site = requestedSite === null ? sites[0] : sites.find(row => row.id === requestedSite);
  const [sitesLoaded, setSitesLoaded] = useState(false);
  const id = site?.id;

  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      void api<Site[]>('/api/support/sites', { signal: controller.signal })
        .then(value => {
          setSites(value);
          setSitesLoaded(true);
        })
        .catch(e => {
          if (!controller.signal.aborted) setError(e.message);
        });
    load();
    window.addEventListener('opspilot:workspace-changed', load);
    return () => {
      controller.abort();
      window.removeEventListener('opspilot:workspace-changed', load);
    };
  }, []);

  useEffect(() => {
    setSite(id);
    setNode(undefined);
    setTopology(undefined);
    setIncidents([]);
    if (!id) return;
    const request = new AbortController();
    const opts = { signal: request.signal };
    const refresh = () =>
      void Promise.all([
        api<ManagedNode>('/api/managed/sites/' + id + '/agent', opts),
        api<ManagedTopology>('/api/managed/sites/' + id + '/topology', opts),
        api<ManagedIncident[]>('/api/managed/incidents?site_id=' + id, opts),
      ])
        .then(([agent, graph, alerts]) => {
          if (!request.signal.aborted) {
            setNode(agent);
            setTopology(graph.data);
            setIncidents(alerts);
          }
        })
        .catch(e => {
          if (!request.signal.aborted) setError(e.message);
        });
    refresh();
    const timer = window.setInterval(refresh, 7000);
    return () => {
      request.abort();
      window.clearInterval(timer);
    };
  }, [id, setSite]);

  const root = '/api/managed/sites/' + id + '/operations';
  const watches = readOnly ? (
    <StatusTag status="info" label="演示站点 · 只读" />
  ) : (
    site && (
      <Space wrap size={8}>
        <StatusTag
          status={node?.online ? 'online' : node?.provisioned ? 'offline' : 'closed'}
          label={node?.online ? 'Agent 在线' : node?.provisioned ? 'Agent 离线' : '等待接入'}
        />
        {node?.last_heartbeat_at && <span className="muted mono">心跳 {formatTime(node.last_heartbeat_at)}</span>}
      </Space>
    )
  );
  const metrics = node?.online ? node.metrics : undefined;

  return (
    <div className="page-stack sys-page">
      <PageHeader
        title={titles[page]}
        description={descriptions[page]}
        actions={
          <Space wrap size={8}>
            <Select
              aria-label="工作区站点"
              placeholder="选择站点"
              value={id}
              options={sites.map(row => ({ value: row.id, label: row.name }))}
              onChange={value => setSearch({ site: value })}
              className="site-ops-site-select"
            />
            {page === 'nodes' && site && (
              <Button
                icon={<RobotOutlined />}
                onClick={() =>
                  open({
                    siteId: site.id,
                    telemetry: true,
                    question: `请结合实时指标和日志，巡检节点 ${site.name} 的当前健康状态。`,
                  })
                }
              >
                AI 巡检
              </Button>
            )}
            {page === 'nodes' && !readOnly && (
              <Button type="primary" icon={<PlusOutlined />} onClick={() => setWizard(true)}>
                接入新服务器
              </Button>
            )}
            {site && <Link to={'/websites/' + site.id}>返回站点</Link>}
          </Space>
        }
      />

      {error && <Alert type="error" title={error} closable onClose={() => setError('')} />}
      {sitesLoaded &&
        !site &&
        (requestedSite === null ? (
          <Empty description="暂无站点" />
        ) : (
          <Alert type="warning" title="该站点不可用，请重新选择站点" />
        ))}

      {site && page === 'nodes' && (
        <>
          <section className="sys-section" aria-label="站点护栏与接入状态">
            <div className="sys-sec-head">
              <h3>
                {site.name}
                {site.url && <small className="sys-node-url mono">{site.url}</small>}
              </h3>
              {watches}
            </div>
            <GuardrailPanel key={site.id} siteId={site.id} readOnly={readOnly} />
          </section>

          {/* 实时水位无卡片水平条 */}
          <section className="sys-node-live-strip" aria-label="实时资源水位">
            {(
              [
                ['CPU 实时水位', metrics?.cpu_pct, 'cpu'],
                ['内存实时水位', metrics?.mem_pct, 'mem'],
                ['磁盘实时水位', metrics?.disk_pct, 'disk'],
              ] as const
            ).map(([label, value, kind]) => {
              const pct = typeof value === 'number' ? Math.min(100, Math.max(0, value)) : null;
              const tone = pct === null ? 'muted' : pct >= 85 ? 'err' : pct >= 75 ? 'warn' : kind;
              return (
                <div key={label} className="sys-node-metric-item">
                  <div className="sys-node-metric-head">
                    <span>{label}</span>
                    <strong className={`mono is-${tone}`}>{pct === null ? '—' : `${pct.toFixed(1)}%`}</strong>
                  </div>
                  <div className="sys-metric-track">
                    <div className={`sys-metric-fill is-${tone}`} style={{ width: `${pct ?? 0}%` }} />
                  </div>
                </div>
              );
            })}
          </section>

          <Tabs
            key={site.id}
            items={[
              {
                key: 'metrics',
                label: '主机监控',
                children: (
                  <div className="page-stack">
                    <MetricMonitorPanel
                      siteId={site.id}
                      siteName={site.name}
                      onAskCopilot={q => open({ siteId: site.id, telemetry: true, question: q })}
                    />
                    {readOnly ? (
                      <VisitorSiteOperations siteId={site.id} section="metrics" />
                    ) : (
                      <SiteHistoryPanel root={root} initial="metric" />
                    )}
                  </div>
                ),
              },
              {
                key: 'topology',
                label: '拓扑与慢请求',
                children: (
                  <div className="page-stack">
                    <section className="sys-section" aria-label="服务架构与实时链路拓扑">
                      <div className="sys-sec-head">
                        <h3>服务架构与实时链路拓扑</h3>
                      </div>
                      <SiteTopologyGraph
                        siteName={site.name}
                        siteUrl={site.url}
                        node={node}
                        topology={topology}
                        containers={node?.containers || topology?.containers || []}
                        onAskCopilot={q => open({ siteId: site.id, telemetry: true, question: q })}
                      />
                    </section>
                    <section className="sys-section" aria-label="慢请求 P95 拆解">
                      <div className="sys-sec-head">
                        <h3>慢请求 P95 拆解</h3>
                      </div>
                      <SlowRoutesBarList
                        httpStats={topology?.http}
                        slowRoutes={topology?.http?.slow_routes || []}
                        onAskCopilot={row => open({ siteId: id, telemetry: true, question: '分析慢接口 ' + row.path })}
                      />
                    </section>
                  </div>
                ),
              },
            ]}
          />
        </>
      )}

      {site && (page === 'rules' || page === 'backups') && (
        <SiteOperationsCenter key={site.id} siteId={site.id} readOnly={readOnly} incidents={incidents} section={page} />
      )}

      {site &&
        page === 'collect' &&
        (readOnly ? (
          <VisitorSiteOperations key={site.id} siteId={site.id} section="collect" />
        ) : (
          <div key={site.id} className="page-stack">
            <SiteCheckup siteId={site.id} readOnly={readOnly} />
            {!readOnly && (
              <>
                <SiteHistoryPanel root={root} />
                <section className="sys-section" aria-label="节点配置和白名单">
                  <div className="sys-sec-head">
                    <h3>节点配置和白名单</h3>
                  </div>
                  <Space wrap>
                    <Link to={'/managed?site=' + site.id}>查看 YAML 与 systemd 配置入口</Link>
                    <Button type="link" onClick={() => setWizard(true)}>
                      查看本站接入清单
                    </Button>
                  </Space>
                </section>
              </>
            )}
          </div>
        ))}

      {wizard && (
        <AgentOnboardingWizard
          close={() => setWizard(false)}
          existing={page === 'collect' ? site : undefined}
          completed={siteId => {
            setSearch({ site: siteId });
            setWizard(false);
          }}
        />
      )}
    </div>
  );
}
