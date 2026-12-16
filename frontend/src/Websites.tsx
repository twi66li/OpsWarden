import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Checkbox,
  Descriptions,
  Dropdown,
  Empty,
  Input,
  Modal,
  Pagination,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tabs,
  Tag,
} from 'antd';
import {
  ApiOutlined,
  CloudServerOutlined,
  ExperimentOutlined,
  FileTextOutlined,
  MoreOutlined,
  PlusOutlined,
  RobotOutlined,
} from '@ant-design/icons';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, copyText, formatTime, post, savedAuth } from './api';
import type { HttpMonitor, KnowledgeDoc, PageData, PersonalCase, ProbePoint, Site, SupportEntry } from './types';
import DockerReplay from './DockerReplay';
import InfoTip from './InfoTip';
import MaintenanceTimeline from './MaintenanceTimeline';
import MetricMonitorPanel from './MetricMonitorPanel';
import ProbeTrendChart from './ProbeTrendChart';
import SiteDependencies, { siteEnvironments } from './SiteDependencies';
import SiteEditor from './SiteEditor';
import { SiteTopologyGraph, SlowRoutesBarList } from './SiteTopologyView';
import StatusTag, { SeverityTag } from './StatusTag';
import PageHeader from './ui/PageHeader';
import StatusStrip, { probesToStripSlots } from './ui/StatusStrip';
import { MANAGED_API, type ManagedNode, type ManagedTopology } from './managedTypes';

type Detail = Site & { documents: KnowledgeDoc[]; cases: PersonalCase[] };
const tabKeys = ['monitor', 'replay', 'issues', 'config', 'manuals', 'history'];

function siteStatusInfo(site: Site): { status: string; label: string; points: ProbePoint[] } {
  const points = [...(site.probe_history || []), ...(site.http_monitor?.probe_history || [])].slice(-24);
  const latest = site.http_monitor?.last_result || points.at(-1) || site.health_check;
  const timedOut = Boolean(latest && 'timed_out' in latest && latest.timed_out);
  const elapsed = latest && 'elapsed_ms' in latest ? latest.elapsed_ms : undefined;
  if (latest?.state === 'abnormal' || timedOut || (latest?.http_status && latest.http_status >= 500)) {
    return { status: 'err', label: '故障', points };
  }
  if ((site.open_count || 0) > 0 || (typeof elapsed === 'number' && elapsed >= 1000)) {
    return { status: 'warn', label: '待处理', points };
  }
  if (latest?.state === 'normal') {
    return { status: 'healthy', label: '正常', points };
  }
  return { status: 'info', label: '待采样', points };
}

export default function Websites({
  assist,
  ask,
  knowledge,
  initialId,
  opened,
  onTitle,
}: {
  onTitle?: (id: string, name: string) => void;
  ask?: (entry: SupportEntry) => void;
  initialId?: string;
  opened?: (id: string) => void;
  assist: (entry: SupportEntry) => void;
  knowledge: () => void;
}) {
  const guest = !!savedAuth()?.is_guest;
  const { message } = App.useApp();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [sites, setSites] = useState<Site[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [node, setNode] = useState<ManagedNode>();
  const [topology, setTopology] = useState<ManagedTopology['data']>();
  const [topologyUpdatedAt, setTopologyUpdatedAt] = useState<string>();
  const [editing, setEditing] = useState<Site | undefined>();
  const [editor, setEditor] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [environment, setEnvironment] = useState<string>();
  const [group, setGroup] = useState('');
  const [owner, setOwner] = useState('');
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const activeFilterCount = Number(Boolean(environment)) + Number(Boolean(group.trim())) + Number(Boolean(owner.trim()));
  const [deleting, setDeleting] = useState<Site | null>(null);
  const [deleteRecords, setDeleteRecords] = useState(false);
  const [freshToken, setFreshToken] = useState<{ siteId: string; token: string; endpoint: string } | null>(null);
  const currentId = useRef(initialId);
  const request = useRef(0);
  currentId.current = initialId;
  const rawTab = params.get('tab') || 'monitor';
  const normalizedTab = rawTab === 'overview' ? 'monitor' : rawTab;
  const activeTab = tabKeys.includes(normalizedTab) ? normalizedTab : 'monitor';

  function changeTab(key: string) {
    setParams(previous => {
      const next = new URLSearchParams(previous);
      next.set('tab', key);
      return next;
    });
  }

  function openSite(id: string) {
    if (opened) opened(id);
    else navigate('/websites/' + id);
  }

  useEffect(() => {
    if (!guest && !initialId && params.get('create') === '1') {
      setEditing(undefined);
      setEditor(true);
      setParams(
        previous => {
          const next = new URLSearchParams(previous);
          next.delete('create');
          return next;
        },
        { replace: true },
      );
    }
  }, [params, guest, initialId, setParams]);

  const refresh = useCallback(async () => {
    const query = new URLSearchParams({ page: String(page), page_size: '10', q: search });
    if (environment) query.set('environment', environment);
    if (group) query.set('group', group);
    if (owner) query.set('owner', owner);
    const r = await api<PageData<Site>>('/api/workspace/sites?' + query);
    setSites(r.items);
    setTotal(r.total);
  }, [page, search, environment, group, owner]);

  const loadSite = useCallback(
    async (id: string) => {
      if (currentId.current !== id) return;
      const sequence = ++request.current;
      setLoading(true);
      setLoadError('');
      try {
        const [result, agentData, topoData] = await Promise.all([
          api<Detail>(`/api/support/sites/${id}`),
          api<ManagedNode>(`${MANAGED_API}/sites/${id}/agent`).catch(() => undefined),
          api<ManagedTopology>(`${MANAGED_API}/sites/${id}/topology`).catch(() => ({}) as ManagedTopology),
        ]);
        if (request.current === sequence && currentId.current === id) {
          setDetail(result);
          setNode(agentData);
          setTopology(topoData?.data);
          setTopologyUpdatedAt(topoData?.updated_at);
          onTitle?.(result.id, result.name);
        }
      } catch (error) {
        if (request.current === sequence && currentId.current === id) setLoadError((error as Error).message);
      } finally {
        if (request.current === sequence && currentId.current === id) setLoading(false);
      }
    },
    [onTitle],
  );

  useEffect(() => {
    const timer = setTimeout(() => refresh().catch(e => message.error(e.message)), 200);
    return () => clearTimeout(timer);
  }, [refresh, message]);

  useEffect(() => {
    setDetail(null);
    setNode(undefined);
    setTopology(undefined);
    setTopologyUpdatedAt(undefined);
    setLoadError('');
    if (initialId) void loadSite(initialId);
    else setLoading(false);
    return () => {
      request.current++;
    };
  }, [initialId, loadSite]);

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    try {
      await api(`/api/support/sites/${deleting.id}?delete_records=${deleteRecords}`, { method: 'DELETE' });
      if (currentId.current === deleting.id) navigate('/websites');
      setDeleting(null);
      await refresh();
      message.success('网站已删除');
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function checkHttp(site: Detail) {
    setBusy(true);
    try {
      await post(`/api/maintenance/sites/${site.id}/http-check`);
      if (currentId.current === site.id) {
        await loadSite(site.id);
        message.success('本次 HTTP 响应已记录');
      }
      await refresh();
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function configureMonitor(site: Detail, enabled: boolean, interval_minutes: number) {
    setBusy(true);
    try {
      const monitor = await api<HttpMonitor>('/api/maintenance/sites/' + site.id + '/http-monitor', {
        method: 'PUT',
        body: JSON.stringify({ enabled, interval_minutes }),
      });
      setDetail(previous => (previous?.id === site.id ? { ...previous, http_monitor: monitor } : previous));
      message.success(enabled ? '定时巡检已开启' : '定时巡检已暂停');
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function rotateWebhook(site: Detail) {
    setBusy(true);
    try {
      const res = await post<{ token: string; endpoint: string }>(`/api/maintenance/sites/${site.id}/webhook-token`);
      setFreshToken({ siteId: site.id, token: res.token, endpoint: res.endpoint });
      if (currentId.current === site.id) await loadSite(site.id);
      message.success('已生成新的 Webhook 令牌（仅本次明文展示）');
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revokeWebhook(site: Detail) {
    setBusy(true);
    try {
      await api(`/api/maintenance/sites/${site.id}/webhook-token`, { method: 'DELETE' });
      setFreshToken(null);
      if (currentId.current === site.id) await loadSite(site.id);
      message.success('已停用该网站的 Webhook 告警接入');
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const site = detail?.id === initialId ? detail : null;
  const isReplaySite = site?.id === 'visitor-demo-docker-replay';
  const monitor = site?.http_monitor;
  const probePoints = useMemo(() => {
    const base = site?.probe_history || [];
    const mon = monitor?.probe_history || [];
    return [...base, ...mon];
  }, [site?.probe_history, monitor?.probe_history]);
  const lastProbe: Partial<ProbePoint> | undefined = monitor?.last_result || probePoints.at(-1) || site?.health_check;
  const problems = site?.cases || [];
  const unarchived = problems.filter(c => !c.archived);
  const actionable = unarchived.filter(c => !c.recovery && c.status !== 'user_resolved');
  const containers = node?.containers?.length ? node.containers : topology?.containers || [];
  const runningContainers = containers.filter(c => c.status === 'running').length;
  const hasAbnormalContainer = containers.some(c => c.status !== 'running');
  const slaPct = useMemo(() => {
    const usable = probePoints.slice(-32).filter(p => p.state === 'normal' || p.state === 'abnormal' || p.timed_out);
    if (!usable.length) return null;
    return (usable.filter(p => p.state === 'normal').length / usable.length) * 100;
  }, [probePoints]);
  const slowRoutes = topology?.http?.slow_routes || [];

  const hasFilters = Boolean(search || environment || group || owner);
  const sitesWithIssue = sites.filter(s => (s.open_count || 0) > 0 || siteStatusInfo(s).status !== 'healthy').length;
  const listSummary = guest
    ? '示例站点的运行记录，可查看指标趋势、架构拓扑与排查记录。'
    : total > 0
      ? `${total} 个站点${sitesWithIssue > 0 ? `，其中 ${sitesWithIssue} 个需关注或有待处理问题。` : '，目前均运行平稳。'}`
      : hasFilters
        ? '当前筛选条件下没有匹配的网站。'
        : '尚未添加网站，登记后可开始巡检与排查。';

  return (
    <div className="page-stack sites-page">
      {!initialId ? (
        <>
          <PageHeader
            title="纳管站点"
            description={
              <span className="sites-heading-inline">
                {listSummary}
                <InfoTip label="网站运行状态说明">
                  网站运行状态以实时 Agent 心跳、外部探针或实测回放样本为准。
                </InfoTip>
              </span>
            }
            actions={
              !guest ? (
                <Button
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => {
                    setEditing(undefined);
                    setEditor(true);
                  }}
                >
                  添加网站
                </Button>
              ) : undefined
            }
          />

          <div className={`sites-filter-bar${mobileFiltersOpen ? ' is-open' : ''}`}>
            <div className="sites-filter-primary">
              <Input.Search
                aria-label="搜索网站"
                placeholder="搜索网站或环境"
                onSearch={v => {
                  setSearch(v);
                  setPage(1);
                }}
                allowClear
              />
              <Button
                className="sites-filter-toggle"
                aria-expanded={mobileFiltersOpen}
                onClick={() => setMobileFiltersOpen(prev => !prev)}
              >
                筛选{activeFilterCount > 0 ? `（${activeFilterCount}）` : ''}
              </Button>
            </div>
            <div className="sites-filter-extra">
              <Select
                aria-label="按运行环境筛选网站"
                allowClear
                placeholder="全部环境"
                value={environment}
                onChange={value => {
                  setEnvironment(value);
                  setPage(1);
                }}
                options={Object.entries(siteEnvironments).map(([value, label]) => ({ value, label }))}
              />
              <Input
                aria-label="按业务分组筛选网站"
                placeholder="业务分组"
                allowClear
                value={group}
                onChange={e => {
                  setGroup(e.target.value);
                  setPage(1);
                }}
              />
              <Input
                aria-label="按负责人筛选网站"
                placeholder="负责人"
                allowClear
                value={owner}
                onChange={e => {
                  setOwner(e.target.value);
                  setPage(1);
                }}
              />
            </div>
          </div>

          {!sites.length ? (
            <div className="sites-empty">
              <Empty description={hasFilters ? '还没有符合条件的网站' : '尚未登记网站，添加后可开启定时巡检与故障排查'}>
                {hasFilters ? (
                  <Button
                    onClick={() => {
                      setSearch('');
                      setEnvironment(undefined);
                      setGroup('');
                      setOwner('');
                      setPage(1);
                    }}
                  >
                    重置筛选
                  </Button>
                ) : (
                  !guest && (
                    <Button
                      type="primary"
                      onClick={() => {
                        setEditing(undefined);
                        setEditor(true);
                      }}
                    >
                      添加网站
                    </Button>
                  )
                )}
              </Empty>
            </div>
          ) : (
            <div className="sites-table-wrap" role="region" aria-label="纳管站点列表">
              <div className="sites-list-head" aria-hidden="true">
                <span>站点</span>
                <span>技术栈</span>
                <span>最近 24 小时</span>
                <span>问题</span>
                <span className="sites-col-actions">操作</span>
              </div>
              <ul className="sites-list">
                {sites.map(s => {
                  const info = siteStatusInfo(s);
                  const stack = [s.framework, s.deployment, s.database].filter(Boolean).join(' · ');
                  const subtitle = s.url || [s.group, s.owner].filter(Boolean).join(' · ') || '未填写网址';
                  const moreMenuItems = guest
                    ? []
                    : [
                        {
                          key: 'edit',
                          label: '编辑网站',
                          onClick: () => {
                            setEditing(s);
                            setEditor(true);
                          },
                        },
                        { type: 'divider' as const },
                        {
                          key: 'delete',
                          label: '删除网站',
                          danger: true,
                          disabled: busy,
                          onClick: () => {
                            setDeleting(s);
                            setDeleteRecords(false);
                          },
                        },
                      ];

                  return (
                    <li key={s.id} className="site-row">
                      <div className="site-col-main">
                        <div className="site-row-title-line">
                          <button type="button" className="site-row-name" onClick={() => openSite(s.id)}>
                            {s.name}
                          </button>
                          {s.environment && s.environment !== 'unknown' && (
                            <span className="site-env-caption">
                              {siteEnvironments[s.environment] || s.environment}
                            </span>
                          )}
                        </div>
                        <span className="site-row-sub mono">{subtitle}</span>
                      </div>

                      <div className="site-col-stack">
                        <span>{stack || '环境信息待补充'}</span>
                      </div>

                      <div className="site-col-strip">
                        <StatusStrip slots={probesToStripSlots(info.points)} ariaLabel={`${s.name} 最近 24 小时状态`} />
                        <StatusTag status={info.status} label={info.label} />
                      </div>

                      <div className="site-col-issues mono">
                        <span className="site-mobile-label">未处理问题</span>
                        <span className={s.open_count ? 'site-open-count' : ''}>{s.open_count || 0}</span>
                        <span className="muted">/{s.problem_count || 0}</span>
                      </div>

                      <div className="site-col-actions">
                        <button type="button" className="site-action-link" onClick={() => openSite(s.id)}>
                          监控
                        </button>
                        {!guest && (
                          <>
                            <span className="site-action-sep" aria-hidden="true">
                              ·
                            </span>
                            <button
                              type="button"
                              className="site-action-link"
                              onClick={() => assist({ siteId: s.id, workflow: 'diagnose' })}
                            >
                              排查
                            </button>
                            <span className="site-action-sep" aria-hidden="true">
                              ·
                            </span>
                            <Dropdown menu={{ items: moreMenuItems }} trigger={['click']}>
                              <button
                                type="button"
                                className="site-action-more"
                                aria-label={`更多操作：${s.name}`}
                              >
                                <MoreOutlined />
                              </button>
                            </Dropdown>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {total > 10 && <Pagination current={page} total={total} pageSize={10} onChange={setPage} />}
        </>
      ) : (
        <>
          {loading && (
            <div className="site-loading" role="status">
              <Spin />
              <span>正在加载站点详情</span>
            </div>
          )}
          {loadError && (
            <Alert
              type="error"
              showIcon
              title="网站详情加载失败"
              description={loadError}
              action={<Button onClick={() => void loadSite(initialId)}>重试</Button>}
            />
          )}

          {site && (
            <>
              <PageHeader
                title={site.name}
                description={
                  <span className="site-detail-sub">
                    <StatusTag
                      status={node?.online ? (hasAbnormalContainer ? 'err' : 'healthy') : 'muted'}
                      label={node?.demo ? '演示在线' : node?.online ? 'Agent 在线' : '待接入 Agent'}
                    />
                    {site.url && (
                      <a href={site.url} target="_blank" rel="noreferrer" className="mono">
                        {site.url}
                      </a>
                    )}
                    {site.environment && site.environment !== 'unknown' && (
                      <span>{siteEnvironments[site.environment] || site.environment}</span>
                    )}
                    {[site.framework, site.deployment, site.database].filter(Boolean).length > 0 && (
                      <span>{[site.framework, site.deployment, site.database].filter(Boolean).join(' · ')}</span>
                    )}
                  </span>
                }
                meta={
                  <div className="site-detail-stats" aria-label="站点运行态势概览">
                    <span>{problems.length} 个问题</span>
                    <span>·</span>
                    <span>{actionable.length} 个待处理</span>
                    <span>·</span>
                    <span>{site.documents.length} 份资料</span>
                    {containers.length > 0 && (
                      <>
                        <span>·</span>
                        <span className="mono">
                          容器 {runningContainers}/{containers.length} 运行中
                        </span>
                      </>
                    )}
                    {lastProbe?.http_status && (
                      <>
                        <span>·</span>
                        <span className="mono">
                          探针 HTTP {lastProbe.http_status}
                          {slaPct !== null ? `（可用率 ${slaPct.toFixed(1)}%）` : ''}
                        </span>
                      </>
                    )}
                    {node?.metrics && (
                      <>
                        <span>·</span>
                        <span className="mono">
                          CPU {node.metrics.cpu_pct?.toFixed(0) ?? '—'}% / MEM {node.metrics.mem_pct?.toFixed(0) ?? '—'}%
                        </span>
                      </>
                    )}
                    {site.last_activity_at && (
                      <>
                        <span>·</span>
                        <span>最近活动 {formatTime(site.last_activity_at)}</span>
                      </>
                    )}
                  </div>
                }
                actions={
                  <Space wrap size={6}>
                    <Button size="small" icon={<FileTextOutlined />} onClick={() => navigate('/observability/logs?site=' + site.id)}>
                      查看日志
                    </Button>
                    <Button size="small" icon={<CloudServerOutlined />} onClick={() => navigate('/nodes?site=' + site.id)}>
                      节点与护栏
                    </Button>
                    {ask && (
                      <Button
                        size="small"
                        type="primary"
                        icon={<RobotOutlined />}
                        onClick={() =>
                          ask({
                            siteId: site.id,
                            workflow: 'diagnose',
                            question: `请结合 ${site.name} 的监控曲线、服务拓扑、容器状态与日志，汇总当前健康态势并指出最需要关注的风险点。`,
                          })
                        }
                      >
                        AI 巡检该站点
                      </Button>
                    )}
                    {!guest && (
                      <Button
                        size="small"
                        onClick={() => {
                          setEditing(site);
                          setEditor(true);
                        }}
                      >
                        编辑网站
                      </Button>
                    )}
                  </Space>
                }
              />

              <Tabs
                className="site-tabs"
                tabBarGutter={14}
                activeKey={activeTab}
                onChange={changeTab}
                destroyOnHidden
                items={[
                  {
                    key: 'monitor',
                    label: '监控大盘',
                    children: (
                      <div className="page-stack">
                        <MetricMonitorPanel
                          siteId={site.id}
                          siteName={site.name}
                          onAskCopilot={q => ask?.({ siteId: site.id, workflow: 'diagnose', question: q })}
                        />

                        <div className="site-monitor-grid">
                          <section className="site-panel-sec">
                            <div className="site-sec-head">
                              <h3 className="site-sec-title">
                                服务架构与实时拓扑
                                {topologyUpdatedAt && (
                                  <span className="site-sec-meta mono">更新 {formatTime(topologyUpdatedAt)}</span>
                                )}
                              </h3>
                              {ask && (
                                <Button
                                  size="small"
                                  type="link"
                                  icon={<RobotOutlined />}
                                  onClick={() =>
                                    ask({
                                      siteId: site.id,
                                      workflow: 'diagnose',
                                      question: `请结合 ${site.name} 当前多层拓扑和容器状态，评估单点风险或配置瓶颈。`,
                                    })
                                  }
                                >
                                  拓扑体检
                                </Button>
                              )}
                            </div>
                            <SiteTopologyGraph
                              siteName={site.name}
                              siteUrl={site.url}
                              latestProbe={lastProbe}
                              node={node}
                              topology={topology}
                              containers={containers}
                              dependencies={site.dependencies}
                              techTags={[site.framework, site.deployment, site.database, site.versions].filter(
                                (v): v is string => Boolean(v),
                              )}
                              onAskCopilot={q => ask?.({ siteId: site.id, workflow: 'diagnose', question: q })}
                            />
                          </section>

                          <section className="site-panel-sec">
                            <div className="site-sec-head">
                              <h3 className="site-sec-title">慢请求 P95 拆解</h3>
                              <Button size="small" type="link" onClick={() => navigate('/managed?site=' + site.id)}>
                                站点运维
                              </Button>
                            </div>
                            {slowRoutes.length > 0 ? (
                              <SlowRoutesBarList
                                httpStats={topology?.http}
                                slowRoutes={slowRoutes}
                                onAskCopilot={row =>
                                  ask?.({
                                    siteId: site.id,
                                    workflow: 'diagnose',
                                    question: `接口 ${row.path} 当前 P95 为 ${row.p95_seconds.toFixed(3)} 秒${typeof row.upstream_fraction === 'number' ? `（上游占 ${Math.round(row.upstream_fraction * 100)}%）` : ''}，请分析性能瓶颈与优化建议。`,
                                  })
                                }
                              />
                            ) : (
                              <Empty
                                image={Empty.PRESENTED_IMAGE_SIMPLE}
                                description="暂无慢接口采样，接入 Nginx 访问日志后自动拆解"
                              />
                            )}
                          </section>
                        </div>

                        {isReplaySite && (
                          <Alert
                            type="info"
                            showIcon
                            icon={<ExperimentOutlined />}
                            title="该靶站保留了完整的 503 受控修复回放、三场景 AI 决策对比与防漂移护栏实测记录"
                            action={
                              <Button size="small" type="primary" onClick={() => changeTab('replay')}>
                                查看自愈回放与护栏验证
                              </Button>
                            }
                          />
                        )}
                      </div>
                    ),
                  },
                  ...(isReplaySite
                    ? [
                        {
                          key: 'replay',
                          label: '实测自愈回放',
                          children: <DockerReplay guest={guest} embedded />,
                        },
                      ]
                    : []),
                  {
                    key: 'issues',
                    label: `问题记录（${problems.length}）`,
                    children: (
                      <section className="site-panel-sec">
                        <div className="site-sec-head">
                          <h3 className="site-sec-title">
                            问题记录{' '}
                            <InfoTip label="归档与处理状态说明">
                              归档与处理状态分别显示；用户确认解决后仍可保留为未归档记录。
                            </InfoTip>
                          </h3>
                        </div>
                        <Table<PersonalCase>
                          className="issues-table site-issues-table"
                          rowKey="id"
                          dataSource={problems}
                          pagination={{ pageSize: 8 }}
                          scroll={problems.length ? { x: 760 } : undefined}
                          locale={{ emptyText: '这个网站还没有问题记录' }}
                          columns={[
                            {
                              title: '问题',
                              width: 260,
                              render: (_, c) => <strong>{c.title || c.problem?.symptom || '未命名问题'}</strong>,
                            },
                            {
                              title: '状态',
                              width: 170,
                              render: (_, c) => (
                                <Space wrap size={4}>
                                  {c.recovery ? <StatusTag status="healthy" label="服务已恢复" /> : <StatusTag status={c.status} />}
                                  {c.archived && <StatusTag status="muted" label="已归档" />}
                                </Space>
                              ),
                            },
                            { title: '严重度', width: 80, render: (_, c) => <SeverityTag value={c.severity} /> },
                            {
                              title: '创建时间',
                              width: 170,
                              render: (_, c) => <span className="mono issues-time">{formatTime(c.created_at)}</span>,
                            },
                            {
                              title: '操作',
                              width: 165,
                              render: (_, c) => (
                                <Button size="small" type="link" onClick={() => assist({ caseId: c.id, siteId: site.id })}>
                                  查看问题与处理过程
                                </Button>
                              ),
                            },
                          ]}
                        />
                      </section>
                    ),
                  },
                  {
                    key: 'config',
                    label: '巡检与配置',
                    children: (
                      <div className="page-stack site-config-stack">
                        <Space wrap aria-label="站点运维入口">
                          <Button size="small" icon={<ApiOutlined />} onClick={() => navigate('/managed?site=' + site.id)}>
                            站点监控与任务
                          </Button>
                          <Button size="small" onClick={() => navigate('/alerts/rules?site=' + site.id)}>
                            告警规则
                          </Button>
                          <Button size="small" onClick={() => navigate('/observability/collect?site=' + site.id)}>
                            采集与白名单
                          </Button>
                          <Button size="small" onClick={() => navigate('/backups?site=' + site.id)}>
                            备份与恢复
                          </Button>
                        </Space>

                        <section className="site-panel-sec">
                          <h3 className="site-sec-title">网站档案与环境</h3>
                          <Descriptions
                            size="small"
                            column={{ xs: 1, sm: 2, md: 2 }}
                            items={[
                              { key: 'environment', label: '运行环境', children: siteEnvironments[site.environment || 'unknown'] || '未分类' },
                              { key: 'group', label: '业务分组', children: site.group || '未填写' },
                              { key: 'owner', label: '负责人', children: site.owner || '未填写' },
                              { key: 'url', label: '公开网址', children: site.url || '未填写' },
                              { key: 'framework', label: '框架', children: site.framework || '未填写' },
                              { key: 'deploy', label: '部署', children: site.deployment || '未填写' },
                              { key: 'database', label: '数据库', children: site.database || '未填写' },
                              { key: 'versions', label: '版本', children: site.versions || '未填写' },
                              { key: 'notes', label: '维护说明', children: site.notes || '暂无' },
                            ].filter(item => !['未填写', '未分类', '暂无'].includes(item.children))}
                          />
                        </section>

                        {!!site.dependencies?.length && (
                          <section className="site-panel-sec">
                            <h3 className="site-sec-title">
                              手工登记组件依赖{' '}
                              <InfoTip label="组件依赖说明">记录架构中的预期依赖方向，与上方实时拓扑互补。</InfoTip>
                            </h3>
                            <SiteDependencies key={site.id} site={site} ask={ask} />
                          </section>
                        )}

                        <section className="site-panel-sec">
                          <div className="site-sec-head">
                            <h3 className="site-sec-title">
                              单次 HTTP 检查{' '}
                              <InfoTip label="单次HTTP检查说明">
                                只记录本次公开网址的 HTTP 响应，不代表持续监控或故障已解决。
                              </InfoTip>
                            </h3>
                            <Button size="small" loading={busy} disabled={guest || !site.url} onClick={() => void checkHttp(site)}>
                              主动检查 HTTP 响应
                            </Button>
                          </div>
                          {site.health_check ? (
                            <div className="site-check-row">
                              <p>
                                最近检查：
                                {({ normal: '响应正常', abnormal: '响应异常', unknown: '结果未知' } as Record<string, string>)[
                                  site.health_check.state
                                ] || '结果未知'}{' '}
                                · HTTP {site.health_check.http_status || '未取得'} ·{' '}
                                {formatTime(site.health_check.collected_at)}
                              </p>
                              <Button
                                size="small"
                                onClick={() =>
                                  copyText(JSON.stringify(site.health_check, null, 2))
                                    .then(() => message.success('已复制检查结果'))
                                    .catch(() => message.error('复制失败'))
                                }
                              >
                                复制这次结果
                              </Button>
                            </div>
                          ) : (
                            <p className="muted">尚未主动检查</p>
                          )}
                        </section>

                        <section className="site-panel-sec">
                          <div className="site-sec-head">
                            <h3 className="site-sec-title">定时 HTTP 巡检</h3>
                            <Switch
                              aria-label="启用定时 HTTP 巡检"
                              checked={!!monitor?.enabled}
                              loading={busy}
                              disabled={guest || (!site.url && !monitor?.enabled)}
                              onChange={enabled => void configureMonitor(site, enabled, monitor?.interval_minutes || 15)}
                            />
                          </div>
                          <Space wrap>
                            <span>检查间隔</span>
                            <Select
                              size="small"
                              aria-label="巡检间隔"
                              value={monitor?.interval_minutes || 15}
                              disabled={guest || busy || !site.url}
                              onChange={minutes => void configureMonitor(site, !!monitor?.enabled, minutes)}
                              options={[5, 15, 30, 60].map(value => ({ value, label: value + ' 分钟' }))}
                            />
                            <Button size="small" type="link" onClick={() => void loadSite(site.id)}>
                              刷新巡检状态
                            </Button>
                          </Space>
                          <p className="muted">连续 {monitor?.failure_threshold || 3} 次异常响应或超时会登记问题。</p>
                          {monitor?.enabled && monitor.next_check_at && (
                            <p className="muted mono">下次计划检查 {formatTime(monitor.next_check_at)}</p>
                          )}
                          {lastProbe && (
                            <p className="muted mono">
                              最近巡检 {lastProbe.collected_at ? formatTime(lastProbe.collected_at) : '—'} ·{' '}
                              {lastProbe.http_status
                                ? 'HTTP ' + lastProbe.http_status
                                : lastProbe.timed_out
                                  ? '请求超时'
                                  : '未取得有效响应'}
                            </p>
                          )}
                          <ProbeTrendChart points={probePoints} />
                        </section>

                        <section className="site-panel-sec">
                          <div className="site-sec-head">
                            <h3 className="site-sec-title">
                              外部告警 Webhook 接入{' '}
                              <InfoTip label="Webhook接入说明">
                                兼容 Alertmanager、Uptime Kuma 与通用 JSON 告警；自动脱敏并聚合。
                              </InfoTip>
                            </h3>
                            <Space size={6}>
                              <Button size="small" loading={busy} disabled={guest} onClick={() => void rotateWebhook(site)}>
                                {site.webhook?.enabled ? '轮换令牌' : '生成接入令牌'}
                              </Button>
                              {site.webhook?.enabled && (
                                <Button size="small" danger loading={busy} disabled={guest} onClick={() => void revokeWebhook(site)}>
                                  停用
                                </Button>
                              )}
                            </Space>
                          </div>
                          <p className="muted">
                            接收地址：<code className="mono">{`${window.location.origin}/api/maintenance/sites/${site.id}/webhook`}</code>
                          </p>
                          {site.webhook?.enabled ? (
                            <Space wrap>
                              <StatusTag status="healthy" label="已启用" />
                              <span className="mono">令牌前缀：{site.webhook.token_prefix}…</span>
                              <span>已接收 {site.webhook.received_count || 0} 条告警</span>
                              {site.webhook.last_received_at && (
                                <span className="muted mono">最近接收：{formatTime(site.webhook.last_received_at)}</span>
                              )}
                            </Space>
                          ) : (
                            <p className="muted">尚未启用 Webhook 告警接入；生成令牌后即可将外部监控告警推送到本网站。</p>
                          )}
                          {freshToken && freshToken.siteId === site.id && (
                            <Alert
                              className="section-gap"
                              type="info"
                              title="请立即复制保存令牌（关闭或刷新后不再明文显示）"
                              description={
                                <div className="site-token-box">
                                  <code className="mono">{freshToken.token}</code>
                                  <Button
                                    size="small"
                                    onClick={() =>
                                      copyText(
                                        `curl -X POST "${window.location.origin}${freshToken.endpoint}" -H "Content-Type: application/json" -H "X-OpsPilot-Webhook-Token: ${freshToken.token}" -d '{"title":"示例 502 告警","severity":"P1","endpoint":"/orders","summary":"上游响应超时"}'`,
                                      )
                                        .then(() => message.success('已复制 Webhook 测试命令'))
                                        .catch(() => message.error('复制失败'))
                                    }
                                  >
                                    复制 curl 测试命令
                                  </Button>
                                </div>
                              }
                            />
                          )}
                        </section>
                      </div>
                    ),
                  },
                  {
                    key: 'manuals',
                    label: `维护资料（${site.documents.length}）`,
                    children: (
                      <section className="site-panel-sec">
                        <div className="site-sec-head">
                          <h3 className="site-sec-title">
                            关联资料{' '}
                            <InfoTip label="网站关联资料说明">
                              可直接使用内置官方指南；私人手册上传后，在编辑网站中选择适用资料。
                            </InfoTip>
                          </h3>
                          <Button size="small" onClick={knowledge}>
                            上传 / 管理我的手册
                          </Button>
                        </div>
                        {site.documents.length ? (
                          <ul className="site-doc-list">
                            {site.documents.map(d => (
                              <li key={d.id} className="site-doc-row">
                                <strong>{d.title}</strong>
                                <Tag>{d.chunk_count} 个有效片段</Tag>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有关联手册" />
                        )}
                      </section>
                    ),
                  },
                  {
                    key: 'history',
                    label: '维护历史',
                    children: <MaintenanceTimeline key={site.id} siteId={site.id} />,
                  },
                ]}
              />
            </>
          )}
        </>
      )}

      <SiteEditor
        open={editor}
        site={editing}
        close={() => setEditor(false)}
        saved={s => {
          setEditor(false);
          refresh().catch(e => message.error(e.message));
          if (currentId.current === s.id) void loadSite(s.id);
          else openSite(s.id);
        }}
      />

      <Modal
        open={!!deleting}
        title={`删除网站「${deleting?.name || ''}」？`}
        onCancel={() => setDeleting(null)}
        onOk={remove}
        confirmLoading={busy}
        okText="确认删除"
        cancelText="取消"
        okButtonProps={{ danger: true }}
      >
        <p>默认保留问题和维护对话，解除网站关联并保留当时的环境快照。上传的手册不会被删除。</p>
        <Checkbox checked={deleteRecords} onChange={e => setDeleteRecords(e.target.checked)}>
          同时删除这个网站关联的问题和维护对话
        </Checkbox>
        <p className="muted">记录从工作区移除，关联审批与执行审计保留。</p>
      </Modal>
    </div>
  );
}
