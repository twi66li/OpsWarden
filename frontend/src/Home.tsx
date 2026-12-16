import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  App,
  Button,
  Drawer,
  Empty,
  Form,
  Input,
  Modal,
  Select,
  Skeleton,
  Space,
  Table,
  Tabs,
} from 'antd';
import {
  ApiOutlined,
  DeploymentUnitOutlined,
  FileTextOutlined,
  KeyOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
} from '@ant-design/icons';
import { api, formatTime, parseTime, post, savedAuth } from './api';
import type { PageData, PersonalCase, Site } from './types';
import MetricMonitorPanel from './MetricMonitorPanel';
import StatusTag, { SeverityTag } from './StatusTag';
import { type FleetSite } from './SiteFleet';
import AgentOnboardingWizard, { GuardrailPanel } from './AgentOnboardingWizard';
import { useAssistant } from './assistantContext';
import { AgentConfigModal, RemoteLogsModal, TenantCredentialsModal } from './ManagedCredentialsModal';
import { SiteTopologyGraph, SlowRoutesBarList } from './SiteTopologyView';
import NoticeBanner from './NoticeBanner';
import PageHeader from './ui/PageHeader';
import CaseThread, { type CaseThreadItem } from './ui/CaseThread';
import StatusStrip, { probesToStripSlots } from './ui/StatusStrip';
import {
  MANAGED_API,
  incidentAction,
  type ManagedContainer,
  type ManagedIncident,
  type ManagedNode,
  type ManagedTelemetryEvidence,
  type ManagedTopology,
} from './managedTypes';

type Activity = {
  id: string | number;
  kind: string;
  at: string;
  case_id?: string;
  detail: { title?: string; label?: string };
  siteId: string;
  siteName: string;
};

const activityLabels: Record<string, string> = {
  site_change: '网站变更',
  evidence_observed: '样本时间',
  http_incident: '巡检异常',
  http_probe_normal: '巡检恢复',
  webhook_alert: 'Webhook 告警',
};

function formatClock(iso?: string): string {
  if (!iso) return '—';
  const ts = parseTime(iso);
  if (Number.isNaN(ts)) return iso.slice(11, 16) || iso;
  const date = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function relativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = parseTime(iso);
  if (Number.isNaN(ts)) return formatTime(iso);
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.round(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.round(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return formatTime(iso);
}

function incidentMiniSteps(status: string): CaseThreadItem[] {
  if (status === 'awaiting_approval') {
    return [
      { label: '告警', status: 'done' },
      { label: '取证', status: 'done' },
      { label: '结论', status: 'active' },
      { label: '复测', status: 'pending' },
    ];
  }
  if (status === 'resolved' || status === 'succeeded') {
    return [
      { label: '告警', status: 'done' },
      { label: '取证', status: 'done' },
      { label: '结论', status: 'done' },
      { label: '复测', status: 'done' },
    ];
  }
  return [
    { label: '告警', status: 'done' },
    { label: '取证', status: 'done' },
    { label: '假设', status: 'active' },
    { label: '复测', status: 'pending' },
  ];
}

function caseMiniSteps(status: string): CaseThreadItem[] {
  if (status === 'sample_recovered' || status === 'awaiting_results') {
    return [
      { label: '登记', status: 'done' },
      { label: '取证', status: 'done' },
      { label: '方案', status: 'done' },
      { label: '复测', status: 'active' },
    ];
  }
  if (status === 'user_resolved') {
    return [
      { label: '登记', status: 'done' },
      { label: '取证', status: 'done' },
      { label: '方案', status: 'done' },
      { label: '结案', status: 'done' },
    ];
  }
  return [
    { label: '登记', status: 'done' },
    { label: '取证', status: 'done' },
    { label: '排查', status: 'active' },
    { label: '复测', status: 'pending' },
  ];
}

function severityTone(severity?: string): 'err' | 'warn' | 'info' {
  if (severity === 'P0' || severity === 'P1') return 'err';
  if (severity === 'P2') return 'warn';
  return 'info';
}

export default function Home({
  navigate,
  canWrite,
}: {
  navigate: (path: string) => void;
  canWrite: boolean;
}) {
  const { message, modal } = App.useApp();
  const guest = !!savedAuth()?.is_guest;
  const { open: openAssistant, setSite: setAssistantSite } = useAssistant();

  const [sites, setSites] = useState<Site[]>([]);
  const [loadingSites, setLoadingSites] = useState(true);
  const [siteId, setSiteId] = useState<string>();
  const [siteDetail, setSiteDetail] = useState<Site | null>(null);
  const [node, setNode] = useState<ManagedNode | undefined>();
  const [topology, setTopology] = useState<ManagedTopology['data'] | undefined>();
  const [topologyUpdatedAt, setTopologyUpdatedAt] = useState<string>();
  const [incidents, setIncidents] = useState<ManagedIncident[]>([]);
  const [cases, setCases] = useState<PersonalCase[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [loadingActivity, setLoadingActivity] = useState(true);
  const [loadingIncidents, setLoadingIncidents] = useState(true);
  const [loadingFleet, setLoadingFleet] = useState(true);
  const [sitesError, setSitesError] = useState(false);
  const [telemetry, setTelemetry] = useState<ManagedTelemetryEvidence | null>(null);
  const [managedReadable, setManagedReadable] = useState<boolean>(canWrite || guest);
  const [fleet, setFleet] = useState<FleetSite[]>([]);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const [registerOpen, setRegisterOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [guardSite, setGuardSite] = useState<string>();
  const [credentialsOpen, setCredentialsOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [agentConfig, setAgentConfig] = useState('');
  const [refreshingSlow, setRefreshingSlow] = useState(false);
  const [registerForm] = Form.useForm();

  const triggerCopilot = useCallback((text: string, preferTelemetry = true) => {
    openAssistant({ question: text, siteId, telemetry: preferTelemetry });
  }, [openAssistant, siteId]);

  useEffect(() => { setAssistantSite(siteId); }, [siteId, setAssistantSite]);

  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => api<FleetSite[]>(`${MANAGED_API}/overview`, { signal: controller.signal })
      .then(rows => { if (!controller.signal.aborted && Array.isArray(rows)) setFleet(rows); })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setLoadingFleet(false); });
    void refresh();
    const timer = window.setInterval(refresh, 10000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, []);

  const loadWorkspace = useCallback(async (signal?: AbortSignal) => {
    await Promise.all([
      api<PageData<Site>>('/api/workspace/sites?page=1&page_size=24', { signal }).then(page => {
        if (signal?.aborted) return;
        const items = page.items || [];
        setSites(items);
        setSitesError(false);
        setSiteId(previous => items.some(site => site.id === previous) ? previous : items[0]?.id);
      }).catch(() => { if (!signal?.aborted) setSitesError(true); })
        .finally(() => { if (!signal?.aborted) setLoadingSites(false); }),
      api<PageData<PersonalCase>>('/api/workspace/cases?case_kind=problem&archived=false&page=1&page_size=8', { signal })
        .then(page => { if (!signal?.aborted) setCases(page.items || []); }).catch(() => {}),
      api<{ events: Activity[] }>('/api/maintenance/activity', { signal })
        .then(page => { if (!signal?.aborted) setActivity(page.events || []); }).catch(() => {})
        .finally(() => { if (!signal?.aborted) setLoadingActivity(false); }),
      api<ManagedIncident[]>(`${MANAGED_API}/incidents`, { signal }).then(rows => {
        if (signal?.aborted) return;
        setIncidents(rows);
        setManagedReadable(true);
      }).catch(() => { if (!signal?.aborted) setManagedReadable(false); })
        .finally(() => { if (!signal?.aborted) setLoadingIncidents(false); }),
    ]);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadWorkspace(controller.signal);
    const onChanged = () => void loadWorkspace(controller.signal);
    window.addEventListener('opspilot:workspace-changed', onChanged);
    return () => {
      controller.abort();
      window.removeEventListener('opspilot:workspace-changed', onChanged);
    };
  }, [loadWorkspace]);

  const loadSiteLive = useCallback(
    async (targetSiteId: string, signal?: AbortSignal) => {
      try {
        const detail = await api<Site>(`/api/support/sites/${targetSiteId}`, { signal });
        if (!signal?.aborted) setSiteDetail(detail);
      } catch { /* 非阻塞 */ }

      if (!canWrite && !managedReadable) return;
      try {
        const [agentData, topoData, incidentList] = await Promise.all([
          api<ManagedNode>(`${MANAGED_API}/sites/${targetSiteId}/agent`, { signal }),
          api<ManagedTopology>(`${MANAGED_API}/sites/${targetSiteId}/topology`, { signal }),
          api<ManagedIncident[]>(`${MANAGED_API}/incidents`, { signal }),
        ]);
        if (signal?.aborted) return;
        setNode(agentData);
        setTopology(topoData.data);
        setTopologyUpdatedAt(topoData.updated_at);
        setIncidents(incidentList);
        setManagedReadable(true);
      } catch {
        if (!signal?.aborted && guest) {
          setNode(undefined);
          setTopology(undefined);
        }
      }
    },
    [canWrite, managedReadable, guest],
  );

  useEffect(() => {
    setNode(undefined);
    setTopology(undefined);
    setTopologyUpdatedAt(undefined);
    setTelemetry(null);
    setSiteDetail(null);
    if (!siteId) return;
    const controller = new AbortController();
    void loadSiteLive(siteId, controller.signal);
    const timer = window.setInterval(() => void loadSiteLive(siteId, controller.signal), 5000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [siteId, loadSiteLive]);

  async function provisionAgent() {
    if (!siteId) return;
    try {
      const issued = await post<Record<string, string>>(`${MANAGED_API}/sites/${siteId}/agent-token`);
      setAgentConfig(
        JSON.stringify(
          {
            ...issued,
            whitelist: {
              allowed_containers: [],
              nginx_container: '',
              nginx_conf_paths: ['/etc/nginx/conf.d/site.conf'],
              log_sources: { nginx_error: '/var/log/nginx/error.log', nginx_access: '/var/log/nginx/access.log' },
              temp_log_cleanup_dirs: [],
            },
          },
          null,
          2,
        ),
      );
    } catch (e) {
      message.error((e as Error).message);
    }
  }

  async function refreshSlowMetrics() {
    if (!siteId || !canWrite) return;
    setRefreshingSlow(true);
    try {
      const token = savedAuth()?.access_token;
      const response = await fetch(`${MANAGED_API}/sites/${siteId}/assist`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ prompt: '请读取当前站点最近慢请求 P95 指标与路由分布。', read_only: true }),
      });
      if (!response.ok || !response.body) throw new Error('慢请求采集失败');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (const chunk of buf.split('\n\n')) {
          const line = chunk.trim();
          if (!line.startsWith('data:')) continue;
          try {
            const event = JSON.parse(line.slice(5).trim()) as { type?: string; data?: ManagedTelemetryEvidence };
            if (event.type === 'telemetry' && event.data) setTelemetry(event.data);
          } catch { /* 忽略非 JSON 事件 */ }
        }
        buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
      }
      message.success('慢请求数据已更新');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setRefreshingSlow(false);
    }
  }

  const activeIncidents = useMemo(
    () => incidents.filter(item => item.status === 'awaiting_approval' || item.status === 'open'),
    [incidents],
  );

  const openCases = useMemo(
    () => cases.filter(item => item.status !== 'user_resolved' && !item.archived),
    [cases],
  );

  // 合并等待处理队列（活跃告警优先，去重关联 case_id，最多 5 条）
  const queueItems = useMemo(() => {
    const linkedCaseIds = new Set(activeIncidents.map(i => i.case_id).filter(Boolean));
    const list: {
      key: string;
      severity?: string;
      title: string;
      siteName: string;
      status: string;
      at?: string;
      steps: CaseThreadItem[];
      to: string;
      actionLabel?: string;
    }[] = activeIncidents.map(inc => {
      const act = incidentAction(inc, canWrite);
      return {
        key: `inc:${inc.id}`,
        severity: inc.severity,
        title: inc.classification,
        siteName: inc.site_name,
        status: inc.status,
        at: inc.opened_at,
        steps: incidentMiniSteps(inc.status),
        to: act.to,
        actionLabel: act.label,
      };
    });
    for (const c of openCases) {
      if (linkedCaseIds.has(c.id)) continue;
      list.push({
        key: `case:${c.id}`,
        severity: c.severity,
        title: c.title || '未命名问题',
        siteName: c.site_name || '未绑定站点',
        status: c.status,
        at: c.updated_at || c.created_at,
        steps: caseMiniSteps(c.status),
        to: `/issues/${c.id}`,
      });
    }
    return list.slice(0, 5);
  }, [activeIncidents, openCases, canWrite]);

  // 汇总右侧站点状态列表
  const fleetRows = useMemo<FleetSite[]>(() => {
    if (fleet.length) return fleet;
    return sites.map(site => ({
      id: site.id,
      name: site.name,
      history: site.probe_history || site.http_monitor?.probe_history || [],
      node: site.id === siteId ? node : undefined,
    }));
  }, [fleet, sites, siteId, node]);

  const activeBySite = useMemo(() => {
    const map = new Map<string, ManagedIncident>();
    for (const inc of activeIncidents) {
      if (!map.has(inc.site_id)) map.set(inc.site_id, inc);
    }
    return map;
  }, [activeIncidents]);

  const currentSite = useMemo(() => {
    const fromList = sites.find(s => s.id === siteId);
    if (siteDetail && siteDetail.id === siteId) return { ...fromList, ...siteDetail };
    return fromList || null;
  }, [sites, siteDetail, siteId]);

  const probePoints = useMemo(() => {
    const base = currentSite?.probe_history || [];
    const mon = currentSite?.http_monitor?.probe_history || [];
    return mon.length >= base.length ? mon : base;
  }, [currentSite]);

  const latestProbe = probePoints.length ? probePoints[probePoints.length - 1] : undefined;

  const containers: ManagedContainer[] = useMemo(
    () => (node?.containers?.length ? node.containers : topology?.containers || []),
    [node?.containers, topology?.containers],
  );
  const runningContainers = containers.filter(c => c.status === 'running').length;

  const siteIncidents = useMemo(
    () => (siteId ? incidents.filter(item => item.site_id === siteId) : incidents),
    [incidents, siteId],
  );
  const siteCases = useMemo(
    () => (siteId ? cases.filter(item => item.site_id === siteId) : cases),
    [cases, siteId],
  );

  const activeTopology = topology || telemetry?.topology;
  const httpStats = telemetry?.http || activeTopology?.http || fleet.find(item => item.id === currentSite?.id)?.http;
  const slowRoutes = (httpStats?.slow_routes || []).slice(0, 5);

  const totalSites = fleetRows.length || sites.length;
  const pendingCount = activeIncidents.length + openCases.filter(c => !activeIncidents.some(i => i.case_id === c.id)).length;
  const summaryLine = loadingSites && !totalSites
    ? '正在同步站点与告警态势…'
    : !totalSites
      ? '尚未登记任何站点。'
      : pendingCount > 0
        ? `${totalSites} 个站点在守护中，${pendingCount} 个问题等待处理。`
        : `${totalSites} 个站点在守护中，当前运行平稳。`;

  const isEmpty = canWrite && !loadingSites && !sitesError && !sites.length && !fleet.length;

  return (
    <div className="home-page">
      <PageHeader
        title="指挥台"
        meta={guest ? <StatusTag status="info" label="访客只读" /> : undefined}
        description={summaryLine}
        actions={
          <Space wrap size={8}>
            <Button
              type="text"
              size="small"
              icon={<ReloadOutlined />}
              onClick={() => {
                void loadWorkspace();
                if (siteId) void loadSiteLive(siteId);
              }}
            >
              刷新
            </Button>
            {canWrite && (
              <>
                <Button type="text" size="small" icon={<KeyOutlined />} onClick={() => setCredentialsOpen(true)}>
                  租户凭据
                </Button>
                <Button type="primary" icon={<PlusOutlined />} onClick={() => setWizardOpen(true)}>
                  接入新服务器
                </Button>
              </>
            )}
          </Space>
        }
      />

      {guest && (
        <div className="home-notice-wrap">
          <NoticeBanner>当前展示教学站点，访客可以查看告警、查阅手册和提问。</NoticeBanner>
        </div>
      )}

      {isEmpty ? (
        <section className="home-empty" aria-label="开始使用">
          <h2 className="home-empty-title">登记第一个网站，开始守护。</h2>
          <p className="home-empty-desc">
            添加站点地址后即可定时巡检；接入 Agent 后，出现告警时可自动拉取日志并生成排查证据链。
          </p>
          <div className="home-empty-actions">
            <Button type="primary" onClick={() => navigate('/websites?create=1')}>
              添加网站
            </Button>
            <Button onClick={() => setWizardOpen(true)}>
              接入 Agent
            </Button>
          </div>
        </section>
      ) : (
        <div className="home-grid">
          {/* 左 8/12：等待处理队列 + 最近动态（无卡片，靠分隔线与留白分区） */}
          <div className="home-main-col">
            <section className="home-section" aria-label="等待处理">
              <div className="home-sec-head">
                <h2 className="home-sec-title">等待处理</h2>
                <button
                  type="button"
                  className="home-sec-link"
                  onClick={() => navigate('/managed?view=incidents')}
                >
                  全部 <RightOutlined />
                </button>
              </div>

              {loadingIncidents && !queueItems.length ? (
                <Skeleton active title={false} paragraph={{ rows: 3 }} />
              ) : queueItems.length > 0 ? (
                <div className="home-queue" role="list">
                  {queueItems.map(item => (
                    <div
                      key={item.key}
                      role="listitem"
                      className={`home-queue-row is-${severityTone(item.severity)}`}
                    >
                      <button
                        type="button"
                        className="home-queue-main"
                        onClick={() => navigate(item.to)}
                      >
                        <div className="home-queue-top">
                          {item.severity && <SeverityTag value={item.severity} />}
                          <strong className="home-queue-title">{item.title}</strong>
                          <span className="home-queue-site">{item.siteName}</span>
                        </div>
                        <div className="home-queue-meta">
                          <CaseThread items={item.steps} size="mini" />
                          {item.at && <span className="home-queue-time">{relativeTime(item.at)}</span>}
                        </div>
                      </button>
                      <div className="home-queue-right">
                        <StatusTag status={item.status} />
                        {item.actionLabel && (
                          <Button type="link" size="small" onClick={() => navigate(item.to)}>
                            {item.actionLabel}
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="home-quiet-empty">当前没有等待处理的告警或问题。</p>
              )}
            </section>

            <section className="home-section home-activity-section" aria-label="最近动态">
              <div className="home-sec-head">
                <h2 className="home-sec-title">最近动态</h2>
                <button type="button" className="home-sec-link" onClick={() => navigate('/events')}>
                  全部事件 <RightOutlined />
                </button>
              </div>

              {loadingActivity && !activity.length ? (
                <Skeleton active title={false} paragraph={{ rows: 3 }} />
              ) : activity.length > 0 ? (
                <ol className="home-activity-list">
                  {activity.slice(0, 8).map(item => (
                    <li key={`${item.siteId}:${item.kind}:${item.id}`} className="home-activity-row">
                      <button
                        type="button"
                        className="home-activity-btn"
                        onClick={() =>
                          navigate(
                            item.case_id && item.kind === 'http_incident'
                              ? `/issues/${item.case_id}`
                              : `/websites/${item.siteId}?tab=history`,
                          )
                        }
                      >
                        <time className="home-activity-time">{formatClock(item.at)}</time>
                        <span className="home-activity-kind">{activityLabels[item.kind] || item.kind}</span>
                        <span className="home-activity-desc">
                          <strong>{item.siteName}</strong>{' '}
                          {item.detail.title || item.detail.label || activityLabels[item.kind] || item.kind}
                        </span>
                      </button>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="home-quiet-empty">暂无最近动态记录。</p>
              )}
            </section>
          </div>

          {/* 右 4/12：站点状态条 + 当前站点慢接口 Top 5 与缩略拓扑 */}
          <aside className="home-side-col">
            <section
              className="home-section"
              aria-label={loadingFleet && !fleetRows.length ? '正在加载站点健康态势' : '站点 SLA 脉冲条'}
            >
              <div className="home-sec-head">
                <h2 className="home-sec-title">站点状态</h2>
                <button type="button" className="home-sec-link" onClick={() => navigate('/websites')}>
                  管理站点 <RightOutlined />
                </button>
              </div>

              {loadingFleet && !fleetRows.length ? (
                <Skeleton active title={false} paragraph={{ rows: 3 }} />
              ) : fleetRows.length > 0 ? (
                <div className="home-status-list">
                  {fleetRows.map(site => {
                    const inc = activeBySite.get(site.id);
                    const matchedSite = sites.find(item => item.id === site.id);
                    const latest = site.history.at(-1);
                    const isOffline = Boolean(site.node?.provisioned && !site.node.online);
                    const containerBroken = Boolean(site.node?.containers?.some(c => c.status !== 'running'));
                    const isSevereIncident = Boolean(inc && ['P0', 'P1'].includes(String(inc.severity || '').toUpperCase()));
                    const isErr =
                      isSevereIncident ||
                      isOffline ||
                      containerBroken ||
                      latest?.state === 'abnormal' ||
                      Boolean(latest?.timed_out) ||
                      Boolean(latest?.http_status && latest.http_status >= 500);
                    const isWarn =
                      !isErr &&
                      (Boolean(inc) ||
                        (matchedSite?.open_count || 0) > 0 ||
                        (typeof latest?.elapsed_ms === 'number' && latest.elapsed_ms >= 1000) ||
                        (typeof site.http?.slow_routes?.[0]?.p95_seconds === 'number' &&
                          site.http.slow_routes[0].p95_seconds >= 1));
                    const statusKey = isErr ? 'err' : isWarn ? 'warn' : 'healthy';
                    const statusLabel = isErr ? '故障' : isWarn ? '待处理' : '正常';
                    return (
                      <StatusStrip
                        key={site.id}
                        name={site.name}
                        slots={probesToStripSlots(site.history)}
                        status={statusKey}
                        statusLabel={statusLabel}
                        selected={site.id === siteId}
                        onSelect={() => setSiteId(site.id)}
                      />
                    );
                  })}
                </div>
              ) : (
                <p className="home-quiet-empty">暂无站点状态数据。</p>
              )}
            </section>

            {currentSite && (
              <section className="home-section home-current-section" aria-label="当前站点">
                <div className="home-current-head">
                  <span className="home-current-label">当前站点</span>
                  <Select
                    aria-label="选择工作台站点"
                    size="small"
                    value={siteId}
                    onChange={setSiteId}
                    className="home-site-select"
                    options={sites.map(item => ({ value: item.id, label: item.name }))}
                  />
                  <div className="home-current-links">
                    <Button type="link" size="small" onClick={() => navigate(`/websites/${currentSite.id}`)}>
                      监控
                    </Button>
                    <Button
                      type="link"
                      size="small"
                      onClick={() => triggerCopilot('', true)}
                    >
                      排查
                    </Button>
                  </div>
                </div>

                {/* 慢接口 Top 5 */}
                <div className="home-subblock">
                  <div className="home-subblock-head">
                    <h3>慢接口 Top 5</h3>
                    {node?.online && canWrite && (
                      <Button
                        type="link"
                        size="small"
                        loading={refreshingSlow}
                        onClick={() => void refreshSlowMetrics()}
                      >
                        刷新采集
                      </Button>
                    )}
                  </div>
                  {slowRoutes.length > 0 ? (
                    <ul className="home-slow-list">
                      {slowRoutes.map(row => (
                        <li key={row.path} className="home-slow-item">
                          <button
                            type="button"
                            className="home-slow-btn"
                            onClick={() =>
                              triggerCopilot(
                                `接口 ${row.path} 当前 P95 为 ${row.p95_seconds.toFixed(2)} 秒，请分析瓶颈并给出排查建议。`,
                                true,
                              )
                            }
                          >
                            <code className="home-slow-path">{row.path}</code>
                            <span className={`home-slow-val mono ${row.p95_seconds >= 1 ? 'is-warn' : ''}`}>
                              {row.p95_seconds.toFixed(2)}s
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="home-quiet-empty">暂无慢接口采样数据。</p>
                  )}
                </div>

                {/* 精简链路拓扑摘要（字号 >= 12px，无缩放裁切；点击用 Drawer 展开完整监控与拓扑） */}
                <div className="home-subblock">
                  <div className="home-subblock-head">
                    <h3>服务拓扑</h3>
                    <button type="button" className="home-sec-link" onClick={() => setDetailsOpen(true)}>
                      展开完整视图 <RightOutlined />
                    </button>
                  </div>
                  <button
                    type="button"
                    className="home-topo-summary"
                    onClick={() => setDetailsOpen(true)}
                    aria-label="展开完整服务拓扑与资源曲线"
                  >
                    <span className="home-topo-node">
                      <i
                        className={`home-topo-dot is-${latestProbe?.state === 'abnormal' || latestProbe?.timed_out ? 'err' : latestProbe?.state === 'normal' ? 'ok' : 'muted'}`}
                        aria-hidden="true"
                      />
                      <span className="home-topo-name">外部入口</span>
                      <span className="home-topo-meta mono">
                        {latestProbe?.http_status
                          ? `HTTP ${latestProbe.http_status}`
                          : latestProbe?.timed_out
                            ? '超时'
                            : '待采样'}
                      </span>
                    </span>
                    <span className="home-topo-arrow" aria-hidden="true">→</span>
                    <span className="home-topo-node">
                      <i
                        className={`home-topo-dot is-${slowRoutes.some(r => r.p95_seconds >= 1) ? 'warn' : 'ok'}`}
                        aria-hidden="true"
                      />
                      <span className="home-topo-name">网关路由</span>
                      <span className="home-topo-meta mono">
                        {slowRoutes.length ? `${slowRoutes.length} 条慢接口` : '正常转发'}
                      </span>
                    </span>
                    <span className="home-topo-arrow" aria-hidden="true">→</span>
                    <span className="home-topo-node">
                      <i
                        className={`home-topo-dot is-${containers.some(c => c.status !== 'running') ? 'err' : node?.online ? 'ok' : 'muted'}`}
                        aria-hidden="true"
                      />
                      <span className="home-topo-name">应用容器</span>
                      <span className="home-topo-meta mono">
                        {containers.length
                          ? `${runningContainers}/${containers.length} 运行中`
                          : node?.online
                            ? 'Agent 在线'
                            : '待接入'}
                      </span>
                    </span>
                  </button>
                </div>
              </section>
            )}
          </aside>
        </div>
      )}

      {/* 站点完整态势抽屉（按需展开资源曲线、完整拓扑、慢请求与记录） */}
      <Drawer
        title={currentSite ? `${currentSite.name} · 站点完整视图` : '站点态势'}
        extra={
          currentSite ? (
            <Space size={8}>
              {canWrite && node?.online && (
                <Button size="small" icon={<FileTextOutlined />} onClick={() => setLogsOpen(true)}>
                  远程日志
                </Button>
              )}
              {canWrite && (
                <Button
                  size="small"
                  icon={<ApiOutlined />}
                  onClick={() =>
                    node?.provisioned
                      ? modal.confirm({
                          title: '轮换 Node Agent 凭据？',
                          content: '旧连接将失效，需要用新配置更新目标机 /etc/opspilot-agent/agent.yaml。',
                          okText: '确认轮换',
                          onOk: provisionAgent,
                        })
                      : void provisionAgent()
                  }
                >
                  {node?.provisioned ? '轮换 Agent' : '接入 Agent'}
                </Button>
              )}
              <Button
                size="small"
                type="primary"
                onClick={() => {
                  setDetailsOpen(false);
                  navigate(`/websites/${currentSite.id}`);
                }}
              >
                打开站点页
              </Button>
            </Space>
          ) : null
        }
        open={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        size="large"
        destroyOnHidden
      >
        <div className="home-drawer-body">
          {loadingSites ? (
            <Skeleton active paragraph={{ rows: 6 }} />
          ) : !currentSite ? (
            <Empty description="尚未选择站点" />
          ) : (
            <>
              <p className="home-drawer-summary" aria-label="站点关键指标">
                <span>Agent：{node?.online ? '在线' : '未连接'}</span>
                <span>·</span>
                <span>容器 {runningContainers}/{containers.length} 运行</span>
                <span>·</span>
                <span>{siteIncidents.length} 条告警</span>
                <span>·</span>
                <span>{currentSite.open_count ?? siteCases.length} 个待处理问题</span>
                {topologyUpdatedAt && (
                  <>
                    <span>·</span>
                    <span>拓扑更新 {formatTime(topologyUpdatedAt)}</span>
                  </>
                )}
              </p>

              <MetricMonitorPanel
                siteId={currentSite.id}
                siteName={currentSite.name}
                compact
                onAskCopilot={q => triggerCopilot(q, true)}
              />

              <section className="home-drawer-sec">
                <div className="home-subblock-head">
                  <h3>服务链路拓扑</h3>
                  {node?.online && (
                    <Button
                      size="small"
                      type="link"
                      onClick={() => triggerCopilot('请根据当前站点拓扑和容器运行态，评估潜在单点或配置风险。', true)}
                    >
                      交给助手体检
                    </Button>
                  )}
                </div>
                <SiteTopologyGraph
                  siteName={currentSite.name}
                  siteUrl={currentSite.url}
                  latestProbe={latestProbe}
                  node={node}
                  topology={activeTopology}
                  containers={containers}
                  dependencies={currentSite.dependencies}
                  techTags={[currentSite.framework, currentSite.deployment, currentSite.database, currentSite.versions].filter(
                    (val): val is string => Boolean(val),
                  )}
                  onAskCopilot={q => triggerCopilot(q, true)}
                />
              </section>

              <Tabs
                size="small"
                items={[
                  {
                    key: 'perf',
                    label: `慢接口（${slowRoutes.length}）`,
                    children: slowRoutes.length > 0 ? (
                      <SlowRoutesBarList
                        httpStats={httpStats}
                        slowRoutes={slowRoutes}
                        onAskCopilot={row =>
                          triggerCopilot(
                            `接口 ${row.path} 当前 P95 为 ${row.p95_seconds.toFixed(3)} 秒，请帮我分析瓶颈与优化建议。`,
                            true,
                          )
                        }
                      />
                    ) : (
                      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无慢接口采样" />
                    ),
                  },
                  {
                    key: 'records',
                    label: `告警与问题（${siteIncidents.length + siteCases.length}）`,
                    children: (
                      <div className="home-drawer-records">
                        {siteIncidents.length > 0 && (
                          <Table
                            size="small"
                            rowKey="id"
                            pagination={false}
                            dataSource={siteIncidents.slice(0, 5)}
                            columns={[
                              {
                                title: '告警',
                                dataIndex: 'classification',
                                render: (text: string, row: ManagedIncident) => (
                                  <Button type="link" size="small" onClick={() => navigate(`/managed?incident=${row.id}`)}>
                                    {text}
                                  </Button>
                                ),
                              },
                              { title: '级别', dataIndex: 'severity', width: 72, render: (v: string) => <SeverityTag value={v} /> },
                              { title: '状态', dataIndex: 'status', width: 110, render: (v: string) => <StatusTag status={v} /> },
                            ]}
                          />
                        )}
                        {siteCases.length > 0 && (
                          <Table
                            size="small"
                            rowKey="id"
                            pagination={false}
                            dataSource={siteCases.slice(0, 5)}
                            columns={[
                              {
                                title: '问题',
                                dataIndex: 'title',
                                render: (text: string, row: PersonalCase) => (
                                  <Button type="link" size="small" onClick={() => navigate(`/issues/${row.id}`)}>
                                    {text || '未命名问题'}
                                  </Button>
                                ),
                              },
                              { title: '级别', dataIndex: 'severity', width: 72, render: (v?: string) => <SeverityTag value={v} /> },
                              { title: '状态', dataIndex: 'status', width: 110, render: (v: string) => <StatusTag status={v} /> },
                            ]}
                          />
                        )}
                        {!siteIncidents.length && !siteCases.length && (
                          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无告警或问题记录" />
                        )}
                      </div>
                    ),
                  },
                ]}
              />
            </>
          )}
        </div>
      </Drawer>

      {/* 弹窗组：保持全部原有功能不变 */}
      <Modal
        open={registerOpen}
        destroyOnHidden
        title="添加网站"
        footer={null}
        onCancel={() => setRegisterOpen(false)}
      >
        <Form
          form={registerForm}
          layout="vertical"
          onFinish={async values => {
            try {
              const created = await post<Site>('/api/support/sites', values);
              registerForm.resetFields();
              setRegisterOpen(false);
              await loadWorkspace();
              setSiteId(created.id);
              message.success('站点已添加，可继续接入 Agent');
            } catch (e) {
              message.error((e as Error).message);
            }
          }}
        >
          <Form.Item label="站点名称" name="name" rules={[{ required: true, message: '请输入站点名称' }]}>
            <Input placeholder="例如：个人博客 / 线上商城" />
          </Form.Item>
          <Form.Item label="健康检查 URL" name="url" rules={[{ required: true, message: '请输入健康检查地址' }]}>
            <Input placeholder="https://example.com/health" />
          </Form.Item>
          <Button htmlType="submit" type="primary" block>
            添加网站
          </Button>
        </Form>
      </Modal>

      <AgentConfigModal config={agentConfig} onClose={() => setAgentConfig('')} />
      {wizardOpen && (
        <AgentOnboardingWizard
          close={() => setWizardOpen(false)}
          completed={id => {
            setWizardOpen(false);
            setSiteId(id);
            void loadWorkspace();
          }}
        />
      )}
      {guardSite && (
        <Modal title="站点自治与静默" open onCancel={() => setGuardSite(undefined)} footer={null}>
          <GuardrailPanel siteId={guardSite} readOnly={!canWrite} />
        </Modal>
      )}
      <TenantCredentialsModal open={credentialsOpen} onClose={() => setCredentialsOpen(false)} readOnly={!canWrite} />
      <RemoteLogsModal
        open={logsOpen}
        siteId={siteId}
        siteName={currentSite?.name}
        onClose={() => setLogsOpen(false)}
        onAskCopilot={prompt => triggerCopilot(prompt, true)}
      />
    </div>
  );
}
