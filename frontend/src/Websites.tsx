import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Checkbox,
  Descriptions,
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
  CodeOutlined,
  DeploymentUnitOutlined,
  ExperimentOutlined,
  FileTextOutlined,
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
import {
  MANAGED_API,
  type ManagedNode,
  type ManagedTopology,
} from './managedTypes';

type Detail = Site & { documents: KnowledgeDoc[]; cases: PersonalCase[] };
const tabKeys = ['monitor', 'replay', 'issues', 'config', 'manuals', 'history'];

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
  const { message } = App.useApp(), navigate = useNavigate(), [params, setParams] = useSearchParams();
  const [sites, setSites] = useState<Site[]>([]), [detail, setDetail] = useState<Detail | null>(null);
  const [node, setNode] = useState<ManagedNode>(), [topology, setTopology] = useState<ManagedTopology['data']>();
  const [topologyUpdatedAt, setTopologyUpdatedAt] = useState<string>();
  const [editing, setEditing] = useState<Site | undefined>(), [editor, setEditor] = useState(false), [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false), [loadError, setLoadError] = useState('');
  const [page, setPage] = useState(1), [total, setTotal] = useState(0), [search, setSearch] = useState('');
  const [environment, setEnvironment] = useState<string>(), [group, setGroup] = useState(''), [owner, setOwner] = useState('');
  const [deleting, setDeleting] = useState<Site | null>(null), [deleteRecords, setDeleteRecords] = useState(false);
  const [freshToken, setFreshToken] = useState<{ siteId: string; token: string; endpoint: string } | null>(null);
  const currentId = useRef(initialId), request = useRef(0);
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
      setParams(previous => {
        const next = new URLSearchParams(previous);
        next.delete('create');
        return next;
      }, { replace: true });
    }
  }, [params, guest, initialId, setParams]);

  const refresh = useCallback(async () => {
    const query = new URLSearchParams({ page: String(page), page_size: '6', q: search });
    if (environment) query.set('environment', environment);
    if (group) query.set('group', group);
    if (owner) query.set('owner', owner);
    const r = await api<PageData<Site>>('/api/workspace/sites?' + query);
    setSites(r.items);
    setTotal(r.total);
  }, [page, search, environment, group, owner]);

  const loadSite = useCallback(async (id: string) => {
    if (currentId.current !== id) return;
    const sequence = ++request.current;
    setLoading(true);
    setLoadError('');
    try {
      const [result, agentData, topoData] = await Promise.all([
        api<Detail>(`/api/support/sites/${id}`),
        api<ManagedNode>(`${MANAGED_API}/sites/${id}/agent`).catch(() => undefined),
        api<ManagedTopology>(`${MANAGED_API}/sites/${id}/topology`).catch(() => ({} as ManagedTopology)),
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
  }, [onTitle]);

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

  return (
    <div className="page-stack websites-page">
      {!initialId ? (
        <>
          <div className="page-title">
            <div>
              <h2>
                纳管站点 <InfoTip label="网站运行状态说明">网站运行状态以实时 Agent 心跳、外部探针或实测回放样本为准。</InfoTip>
              </h2>
              <p>{guest ? '三个网站的模拟业务记录，可查看故障当时的指标、排查对话与审批结果。' : '管理已纳管的业务网站、资源曲线、架构拓扑与关联排障资料'}</p>
            </div>
            {!guest && (
              <Button
                type="primary"
                onClick={() => {
                  setEditing(undefined);
                  setEditor(true);
                }}
              >
                添加网站
              </Button>
            )}
          </div>
          <div className="site-filters">
            <Input.Search aria-label="搜索网站" placeholder="搜索网站或环境" onSearch={v => { setSearch(v); setPage(1); }} allowClear />
            <Select
              aria-label="按运行环境筛选网站"
              allowClear
              placeholder="全部环境"
              value={environment}
              onChange={value => { setEnvironment(value); setPage(1); }}
              options={Object.entries(siteEnvironments).map(([value, label]) => ({ value, label }))}
            />
            <Input aria-label="按业务分组筛选网站" placeholder="业务分组" allowClear value={group} onChange={e => { setGroup(e.target.value); setPage(1); }} />
            <Input aria-label="按负责人筛选网站" placeholder="负责人" allowClear value={owner} onChange={e => { setOwner(e.target.value); setPage(1); }} />
          </div>
          {!sites.length && (
            <Card>
              <Empty description="还没有符合条件的网站">
                {!guest && (
                  <Button onClick={() => { setEditing(undefined); setEditor(true); }}>
                    添加我的网站
                  </Button>
                )}
              </Empty>
            </Card>
          )}
          <div className="home-cards">
            {sites.map(s => (
              <Card key={s.id} title={s.name} extra={<Tag>{siteEnvironments[s.environment || 'unknown'] || '未分类'}</Tag>}>
                <div className="ops-website-meta">
                  {s.group && <span>分组：{s.group}</span>}
                  {s.owner && <span>负责人：{s.owner}</span>}
                  {!s.group && !s.owner && <span>未填写分组与负责人</span>}
                </div>
                <p className="ops-website-stack">{[s.framework, s.deployment, s.database].filter(Boolean).join(' · ') || '环境信息尚未填写'}</p>
                <div className="ops-website-stats">
                  <span><strong>{s.problem_count || 0}</strong> 个问题</span>
                  <span className={s.open_count ? 'is-warn' : ''}><strong>{s.open_count || 0}</strong> 待处理</span>
                  <span><strong>{s.doc_ids.length}</strong> 份资料</span>
                </div>
                <p className="muted" style={{ marginBottom: 12 }}>最近活动：{s.last_activity_at ? formatTime(s.last_activity_at) : '暂无'}</p>
                <div className="ops-website-foot">
                  <Button size="small" type="primary" ghost onClick={() => openSite(s.id)}>查看监控大盘</Button>
                  {!guest && (
                    <Space size={4}>
                      <Button size="small" type="link" onClick={() => assist({ siteId: s.id, workflow: 'diagnose' })}>排查新问题</Button>
                      <Button size="small" danger type="text" disabled={busy} onClick={() => { setDeleting(s); setDeleteRecords(false); }}>删除</Button>
                    </Space>
                  )}
                </div>
              </Card>
            ))}
          </div>
          {total > 6 && <Pagination current={page} total={total} pageSize={6} onChange={setPage} />}
        </>
      ) : (
        <>
          {loading && <div className="site-loading" role="status"><Spin /><span>正在加载网站监控大盘</span></div>}
          {loadError && <Alert type="error" showIcon title="网站详情加载失败" description={loadError} action={<Button onClick={() => void loadSite(initialId)}>重试</Button>} />}

          {site && (
            <>
              {/* 顶部站点身份与快捷操作栏 */}
              <div className="page-title site-heading">
                <div>
                  <Space wrap size={8} align="center">
                    <h2 style={{ margin: 0 }}>{site.name}</h2>
                    <Tag color={node?.online ? (hasAbnormalContainer ? 'red' : 'green') : 'default'}>
                      {node?.demo ? '演示采样在线' : node?.online ? 'Agent 在线' : '待接入 Agent'}
                    </Tag>
                    {site.environment && site.environment !== 'unknown' && (
                      <Tag>{siteEnvironments[site.environment] || site.environment}</Tag>
                    )}
                    {[site.framework, site.deployment, site.database].filter(Boolean).map((value, index) => (
                      <Tag key={index}>{value}</Tag>
                    ))}
                  </Space>
                  {site.url && <p className="muted mono" style={{ marginTop: 4 }}>{site.url}</p>}
                </div>
                <Space wrap size={6}>
                  <Button icon={<FileTextOutlined />} onClick={() => navigate('/observability/logs?site=' + site.id)}>
                    查看日志
                  </Button>
                  <Button icon={<CloudServerOutlined />} onClick={() => navigate('/nodes?site=' + site.id)}>
                    节点与护栏
                  </Button>
                  {ask && (
                    <Button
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
                    <Button onClick={() => { setEditing(site); setEditor(true); }}>编辑网站</Button>
                  )}
                </Space>
              </div>

              {/* 顶部 4 格核心健康 KPI 条：打开网站第一眼看清状态 */}
              <section className="ops-site-kpi-strip" aria-label="站点运行态势概览">
                <div className={`ops-site-kpi-tile ${hasAbnormalContainer ? 'is-err' : node?.online ? 'is-ok' : ''}`}>
                  <span>容器与节点状态</span>
                  <strong className="mono">
                    {containers.length ? `${runningContainers} / ${containers.length} 运行中` : node?.online ? '在线' : '未接入'}
                  </strong>
                  <small>{hasAbnormalContainer ? '存在异常退出容器，请立即查看拓扑' : node?.last_heartbeat_at ? `采样 ${formatTime(node.last_heartbeat_at)}` : '零入站出站 WSS 守护'}</small>
                </div>
                <div className={`ops-site-kpi-tile ${lastProbe?.state === 'abnormal' ? 'is-err' : 'is-ok'}`}>
                  <span>HTTP 探针与可用率</span>
                  <strong className="mono">
                    {lastProbe?.http_status ? `HTTP ${lastProbe.http_status}` : '待探测'}
                    {slaPct !== null ? ` · ${slaPct.toFixed(1)}%` : ''}
                  </strong>
                  <small>
                    {typeof lastProbe?.elapsed_ms === 'number'
                      ? `最近延迟 ${Math.round(lastProbe.elapsed_ms)} ms · 近 ${Math.min(32, probePoints.length)} 次探针`
                      : '可在配置页开启定时巡检'}
                  </small>
                </div>
                <div className="ops-site-kpi-tile">
                  <span>实时主机资源水位</span>
                  <strong className="mono">
                    {node?.metrics
                      ? `CPU ${node.metrics.cpu_pct?.toFixed(1) ?? '—'}% · MEM ${node.metrics.mem_pct?.toFixed(1) ?? '—'}%`
                      : '待采集'}
                  </strong>
                  <small>
                    {node?.metrics?.disk_pct !== undefined ? `系统盘使用率 ${node.metrics.disk_pct.toFixed(1)}%` : '接入 Agent 后每 10s 上报'}
                  </small>
                </div>
                <div className="ops-site-kpi-tile">
                  <span>问题记录 / 关联手册</span>
                  <strong className="mono">{actionable.length} 待处理 / {site.documents.length} 手册</strong>
                  <small>历史累计 {problems.length} 条排障记录</small>
                </div>
              </section>

              {/* 主内容分区标签页 */}
              <Tabs
                className="site-tabs"
                activeKey={activeTab}
                onChange={changeTab}
                destroyOnHidden
                items={[
                  {
                    key: 'monitor',
                    label: '监控大盘',
                    children: (
                      <div className="page-stack">
                        {/* 1. 对标图 1 的 2×2 云监控折线面积图 */}
                        <MetricMonitorPanel
                          siteId={site.id}
                          siteName={site.name}
                          onAskCopilot={q => ask?.({ siteId: site.id, workflow: 'diagnose', question: q })}
                        />

                        {/* 2. 多层交互式架构拓扑 + 慢请求 P95 拆解 */}
                        <div className="ops-home-focus-grid">
                          <Card
                            size="small"
                            className="ops-focus-topo-card"
                            title={
                              <Space size={8} wrap>
                                <DeploymentUnitOutlined />
                                <span>服务架构与实时链路拓扑</span>
                                {topologyUpdatedAt && <span className="muted">更新 {formatTime(topologyUpdatedAt)}</span>}
                              </Space>
                            }
                            extra={
                              ask && (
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
                              )
                            }
                          >
                            <SiteTopologyGraph
                              siteName={site.name}
                              siteUrl={site.url}
                              latestProbe={lastProbe}
                              node={node}
                              topology={topology}
                              containers={containers}
                              dependencies={site.dependencies}
                              techTags={[site.framework, site.deployment, site.database, site.versions].filter((v): v is string => Boolean(v))}
                              onAskCopilot={q => ask?.({ siteId: site.id, workflow: 'diagnose', question: q })}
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
                              <Button size="small" type="link" onClick={() => navigate('/managed?site=' + site.id)}>
                                站点运维
                              </Button>
                            }
                          >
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
                              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无慢接口采样，接入 Nginx 访问日志后自动拆解" />
                            )}
                          </Card>
                        </div>

                        {/* 3. Docker 靶站专属实测自愈回放快捷入口 */}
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
                      <Card title={<>问题记录 <InfoTip label="归档与处理状态说明">归档与处理状态分别显示；用户确认解决后仍可保留为未归档记录。</InfoTip></>}>
                        <Table<PersonalCase>
                          className="site-issues-table"
                          rowKey="id"
                          dataSource={problems}
                          pagination={{ pageSize: 8 }}
                          scroll={problems.length ? { x: 760 } : undefined}
                          locale={{ emptyText: '这个网站还没有问题记录' }}
                          columns={[
                            { title: '问题', width: 240, render: (_, c) => <strong>{c.title || c.problem?.symptom || '未命名问题'}</strong> },
                            { title: '状态', width: 180, render: (_, c) => <Space wrap>{c.recovery ? <Tag color="success">服务已恢复</Tag> : <StatusTag status={c.status} />}{c.archived && <Tag>已归档</Tag>}</Space> },
                            { title: '严重度', width: 80, render: (_, c) => <SeverityTag value={c.severity} /> },
                            { title: '创建时间', width: 170, render: (_, c) => formatTime(c.created_at) },
                            { title: '操作', width: 180, render: (_, c) => <Button onClick={() => assist({ caseId: c.id, siteId: site.id })}>查看问题与处理过程</Button> },
                          ]}
                        />
                      </Card>
                    ),
                  },
                  {
                    key: 'config',
                    label: '巡检与配置',
                    children: (
                      <div className="page-stack">
                        <Space wrap aria-label="站点运维入口">
                          <Button icon={<ApiOutlined />} onClick={() => navigate('/managed?site=' + site.id)}>站点监控与任务</Button>
                          <Button onClick={() => navigate('/alerts/rules?site=' + site.id)}>告警规则</Button>
                          <Button onClick={() => navigate('/observability/collect?site=' + site.id)}>采集与白名单</Button>
                          <Button onClick={() => navigate('/backups?site=' + site.id)}>备份与恢复</Button>
                        </Space>

                        <Card title="网站档案与环境">
                          <Descriptions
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
                        </Card>

                        {!!site.dependencies?.length && (
                          <Card title={<>手工登记组件依赖 <InfoTip label="组件依赖说明">记录架构中的预期依赖方向，与上方实时拓扑互补。</InfoTip></>}>
                            <SiteDependencies key={site.id} site={site} ask={ask} />
                          </Card>
                        )}

                        <Card
                          title={<>单次 HTTP 检查 <InfoTip label="单次HTTP检查说明">只记录本次公开网址的 HTTP 响应，不代表持续监控或故障已解决。</InfoTip></>}
                          extra={<Button loading={busy} disabled={guest || !site.url} onClick={() => void checkHttp(site)}>主动检查 HTTP 响应</Button>}
                        >
                          {site.health_check ? (
                            <div>
                              <p>
                                最近检查：{({ normal: '响应正常', abnormal: '响应异常', unknown: '结果未知' } as Record<string, string>)[site.health_check.state] || '结果未知'} · HTTP {site.health_check.http_status || '未取得'} · {formatTime(site.health_check.collected_at)}
                              </p>
                              <Button onClick={() => copyText(JSON.stringify(site.health_check, null, 2)).then(() => message.success('已复制检查结果')).catch(() => message.error('复制失败'))}>
                                复制这次结果
                              </Button>
                            </div>
                          ) : (
                            <p>尚未主动检查</p>
                          )}
                        </Card>

                        <Card
                          title="定时 HTTP 巡检"
                          extra={
                            <Switch
                              aria-label="启用定时 HTTP 巡检"
                              checked={!!monitor?.enabled}
                              loading={busy}
                              disabled={guest || (!site.url && !monitor?.enabled)}
                              onChange={enabled => void configureMonitor(site, enabled, monitor?.interval_minutes || 15)}
                            />
                          }
                        >
                          <Space wrap>
                            <span>检查间隔</span>
                            <Select
                              aria-label="巡检间隔"
                              value={monitor?.interval_minutes || 15}
                              disabled={guest || busy || !site.url}
                              onChange={minutes => void configureMonitor(site, !!monitor?.enabled, minutes)}
                              options={[5, 15, 30, 60].map(value => ({ value, label: value + ' 分钟' }))}
                            />
                            <Button type="link" onClick={() => void loadSite(site.id)}>刷新巡检状态</Button>
                          </Space>
                          <p>连续 {monitor?.failure_threshold || 3} 次异常响应或超时会登记问题。</p>
                          {monitor?.enabled && monitor.next_check_at && <p>下次计划检查 {formatTime(monitor.next_check_at)}</p>}
                          {lastProbe && (
                            <p>
                              最近巡检 {lastProbe.collected_at ? formatTime(lastProbe.collected_at) : '—'} · {lastProbe.http_status ? 'HTTP ' + lastProbe.http_status : lastProbe.timed_out ? '请求超时' : '未取得有效响应'}
                            </p>
                          )}
                          <ProbeTrendChart points={probePoints} />
                        </Card>

                        <Card
                          title={<>外部告警 Webhook 接入 <InfoTip label="Webhook接入说明">兼容 Alertmanager、Uptime Kuma 与通用 JSON 告警；自动脱敏并聚合。</InfoTip></>}
                          extra={
                            <Space>
                              <Button size="small" loading={busy} disabled={guest} onClick={() => void rotateWebhook(site)}>
                                {site.webhook?.enabled ? '轮换令牌' : '生成接入令牌'}
                              </Button>
                              {site.webhook?.enabled && (
                                <Button size="small" danger loading={busy} disabled={guest} onClick={() => void revokeWebhook(site)}>
                                  停用
                                </Button>
                              )}
                            </Space>
                          }
                        >
                          <p className="muted">接收地址：<code>{`${window.location.origin}/api/maintenance/sites/${site.id}/webhook`}</code></p>
                          {site.webhook?.enabled ? (
                            <Space wrap>
                              <Tag color="green">已启用</Tag>
                              <span>令牌前缀：{site.webhook.token_prefix}…</span>
                              <span>已接收 {site.webhook.received_count || 0} 条告警</span>
                              {site.webhook.last_received_at && <span>最近接收：{formatTime(site.webhook.last_received_at)}</span>}
                            </Space>
                          ) : (
                            <p>尚未启用 Webhook 告警接入；普通账号生成令牌后即可将外部监控告警推送到本网站。</p>
                          )}
                          {freshToken && freshToken.siteId === site.id && (
                            <Alert
                              style={{ marginTop: 10 }}
                              type="info"
                              title="请立即复制保存令牌（关闭或刷新后不再明文显示）"
                              description={
                                <Space orientation="vertical" size={6} style={{ width: '100%' }}>
                                  <code>{freshToken.token}</code>
                                  <Button
                                    size="small"
                                    onClick={() =>
                                      copyText(`curl -X POST "${window.location.origin}${freshToken.endpoint}" -H "Content-Type: application/json" -H "X-OpsPilot-Webhook-Token: ${freshToken.token}" -d '{"title":"示例 502 告警","severity":"P1","endpoint":"/orders","summary":"上游响应超时"}'`)
                                        .then(() => message.success('已复制 Webhook 测试命令'))
                                        .catch(() => message.error('复制失败'))
                                    }
                                  >
                                    复制 curl 测试命令
                                  </Button>
                                </Space>
                              }
                            />
                          )}
                        </Card>
                      </div>
                    ),
                  },
                  {
                    key: 'manuals',
                    label: `维护资料（${site.documents.length}）`,
                    children: (
                      <Card title={<>关联资料 <InfoTip label="网站关联资料说明">可直接使用内置官方指南；私人手册上传后，在编辑网站中选择适用资料。</InfoTip></>} extra={<Button onClick={knowledge}>上传 / 管理我的手册</Button>}>
                        {site.documents.length ? (
                          <div className="site-document-list">
                            {site.documents.map(d => (
                              <div key={d.id}>
                                <strong>{d.title}</strong>
                                <Tag>{d.chunk_count} 个有效片段</Tag>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有关联手册" />
                        )}
                      </Card>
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
