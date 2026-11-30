import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App,
  Badge,
  Button,
  Card,
  Drawer,
  Empty,
  Form,
  Input,
  Modal,
  Progress,
  Select,
  Skeleton,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import {
  AlertOutlined,
  ApiOutlined,
  ArrowRightOutlined,
  CheckCircleOutlined,
  CodeOutlined,
  DeploymentUnitOutlined,
  FileTextOutlined,
  KeyOutlined,
  PlusOutlined,
  ReloadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { api, formatTime, post, savedAuth } from './api';
import type { PageData, PersonalCase, Site } from './types';
import ProbeTrendChart from './ProbeTrendChart';
import StatusTag, { SeverityTag } from './StatusTag';
import SiteFleet, {type FleetSite} from './SiteFleet';
import AgentOnboardingWizard,{GuardrailPanel} from './AgentOnboardingWizard';
import {useControl} from './controlState';
import { useAssistant } from './assistantContext';
import { AgentConfigModal, RemoteLogsModal, TenantCredentialsModal } from './ManagedCredentialsModal';
import { SiteTopologyGraph, SlowRoutesBarList } from './SiteTopologyView';
import {
  MANAGED_ACTIONS,
  MANAGED_API,
  incidentAction,
  managedStateColor,
  managedStateLabel,
  type ManagedContainer,
  type ManagedIncident,
  type ManagedNode,
  type ManagedTelemetryEvidence,
  type ManagedTicket,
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

function gaugeColor(value?: number) {
  if (typeof value !== 'number') return 'var(--accent)';
  if (value >= 85) return 'var(--err)';
  if (value >= 70) return 'var(--warn)';
  return 'var(--ok)';
}

export default function Home({
  navigate,
  canWrite,
  openPin,
  pinned,
}: {
  navigate: (path: string) => void;
  canWrite: boolean;
  openPin: () => void;
  pinned: boolean;
}) {
  const { message, modal } = App.useApp();
  const guest = !!savedAuth()?.is_guest;
  const {open:openAssistant,setSite:setAssistantSite}=useAssistant();

  const [sites, setSites] = useState<Site[]>([]);
  const [loadingSites, setLoadingSites] = useState(true);
  const [siteId, setSiteId] = useState<string>();
  const [siteDetail, setSiteDetail] = useState<Site | null>(null);
  const [node, setNode] = useState<ManagedNode | undefined>();
  const [topology, setTopology] = useState<ManagedTopology['data'] | undefined>();
  const [topologyUpdatedAt, setTopologyUpdatedAt] = useState<string>();
  const [incidents, setIncidents] = useState<ManagedIncident[]>([]);
  const [featuredIncident, setFeaturedIncident] = useState<ManagedIncident | null>(null);
  const [cases, setCases] = useState<PersonalCase[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [loadingActivity,setLoadingActivity]=useState(true);
  const [loadingIncidents,setLoadingIncidents]=useState(true);
  const [loadingFleet,setLoadingFleet]=useState(true);
  const [sitesError,setSitesError]=useState(false);
  const [telemetry, setTelemetry] = useState<ManagedTelemetryEvidence | null>(null);
  const [managedReadable, setManagedReadable] = useState<boolean>(canWrite || guest);
  const [fleet,setFleet]=useState<FleetSite[]>([]);
  const [detailsOpen,setDetailsOpen]=useState(false);

  const [registerOpen, setRegisterOpen] = useState(false);
  const [wizardOpen,setWizardOpen]=useState(false);
  const [guardSite,setGuardSite]=useState<string>();
  const guard=useControl();
  const [credentialsOpen, setCredentialsOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [agentConfig, setAgentConfig] = useState('');
  const [proposalOpen, setProposalOpen] = useState(false);
  const [proposalBusy, setProposalBusy] = useState(false);
  const [refreshingSlow, setRefreshingSlow] = useState(false);
  const [registerForm] = Form.useForm();
  const [proposalForm] = Form.useForm();

  const triggerCopilot = useCallback((text: string, preferTelemetry = true) => {
    openAssistant({question:text,siteId,telemetry:preferTelemetry});
  }, [openAssistant,siteId]);
  useEffect(()=>{setAssistantSite(siteId);},[siteId,setAssistantSite]);
  useEffect(()=>{
    const controller=new AbortController();
    const refresh=()=>api<FleetSite[]>(`${MANAGED_API}/overview`,{signal:controller.signal})
      .then(rows=>{if(!controller.signal.aborted&&Array.isArray(rows))setFleet(rows);}).catch(()=>{})
      .finally(()=>{if(!controller.signal.aborted)setLoadingFleet(false);});
    void refresh();const timer=window.setInterval(refresh,10000);
    return ()=>{controller.abort();window.clearInterval(timer);};
  },[]);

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
      api<{events: Activity[]}>('/api/maintenance/activity', { signal })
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
      } catch {
        // 站点详情非关键阻塞项，保留列表概要
      }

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

  const activeIncidents = useMemo(
    () => incidents.filter(item => item.status === 'awaiting_approval' || item.status === 'open'),
    [incidents],
  );

  const primaryIncidentId = useMemo(() => {
    const forSite = activeIncidents.find(item => item.site_id === siteId);
    return (forSite || activeIncidents[0])?.id;
  }, [activeIncidents, siteId]);

  useEffect(() => {
    if (!primaryIncidentId || (!canWrite && !managedReadable)) {
      setFeaturedIncident(null);
      return;
    }
    const controller = new AbortController();
    const fetchDetail = () =>
      api<ManagedIncident>(`${MANAGED_API}/incidents/${primaryIncidentId}`, { signal: controller.signal })
        .then(data => {
          if (!controller.signal.aborted) setFeaturedIncident(data);
        })
        .catch(() => {});
    void fetchDetail();
    const timer = window.setInterval(() => void fetchDetail(), 3500);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [primaryIncidentId, canWrite, managedReadable]);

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
              log_sources: {
                nginx_error: '/var/log/nginx/error.log',
                nginx_access: '/var/log/nginx/access.log',
              },
              temp_log_cleanup_dirs: [],
            },
          },
          null,
          2,
        ),
      );
      void loadSiteLive(siteId);
    } catch (e) {
      message.error((e as Error).message);
    }
  }

  async function decideTicket(ticket: ManagedTicket, approved: boolean) {
    try {
      const updated = await post<ManagedTicket>(`${MANAGED_API}/approvals/${ticket.id}/decision`, { approved });
      setFeaturedIncident(prev => (prev ? { ...prev, ticket: updated } : prev));
      message.success(approved ? '已批准修复，系统正在执行防漂移重检与自愈' : '已拒绝此修复建议');
      if (siteId) void loadSiteLive(siteId);
    } catch (e) {
      message.error((e as Error).message);
    }
  }

  async function submitProposal(values: { action: string; target?: string }) {
    if (!featuredIncident) return;
    setProposalBusy(true);
    try {
      const ticket = await post<ManagedTicket>(`${MANAGED_API}/incidents/${featuredIncident.id}/approval-request`, {
        action: values.action,
        target: values.target || undefined,
      });
      setFeaturedIncident(prev => (prev ? { ...prev, status: 'awaiting_approval', ticket } : prev));
      setProposalOpen(false);
      proposalForm.resetFields();
      message.success('已生成受控修复审批单，核对状态 Hash 后即可批准');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setProposalBusy(false);
    }
  }

  async function refreshSlowMetrics() {
    if (!siteId || !node?.online || refreshingSlow) return;
    setRefreshingSlow(true);
    try {
      const response = await fetch(`${MANAGED_API}/sites/${siteId}/assist`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${savedAuth()?.access_token || ''}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question: '仅汇总当前站点 Nginx 慢接口与状态码分布。' }),
      });
      if (!response.ok || !response.body) throw new Error('暂无法拉取慢请求统计');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            if (!frame.startsWith('data: ')) continue;
            const event = JSON.parse(frame.slice(6));
            if (event.type === 'evidence') {
              setTelemetry(event.data);
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
      message.success('已刷新最新 Nginx 慢请求与指标快照');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setRefreshingSlow(false);
    }
  }

  const currentSite = useMemo(
    () => siteDetail || sites.find(item => item.id === siteId),
    [siteDetail, sites, siteId],
  );

  const probePoints = useMemo(() => {
    const base = currentSite?.probe_history || [];
    const mon = currentSite?.http_monitor?.probe_history || [];
    const seen = new Set<string>();
    return [...base, ...mon].filter(item => {
      const key = `${item.collected_at}:${item.http_status}:${item.elapsed_ms}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [currentSite]);

  const latestProbe =
    currentSite?.http_monitor?.last_result ||
    (probePoints.length ? probePoints[probePoints.length - 1] : undefined) ||
    currentSite?.health_check;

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
    () => (siteId ? cases.filter(c => !c.site_id || c.site_id === siteId) : cases),
    [cases, siteId],
  );

  const httpStats = telemetry?.http;
  const slowRoutes = httpStats?.slow_routes || [];
  const metrics = node?.metrics || telemetry?.metrics;
  const featuredAction = featuredIncident && incidentAction(featuredIncident,canWrite);
  const activeTopology = topology || telemetry?.topology;

  return (
    <div className="v2-workbench operations-dashboard">
      {/* 1. 精简指挥台页头：只读态隐藏不可用写操作，避免满屏灰按钮 */}
      <header className="ops-dash-head">
        <div className="ops-dash-title">
          <h1>
            指挥台
            {guest && <Tag>访客只读</Tag>}
          </h1>
          <p>实时观测站点运行态势、链路拓扑与受控自愈</p>
        </div>
        <Space wrap size={8}>
          <Button
            icon={<ReloadOutlined />}
            onClick={() => {
              void loadWorkspace();
              if (siteId) void loadSiteLive(siteId);
            }}
          >
            刷新
          </Button>
          <Button className="desktop-pin" icon={<RobotOutlined />} onClick={openPin}>
            {pinned ? '恢复抽屉' : '钉选助手'}
          </Button>
          {canWrite && (
            <>
              <Button icon={<KeyOutlined />} onClick={() => setCredentialsOpen(true)}>
                租户凭据
              </Button>
              <Button type="primary" icon={<PlusOutlined />} onClick={() => setWizardOpen(true)}>
                接入新服务器
              </Button>
            </>
          )}
        </Space>
      </header>

      {guest && (
        <div className="ops-guest-inline" role="status">
          <i className="ops-guest-inline-dot" aria-hidden="true" />
          <span>当前为访客浏览模式：可全景查看站点态势与演示会话，配置凭据、接入 Agent 与审批执行需使用普通账号登录。</span>
        </div>
      )}

      {/* 2. KPI 概览 + 活跃告警 + 精简站点态势卡片 + SLA 脉冲 */}
      <SiteFleet
          sites={
            fleet.length
              ? fleet
              : sites.map(site => ({
                  id: site.id,
                  name: site.name,
                  history: site.probe_history || site.http_monitor?.probe_history || [],
                  node: site.id === siteId ? node : undefined,
                }))
          }
          incidents={incidents}
          loading={(loadingSites||loadingFleet)&&!fleet.length&&!sites.length}
          unavailable={sitesError&&!fleet.length}
          selectedSiteId={siteId}
          canWrite={canWrite}
          onSelectSite={id => setSiteId(id)}
          onDetail={id => {
            setSiteId(id);
            setDetailsOpen(true);
          }}
          onGuardrails={setGuardSite}
          onOpenAction={navigate}
          onAskSite={(id, name) =>
            openAssistant({
              siteId: id,
              telemetry: true,
              question: `请结合当前指标与日志，帮我快速巡检 ${name} 的运行状态与隐患。`,
            })
          }
          priority={
            <>
              {loadingIncidents&&<Card size="small" aria-label="正在加载告警"><Skeleton active title={false} paragraph={{rows:1}}/></Card>}
              {featuredIncident && featuredAction && (
                <section className="v2-alert-banner" aria-label="活跃告警与审批">
                  <div className="v2-alert-head">
                    <Space wrap size={8}>
                      <AlertOutlined className="v2-alert-icon" />
                      <Tag color={featuredIncident.severity === 'P0' ? 'red' : 'orange'}>{featuredIncident.severity}</Tag>
                      <strong>
                        {featuredIncident.site_name} · {featuredIncident.classification}
                      </strong>
                      <Tag color={managedStateColor(featuredIncident.status)}>
                        {managedStateLabel(featuredIncident.status)}
                      </Tag>
                      {featuredIncident.email_sent && <Tag color="blue">已发 SMTP 告警</Tag>}
                    </Space>
                    <Button
                      type="link"
                      size="small"
                      onClick={() => navigate(featuredAction.to)}
                    >
                      {featuredAction.label} <ArrowRightOutlined />
                    </Button>
                  </div>
                  <p className="v2-alert-summary">
                    {featuredIncident.report?.summary || '已收集异常观测，请查看故障证据和当前处置状态。'}
                  </p>
                  {new Set(activeIncidents.map(item => item.site_id)).size > 1 && (
                    <p className="muted">
                      受影响站点 {Array.from(new Set(activeIncidents.map(item => item.site_name))).join('、')}
                    </p>
                  )}
                  <div className="v2-alert-footer">
                    {featuredIncident.ticket ? (
                      <>
                        <Space wrap size={8}>
                          <Tag
                            icon={<SafetyCertificateOutlined />}
                            color={managedStateColor(featuredIncident.ticket.status)}
                          >
                            {MANAGED_ACTIONS[featuredIncident.ticket.action] || featuredIncident.ticket.action}
                            {featuredIncident.ticket.params.target
                              ? ` (${featuredIncident.ticket.params.target})`
                              : ''}{' '}
                            · {managedStateLabel(featuredIncident.ticket.status)}
                          </Tag>
                          <Typography.Text code className="v2-hash-chip">
                            {featuredIncident.ticket.expected_state_hash.slice(0, 22)}…
                          </Typography.Text>
                        </Space>
                        <Space wrap>
                          {featuredIncident.ticket.status === 'pending' && canWrite && (
                            <>
                              <Button
                                type="primary"
                                danger
                                disabled={guard.global_readonly}
                                onClick={() =>
                                  modal.confirm({
                                    title: '批准此受控自愈动作？',
                                    content:
                                      '执行前系统将向 Node Agent 重新核对现场状态 Hash 与故障是否仍存在，若已人工修复将自动防漂移中止。',
                                    okText: '确认批准',
                                    onOk: () => decideTicket(featuredIncident.ticket!, true),
                                  })
                                }
                              >
                                批准修复（含防漂移预检）
                              </Button>
                              <Button onClick={() => void decideTicket(featuredIncident.ticket!, false)}>拒绝</Button>
                            </>
                          )}
                          <Button
                            icon={<RobotOutlined />}
                            onClick={() =>
                              openAssistant({
                                siteId: featuredIncident.site_id,
                                incidentId: featuredIncident.id,
                                question: `请结合现场告警「${featuredIncident.classification}」帮我解读根因与风险。`,
                              })
                            }
                          >
                            让助手解读
                          </Button>
                        </Space>
                      </>
                    ) : (
                      <Space wrap>
                        {featuredIncident.kind === 'application' && featuredIncident.status === 'open' && canWrite && (
                          <Button
                            type="primary"
                            disabled={guard.global_readonly}
                            onClick={() => setProposalOpen(true)}
                          >
                            发起受控自愈提案
                          </Button>
                        )}
                        <Button
                          icon={<RobotOutlined />}
                          onClick={() =>
                            openAssistant({
                              siteId: featuredIncident.site_id,
                              incidentId: featuredIncident.id,
                              question: `站点出现告警「${featuredIncident.classification}」，请帮我排查原因。`,
                            })
                          }
                        >
                          交给运维助手分析
                        </Button>
                      </Space>
                    )}
                  </div>
                </section>
              )}

              {!featuredIncident && fleet.some(site => site.node?.provisioned && !site.node.online) && (
                <Alert
                  type="error"
                  showIcon
                  title="Agent 离线"
                  description={fleet
                    .filter(site => site.node?.provisioned && !site.node.online)
                    .map(site => site.name)
                    .join('、')}
                  action={
                    <Button
                      onClick={() => {
                        const offline = fleet.find(site => site.node?.provisioned && !site.node.online);
                        if (offline) {
                          setSiteId(offline.id);
                          setDetailsOpen(true);
                        }
                      }}
                    >
                      查看站点
                    </Button>
                  }
                />
              )}
            </>
          }
        />

      {/* 3. 当前聚焦站点：统一选择器 + 实时链路拓扑与慢请求拆解 */}
      {!loadingSites && currentSite && (
        <section className="ops-focus-section" aria-label="选中站点实时拓扑与性能">
          <div className="ops-focus-bar">
            <div className="ops-focus-bar-left">
              <h2 className="ops-focus-bar-title">聚焦站点</h2>
              <Select
                aria-label="选择工作台站点"
                value={siteId}
                loading={loadingSites}
                placeholder="选择纳管站点"
                size="middle"
                style={{ minWidth: 200 }}
                onChange={setSiteId}
                options={sites.map(item => ({
                  value: item.id,
                  label: (
                    <Space size={8}>
                      <span>{item.name}</span>
                      {incidents.some(
                        i => i.site_id === item.id && (i.status === 'open' || i.status === 'awaiting_approval'),
                      ) && <Badge status="error" />}
                    </Space>
                  ),
                }))}
              />
              {currentSite.url && (
                <Typography.Text type="secondary" className="v2-site-url" copyable={{ text: currentSite.url }}>
                  {currentSite.url}
                </Typography.Text>
              )}
            </div>
            <Space wrap size={6}>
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
              <Button size="small" onClick={() => setDetailsOpen(true)}>
                完整态势
              </Button>
            </Space>
          </div>

          <div className="ops-home-focus-grid">
            <Card
              size="small"
              className="ops-focus-topo-card"
              title={
                <Space size={8} wrap>
                  <DeploymentUnitOutlined />
                  <span>实时链路拓扑</span>
                  {topologyUpdatedAt && <span className="muted">更新 {formatTime(topologyUpdatedAt)}</span>}
                </Space>
              }
              extra={
                <Button
                  size="small"
                  type="link"
                  icon={<RobotOutlined />}
                  onClick={() =>
                    triggerCopilot(`请结合 ${currentSite.name} 当前拓扑和容器状态，评估潜在单点或配置风险。`, true)
                  }
                >
                  拓扑体检
                </Button>
              }
            >
              <SiteTopologyGraph
                siteName={currentSite.name}
                siteUrl={currentSite.url}
                latestProbe={latestProbe}
                node={node}
                topology={activeTopology}
                containers={containers}
                dependencies={currentSite.dependencies}
                techTags={[
                  currentSite.framework,
                  currentSite.deployment,
                  currentSite.database,
                  currentSite.versions,
                ].filter((val): val is string => Boolean(val))}
                showContainerList={false}
              />
            </Card>

            <Card
              size="small"
              className="ops-focus-slow-card"
              title={
                <Space size={8}>
                  <CodeOutlined />
                  <span>慢请求 P95 拆解</span>
                </Space>
              }
              extra={
                node?.online && canWrite ? (
                  <Button
                    size="small"
                    icon={<ReloadOutlined />}
                    loading={refreshingSlow}
                    onClick={() => void refreshSlowMetrics()}
                  >
                    采集慢请求
                  </Button>
                ) : null
              }
            >
              {(() => {
                const focusHttp = httpStats || fleet.find(item => item.id === currentSite.id)?.http;
                const focusSlow = focusHttp?.slow_routes || [];
                if (focusSlow.length > 0) {
                  return (
                    <SlowRoutesBarList
                      httpStats={focusHttp}
                      slowRoutes={focusSlow}
                      onAskCopilot={row =>
                        triggerCopilot(
                          `接口 ${row.path} 当前 P95 为 ${row.p95_seconds.toFixed(3)} 秒${
                            typeof row.upstream_fraction === 'number'
                              ? `（上游耗时占比 ${Math.round(row.upstream_fraction * 100)}%）`
                              : ''
                          }，请帮我分析性能瓶颈与具体优化方向。`,
                          true,
                        )
                      }
                    />
                  );
                }
                return (
                  <div className="v2-placeholder-box">
                    <p className="muted">
                      {node?.online && canWrite
                        ? '点击右上角「采集慢请求」或直接提问运维助手，将从 Nginx 访问日志提取 P95/P99 与上游耗时占比。'
                        : '接入在线 Node Agent 并配置 nginx_access 日志源后，可在此实时拆解慢接口耗时瓶颈。'}
                    </p>
                    {node?.online && canWrite && (
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        icon={<RobotOutlined />}
                        onClick={() => triggerCopilot(`请分析 ${currentSite.name} 当前最慢接口及耗时分布。`, true)}
                      >
                        让助手分析慢接口
                      </Button>
                    )}
                  </div>
                );
              })()}
            </Card>
          </div>
        </section>
      )}

      {(loadingActivity||activity.length>0) && (
        <Card
          size="small"
          title="最近运维动态"
          extra={
            <Button type="link" size="small" onClick={() => navigate('/events')}>
              查看事件中心
            </Button>
          }
        >
          {loadingActivity?<Skeleton active title={false} paragraph={{rows:2}}/>:<div className="v2-activity-list">
            {activity.slice(0, 5).map(item => (
              <div className="v2-activity-row" key={item.id}>
                <Tag>{item.siteName}</Tag>
                <strong>{item.detail.title || item.detail.label || activityLabels[item.kind] || item.kind}</strong>
                <time>{formatTime(item.at)}</time>
              </div>
            ))}
          </div>}
        </Card>
      )}
      <Drawer title={currentSite?`${currentSite.name} · 站点态势`:'站点态势'} open={detailsOpen} onClose={()=>setDetailsOpen(false)} size="large" destroyOnHidden>
          <div className="v2-telemetry-col">
            {loadingSites ? (
              <Card>
                <Skeleton active paragraph={{ rows: 6 }} />
              </Card>
            ) : !currentSite ? (
              <Card className="v2-empty-hero">
                <Empty
                  description="还没有纳管任何网站。登记首个 Nginx + Docker Compose 站点后，即可实时观测水位、拓扑与 AI 自动排障。"
                >
                  <Space>
                    {canWrite && (
                      <Button type="primary" onClick={() => setRegisterOpen(true)}>
                        登记第一个站点
                      </Button>
                    )}
                    <Button onClick={() => navigate('/knowledge')}>浏览排障手册</Button>
                  </Space>
                </Empty>
              </Card>
            ) : (
              <>
                {/* 3.1 四格态势 KPI 条 */}
                <section className="v2-kpi-strip" aria-label="站点关键指标">
                  <div className="v2-kpi-tile">
                    <span className="v2-kpi-label">Node Agent 与容器</span>
                    <strong className="v2-kpi-value">
                      {containers.length ? `${runningContainers} / ${containers.length}` : node?.online ? '在线' : '未接入'}
                    </strong>
                    <span className="v2-kpi-sub">
                      {node?.last_heartbeat_at ? `心跳 ${formatTime(node.last_heartbeat_at)}` : '零入站出站 WSS 守护'}
                    </span>
                  </div>
                  <div className="v2-kpi-tile">
                    <span className="v2-kpi-label">外部 HTTP 探针</span>
                    <strong className="v2-kpi-value">
                      {latestProbe?.http_status
                        ? `HTTP ${latestProbe.http_status}`
                        : latestProbe?.state === 'normal'
                          ? '正常'
                          : node?.online
                            ? activeIncidents.some(i => i.site_id === currentSite.id)
                              ? '告警中'
                              : '运行中'
                            : '待探测'}
                    </strong>
                    <span className="v2-kpi-sub">
                      {probePoints.length
                        ? `近期正常率 ${Math.round((probePoints.filter(p => p.state === 'normal').length / probePoints.length) * 100)}%`
                        : node?.online
                          ? '每 5s 双通道探测 · 正常'
                          : '可至站点详情开启定时巡检'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className={`v2-kpi-tile is-clickable ${activeIncidents.length ? 'is-alert' : ''}`}
                    onClick={() => navigate('/managed?view=incidents')}
                  >
                    <span className="v2-kpi-label">活跃告警 / 待审批</span>
                    <strong className="v2-kpi-value">{activeIncidents.length}</strong>
                    <span className="v2-kpi-sub">
                      {activeIncidents.length ? '点击查看自愈与审批轨迹' : '当前运行平稳'}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="v2-kpi-tile is-clickable"
                    onClick={() => navigate(`/websites/${currentSite.id}`)}
                  >
                    <span className="v2-kpi-label">未归档问题 / 手册</span>
                    <strong className="v2-kpi-value">
                      {currentSite.open_count ?? siteCases.length} / {currentSite.doc_ids?.length || 0}
                    </strong>
                    <span className="v2-kpi-sub">点击管理站点档案与巡检</span>
                  </button>
                </section>

                {/* 3.2 主机实时资源水位 + HTTP 探测趋势 */}
                <div className="v2-dual-row">
                  <Card
                    size="small"
                    title={
                      <Space size={6}>
                        <ThunderboltOutlined />
                        <span>主机实时水位</span>
                      </Space>
                    }
                    extra={
                      metrics ? (
                        <Tag color="green">每 10s 心跳</Tag>
                      ) : canWrite ? (
                        <Button size="small" type="link" onClick={() => void provisionAgent()}>
                          去接入
                        </Button>
                      ) : null
                    }
                  >
                    {metrics ? (
                      <div className="v2-gauge-list">
                        {[
                          ['CPU 负载', metrics.cpu_pct],
                          ['内存占用', metrics.mem_pct],
                          ['磁盘使用率', metrics.disk_pct],
                        ].map(([label, val]) => {
                          const pct = typeof val === 'number' ? Number(val.toFixed(1)) : 0;
                          return (
                            <div key={String(label)} className="v2-gauge-row">
                              <div className="v2-gauge-head">
                                <span>{label}</span>
                                <strong className="mono">{typeof val === 'number' ? `${pct}%` : '—'}</strong>
                              </div>
                              <Progress
                                percent={pct}
                                showInfo={false}
                                size="small"
                                strokeColor={gaugeColor(typeof val === 'number' ? pct : undefined)}
                              />
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="v2-placeholder-box">
                        <p className="muted">
                          {guest
                            ? '当前示例站未绑定实时 Agent；登录普通账号并接入 Node Agent 后，可在此实时观测 CPU、内存与磁盘水位。'
                            : '接入轻量纯 Python Node Agent 后，将在此实时显示宿主机 CPU、内存与磁盘水位，并在高水位时自动上报。'}
                        </p>
                      </div>
                    )}
                  </Card>

                  <Card
                    size="small"
                    title="外部 HTTP 可用性与延迟趋势"
                    extra={
                      <Button size="small" type="link" onClick={() => navigate(`/websites/${currentSite.id}`)}>
                        探针配置
                      </Button>
                    }
                  >
                    {probePoints.length > 0 ? (
                      <ProbeTrendChart points={probePoints} />
                    ) : (
                      <div className="v2-placeholder-box">
                        <p className="muted">
                          {node?.online
                            ? '控制面每 5 秒执行双通道外部探针；如需持久化历史延迟折线，可在站点详情页开启定时 HTTP 巡检。'
                            : '暂无历史 HTTP 探测曲线。登记公开健康检查地址并开启定时巡检后即可展示。'}
                        </p>
                        {currentSite.url && (
                          <Button size="small" onClick={() => navigate(`/websites/${currentSite.id}`)}>
                            前往开启定时巡检
                          </Button>
                        )}
                      </div>
                    )}
                  </Card>
                </div>

                {/* 3.3 容器运行态 & Nginx / Compose 站点拓扑 */}
                <Card
                  size="small"
                  title={
                    <Space size={6}>
                      <DeploymentUnitOutlined />
                      <span>容器状态与站点全貌拓扑</span>
                    </Space>
                  }
                  extra={
                    <Space size={8}>
                      {topologyUpdatedAt && (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          拓扑更新 {formatTime(topologyUpdatedAt)}
                        </Typography.Text>
                      )}
                      {node?.online && (
                        <Button
                          size="small"
                          type="link"
                          icon={<RobotOutlined />}
                          onClick={() => triggerCopilot('请根据当前站点拓扑和容器运行态，评估潜在单点或配置风险。', true)}
                        >
                          拓扑体检
                        </Button>
                      )}
                    </Space>
                  }
                >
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
                  />
                </Card>

                {/* 3.4 接口性能慢请求 + 告警与问题记录 */}
                <Card size="small" className="v2-bottom-card">
                  <Tabs
                    size="small"
                    tabBarGutter={12}
                    tabBarExtraContent={
                      node?.online && canWrite ? (
                        <Button
                          size="small"
                          icon={<ReloadOutlined />}
                          loading={refreshingSlow}
                          onClick={() => void refreshSlowMetrics()}
                        >
                          采集慢请求
                        </Button>
                      ) : null
                    }
                    items={[
                      {
                        key: 'perf',
                        label: (
                          <Space size={6}>
                            <CodeOutlined />
                            <span className="detail-tab-full">接口性能与慢请求</span><span className="detail-tab-short">性能</span>
                            {slowRoutes.length > 0 && <Tag>{slowRoutes.length}</Tag>}
                          </Space>
                        ),
                        children: slowRoutes.length > 0 ? (
                          <SlowRoutesBarList
                            httpStats={httpStats}
                            slowRoutes={slowRoutes}
                            onAskCopilot={row =>
                              triggerCopilot(
                                `接口 ${row.path} 当前 P95 为 ${row.p95_seconds.toFixed(3)} 秒${
                                  typeof row.upstream_fraction === 'number'
                                    ? `（上游耗时占比 ${Math.round(row.upstream_fraction * 100)}%）`
                                    : ''
                                }，请帮我分析性能瓶颈与具体优化方向。`,
                                true,
                              )
                            }
                          />
                        ) : (
                          <div className="v2-placeholder-box">
                            <p className="muted">
                              {node?.online && canWrite
                                ? '点击右上角「采集慢请求」，或直接在右侧向 AI 运维助手提问，即可实时统计 Nginx P95/P99 与最慢接口排行。'
                                : '接入在线 Node Agent 并配置 nginx_access 日志后，可统计 P95/P99 与上游耗时最慢接口 Top 10。'}
                            </p>
                            {node?.online && canWrite && (
                              <Button
                                size="small"
                                type="primary"
                                ghost
                                icon={<RobotOutlined />}
                                onClick={() => triggerCopilot('哪个接口最慢？耗时主要在网关还是上游？', true)}
                              >
                                立即让助手分析慢接口
                              </Button>
                            )}
                          </div>
                        ),
                      },
                      {
                        key: 'incidents',
                        label: (
                          <Space size={6}>
                            <CheckCircleOutlined />
                            <span className="detail-tab-full">主动告警与排障问题</span><span className="detail-tab-short">告警与问题</span>
                            <Tag>{siteIncidents.length + siteCases.length}</Tag>
                          </Space>
                        ),
                        children: (
                          <div className="v2-records-stack">
                            {siteIncidents.length > 0 && (
                              <Table
                                size="small"
                                rowKey="id"
                                pagination={false}
                                dataSource={siteIncidents.slice(0, 5)}
                                scroll={{ x: 460 }}
                                columns={[
                                  {
                                    title: '主动告警定性',
                                    dataIndex: 'classification',
                                    render: (text: string, row: ManagedIncident) => (
                                      <Button
                                        type="link"
                                        size="small"
                                        style={{ padding: 0 }}
                                        onClick={() => navigate(`/managed?incident=${row.id}`)}
                                      >
                                        {text}
                                      </Button>
                                    ),
                                  },
                                  {
                                    title: '级别',
                                    dataIndex: 'severity',
                                    width: 68,
                                    render: (v: string) => <SeverityTag value={v} />,
                                  },
                                  {
                                    title: '状态',
                                    dataIndex: 'status',
                                    width: 110,
                                    render: (v: string) => <Tag color={managedStateColor(v)}>{managedStateLabel(v)}</Tag>,
                                  },
                                ]}
                              />
                            )}
                            {siteCases.length > 0 && (
                              <Table
                                size="small"
                                rowKey="id"
                                pagination={false}
                                dataSource={siteCases.slice(0, 5)}
                                scroll={{ x: 460 }}
                                columns={[
                                  {
                                    title: '排障问题',
                                    dataIndex: 'title',
                                    render: (text: string, row: PersonalCase) => (
                                      <Button
                                        type="link"
                                        size="small"
                                        style={{ padding: 0 }}
                                        onClick={() => navigate(`/issues/${row.id}`)}
                                      >
                                        {text || '未命名问题'}
                                      </Button>
                                    ),
                                  },
                                  {
                                    title: '严重度',
                                    dataIndex: 'severity',
                                    width: 76,
                                    render: (v?: string) => <SeverityTag value={v} />,
                                  },
                                  {
                                    title: '进展',
                                    dataIndex: 'status',
                                    width: 130,
                                    render: (v: string) => <StatusTag status={v} />,
                                  },
                                ]}
                              />
                            )}
                            {siteIncidents.length === 0 && siteCases.length === 0 && (
                              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前站点暂无未关闭告警或排障问题" />
                            )}
                          </div>
                        ),
                      },
                      {
                        key: 'activity',
                        label: <><span className="detail-tab-full">最近动态 ({activity.length})</span><span className="detail-tab-short">动态</span></>,
                        children: activity.length ? (
                          <div className="v2-activity-list">
                            {activity.slice(0, 6).map(item => (
                              <button
                                key={`${item.siteId}:${item.kind}:${item.id}`}
                                type="button"
                                className="v2-activity-row"
                                onClick={() =>
                                  navigate(
                                    item.case_id && item.kind === 'http_incident'
                                      ? `/issues/${item.case_id}`
                                      : `/websites/${item.siteId}?tab=history`,
                                  )
                                }
                              >
                                <div>
                                  <strong>{item.detail.title || item.detail.label || activityLabels[item.kind]}</strong>
                                  <span className="muted"> · {item.siteName}</span>
                                </div>
                                <span className="mono muted">{formatTime(item.at)}</span>
                              </button>
                            ))}
                          </div>
                        ) : (
                          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无站点动态" />
                        ),
                      },
                    ]}
                  />
                </Card>
              </>
            )}
          </div>
      </Drawer>

      {/* 弹窗组：快速登记站点、Agent 接入配置、加密凭据、远程实时日志、发起自愈提案 */}
      <Modal
        open={registerOpen}
        destroyOnHidden
        title="登记纳管站点"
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
              message.success('站点已登记，可点击「接入 Agent」生成配置');
            } catch (e) {
              message.error((e as Error).message);
            }
          }}
        >
          <Form.Item label="站点名称" name="name" rules={[{ required: true, message: '请输入站点名称' }]}>
            <Input placeholder="例如：主站 API / 悉尼测试站" />
          </Form.Item>
          <Form.Item label="健康检查 URL" name="url" rules={[{ required: true, message: '请输入健康检查地址' }]}>
            <Input placeholder="https://example.com/health" />
          </Form.Item>
          <Button htmlType="submit" type="primary" block>
            保存站点
          </Button>
        </Form>
      </Modal>

      <Modal
        open={proposalOpen}
        destroyOnHidden
        title="发起受控自愈审批提案"
        footer={null}
        onCancel={() => setProposalOpen(false)}
      >
        <Form
          form={proposalForm}
          layout="vertical"
          initialValues={{ action: 'restart_container' }}
          onFinish={values => void submitProposal(values)}
        >
          <Form.Item label="白名单修复动作" name="action" rules={[{ required: true }]}>
            <Select
              options={Object.entries(MANAGED_ACTIONS).map(([value, label]) => ({
                value,
                label: `${label} (${value})`,
              }))}
            />
          </Form.Item>
          <Form.Item noStyle shouldUpdate={(a, b) => a.action !== b.action}>
            {({ getFieldValue }) => {
              const act = getFieldValue('action');
              if (act !== 'restart_container' && act !== 'rollback_container') return null;
              return (
                <Form.Item label="目标容器" name="target" rules={[{ required: true, message: '请选择目标容器' }]}>
                  <Select
                    placeholder="选择白名单内目标容器"
                    options={containers.map(c => ({ value: c.name, label: `${c.name} (${c.status})` }))}
                  />
                </Form.Item>
              );
            }}
          </Form.Item>
          <Button type="primary" htmlType="submit" loading={proposalBusy} block>
            采集状态 Hash 并生成审批单
          </Button>
        </Form>
      </Modal>

      <AgentConfigModal config={agentConfig} onClose={() => setAgentConfig('')} />
      {wizardOpen&&<AgentOnboardingWizard close={()=>setWizardOpen(false)}
        completed={id=>{setWizardOpen(false);setSiteId(id);void loadWorkspace();}}/>}
      {guardSite&&<Modal title="站点自治与静默" open onCancel={()=>setGuardSite(undefined)} footer={null}>
        <GuardrailPanel siteId={guardSite} readOnly={!canWrite}/>
      </Modal>}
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
