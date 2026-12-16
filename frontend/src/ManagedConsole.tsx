import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Empty, Form, Grid, Input, Modal, Select, Space, Table, Tabs } from 'antd';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { RobotOutlined } from '@ant-design/icons';
import { api, post } from './api';
import { useAssistant } from './assistantContext';
import PageHeader from './ui/PageHeader';
import StatusTag, { SeverityTag } from './StatusTag';
import { AgentConfigModal, RemoteLogsModal, TenantCredentialsModal } from './ManagedCredentialsModal';
import ManagedIncidentDetail from './ManagedIncidentDetail';
import IncidentWorkflow from './IncidentWorkflow';
import { SiteCheckup, SiteReports } from './SiteOperations';
import SiteOperationsCenter from './SiteOperationsCenter';
import {
  MANAGED_API,
  approvalNotice,
  managedStateLabel,
  type ManagedIncident,
  type ManagedNode,
  type ManagedTicket,
  type ManagedTopology,
} from './managedTypes';

type Site = { id: string; name: string; url?: string };


export default function ManagedConsole({readOnly}: {readOnly: boolean}) {
  const { message, modal } = App.useApp();
  const {open:openAssistant,setSite:setAssistantSite}=useAssistant();
  const [params, setParams] = useSearchParams();
  const view = params.has('incident') ? 'incidents' : params.get('view') === 'assist' ? 'incidents' : params.get('view') || 'incidents';
  const incidentId = params.get('incident');
  const activeIncident = useRef<{ id: string; revision: number; writing: boolean } | null>(null);
  const [sites, setSites] = useState<Site[]>([]);
  const [siteId, setSiteId] = useState<string | undefined>(()=>params.get('site')||undefined);
  const [node, setNode] = useState<ManagedNode>();
  const [topology, setTopology] = useState<ManagedTopology['data']>();
  const [alerts, setAlerts] = useState<ManagedIncident[]>([]);
  const [incident, setIncident] = useState<ManagedIncident>();
  const [registration, setRegistration] = useState(false);
  const [config, setConfig] = useState('');
  const [settings, setSettings] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [error, setError] = useState('');
  const compact = !Grid.useBreakpoint().sm;
  const [proposing, setProposing] = useState(false);
  useEffect(()=>{setAssistantSite(siteId);},[siteId,setAssistantSite]);
  const querySite = params.get('site');
  useEffect(()=>{if(querySite)setSiteId(querySite);},[querySite]);

  async function loadSites(signal?: AbortSignal) {
    const rows = await api<Site[]>('/api/support/sites', { signal });
    setSites(rows);
    setSiteId(previous => (rows.some(row => row.id === previous) ? previous : rows[0]?.id));
  }

  useEffect(() => {
    const controller = new AbortController();
    void loadSites(controller.signal).catch(e => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    setNode(undefined);
    setTopology(undefined);
    const controller = new AbortController();
    const refresh = async () => {
      try {
        if (siteId) {
          const [agent, map] = await Promise.all([
            api<ManagedNode>(`${MANAGED_API}/sites/${siteId}/agent`, { signal: controller.signal }),
            api<ManagedTopology>(`${MANAGED_API}/sites/${siteId}/topology`, { signal: controller.signal }),
          ]);
          if (!controller.signal.aborted) {
            setNode(agent);
            setTopology(map.data);
          }
        }
        const updates = await api<ManagedIncident[]>(`${MANAGED_API}/incidents`, { signal: controller.signal });
        if (!controller.signal.aborted) setAlerts(updates);
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [siteId]);

  useEffect(() => {
    setIncident(undefined);
    setProposing(false);
    if (!incidentId) return;
    const current = { id: incidentId, revision: 0, writing: false };
    activeIncident.current = current;
    const controller = new AbortController();
    let timer: number | undefined;
    const refresh = async () => {
      const revision = current.revision;
      try {
        if (current.writing) return;
        const value = await api<ManagedIncident>(`${MANAGED_API}/incidents/${incidentId}`, { signal: controller.signal });
        if (controller.signal.aborted || revision !== current.revision) return;
        setIncident(value);
        setSiteId(value.site_id);
      } catch (e) {
        if (!controller.signal.aborted && revision === current.revision) setError((e as Error).message);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 3500);
      }
    };
    void refresh();
    return () => {
      activeIncident.current = null;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [incidentId]);

  async function provision() {
    try {
      const issued = await post<Record<string, string>>(`${MANAGED_API}/sites/${siteId}/agent-token`);
      setConfig(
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

  async function decide(ticket: ManagedTicket, approved: boolean) {
    const current = activeIncident.current;
    if (!current || current.writing || current.id !== incidentId || (ticket.incident_id && ticket.incident_id !== incidentId)) return;
    current.writing = true;
    current.revision++;
    try {
      const changed = await post<ManagedTicket>(`${MANAGED_API}/approvals/${ticket.id}/decision`, { approved });
      if (activeIncident.current !== current) return;
      setIncident(previous => previous?.id === incidentId && previous.ticket?.id === ticket.id
        ? { ...previous, ticket: changed } : previous);
      message.open(approvalNotice(changed.status));
    } catch (e) {
      if (activeIncident.current === current) message.error((e as Error).message);
    } finally {
      current.writing = false;
    }
  }

  async function proposeAction(values: { action: string; target?: string }) {
    const current = activeIncident.current;
    if (!incident || !current || current.writing || current.id !== incident.id) return;
    current.writing = true;
    current.revision++;
    setProposing(true);
    try {
      const created = await post<ManagedTicket>(`${MANAGED_API}/incidents/${incident.id}/approval-request`, {
        action: values.action,
        target: values.target || undefined,
      });
      if (activeIncident.current !== current) return;
      setIncident(previous => previous?.id === incident.id
        ? { ...previous, status: 'awaiting_approval', ticket: created } : previous);
      message.success('已发起受控自愈审批单');
    } catch (e) {
      if (activeIncident.current === current) message.error((e as Error).message);
    } finally {
      current.writing = false;
      if (activeIncident.current === current) setProposing(false);
    }
  }

  const site = sites.find(item => item.id === siteId);
  const containers = node?.containers?.length ? node.containers : topology?.containers || [];
  const chooseSite = (id:string) => {setSiteId(id);setParams({view,site:id});};
  if (params.get('view') === 'assist' && !incidentId) {
    return <Navigate replace to={'/aiops/chat' + (querySite ? '?site=' + encodeURIComponent(querySite) : '')}/>;
  }
  const workflowSite = (
    <Select
      aria-label="工作流站点"
      value={siteId}
      placeholder="选择站点"
      onChange={chooseSite}
      options={sites.map(item => ({ value: item.id, label: item.name }))}
      className="site-ops-site-select"
    />
  );

  const viewTitles: Record<string, string> = {
    incidents: '告警与审批',
    reports: '巡检报告',
    checkup: '接入检查',
    operations: '站点任务',
    sites: '站点接入与状态',
  };
  const viewDescriptions: Record<string, string> = {
    incidents: alerts.length
      ? `共 ${alerts.length} 条告警记录，其中 ${alerts.filter(a => ['open', 'awaiting_approval'].includes(a.status)).length} 条待处理。`
      : '查看站点告警记录、巡检报告与受控审批工单。',
    reports: readOnly ? '查看演示故障窗口的探针样本与告警状态。' : '汇总站点周期性可用率、探针采样覆盖度与未恢复告警。',
    checkup: '核对站点 Agent 心跳、容器清单、白名单日志与探针连通状态。',
    operations: '查看站点历史观测、配置采集白名单、告警规则与备份记录。',
    sites: `已纳管 ${sites.length} 个站点，在此管理 Agent 接入凭据与在线状态。`,
  };
  const emptySiteGuide = !sites.length && (
    <Empty description="尚未登记站点，添加网站后可查看对应运维数据">
      {!readOnly && (
        <Button type="primary" onClick={() => setRegistration(true)}>
          登记站点
        </Button>
      )}
    </Empty>
  );

  function showTemplate() {
    if (!site) return;
    setConfig(
      JSON.stringify(
        {
          console_url: window.location.origin,
          site_id: site.id,
          agent_token: '<请填入签发或轮换时保存的 agent_token>',
          whitelist: {
            allowed_containers: containers.map(c => c.name),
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
  }

  return (
    <div className="page-stack managed-page">
      {!incidentId && (
        <PageHeader
          title={viewTitles[view] || '告警与审批'}
          description={viewDescriptions[view] || viewDescriptions.incidents}
          actions={
            <Space wrap>
              {siteId && <Link to={'/nodes?site=' + encodeURIComponent(siteId)}>节点监控与拓扑</Link>}
              <Button
                icon={<RobotOutlined />}
                disabled={!siteId}
                onClick={() =>
                  openAssistant({
                    siteId,
                    incidentId: incident?.id,
                    snapshotId: incident?.snapshot_available ? incident.id : undefined,
                    telemetry: true,
                    question: incident ? `请分析告警「${incident.classification}」的原因和待核对证据。` : undefined,
                  })
                }
              >
                交给助手
              </Button>
              {!readOnly && node?.online && <Button onClick={() => setLogsOpen(true)}>远程日志</Button>}
              {!readOnly && (
                <Button title="配置租户级 BYOK 模型网关与 SMTP 邮件通知凭据" onClick={() => setSettings(true)}>
                  租户凭据
                </Button>
              )}
            </Space>
          }
        />
      )}
      {error && <Alert type="error" title={error} closable onClose={() => setError('')} />}
      <Tabs
        className="managed-tabs"
        tabBarGutter={compact ? 14 : 24}
        activeKey={view}
        onChange={key => setParams({ view: key, ...(siteId ? { site: siteId } : {}) })}
        items={[
          {
            key: 'incidents',
            label: '告警与审批',
            children: incidentId ? (<div className="page-stack">
              <ManagedIncidentDetail
                incident={incident}
                containers={containers}
                readOnly={readOnly||!!incident?.demo}
                proposing={proposing}
                onBack={() => setParams({ view: 'incidents' })}
                onDecide={decide}
                onPropose={proposeAction}
                onAskAssistant={() =>
                  openAssistant({
                    siteId: incident?.site_id || siteId,
                    incidentId: incident?.id,
                    snapshotId: incident?.snapshot_available?incident.id:undefined,
                    telemetry: true,
                    question: incident
                      ? `请结合现场脱敏证据，帮我深入分析告警「${incident.classification}」的根因与自愈风险。`
                      : undefined,
                  })
                }
              />
              {incident&&<IncidentWorkflow key={incident.id} incident={incident} readOnly={readOnly||!!incident.demo}/>}
            </div>
            ) : (
              <section className="site-ops-section" aria-label="告警记录">
                <div className="site-ops-sec-head">
                  <h3>告警记录</h3>
                  <span className="site-ops-sec-meta">{alerts.length} 条记录</span>
                </div>
                {compact ? (
                  <div className="site-ops-alert-list">
                    {alerts.length ? (
                      alerts.map(row => (
                        <Link
                          key={row.id}
                          to={'/managed?incident=' + row.id}
                          className={`site-ops-alert-row is-sev-${(row.severity || 'p3').toLowerCase()}`}
                        >
                          <div className="site-ops-alert-tags">
                            <SeverityTag value={row.severity} />
                            <StatusTag status={row.status} label={managedStateLabel(row.status)} />
                            {row.demo && <StatusTag status="info" label="演示" />}
                          </div>
                          <strong className="site-ops-alert-title">{row.classification}</strong>
                          <small className="site-ops-alert-meta">{row.site_name} · 查看详情</small>
                        </Link>
                      ))
                    ) : (
                      <Empty description="暂无告警" />
                    )}
                  </div>
                ) : (
                  <Table
                    className="case-table"
                    rowKey="id"
                    dataSource={alerts}
                    pagination={{ pageSize: 10 }}
                    scroll={{ x: 560 }}
                    rowClassName={row => `case-row-sev-${(row.severity || 'p3').toLowerCase()}`}
                    columns={[
                      { title: '站点', dataIndex: 'site_name', width: 160 },
                      {
                        title: '定性',
                        dataIndex: 'classification',
                        render: (text: string, row: ManagedIncident) => (
                          <Space size={8} wrap>
                            <Link to={`/managed?incident=${row.id}`} className="site-ops-link">
                              {text}
                            </Link>
                            {row.demo && <StatusTag status="info" label="演示" />}
                          </Space>
                        ),
                      },
                      {
                        title: '级别',
                        dataIndex: 'severity',
                        width: 96,
                        render: (v: string) => <SeverityTag value={v} />,
                      },
                      {
                        title: '状态',
                        dataIndex: 'status',
                        width: 120,
                        render: (v: string) => <StatusTag status={v} label={managedStateLabel(v)} />,
                      },
                    ]}
                  />
                )}
              </section>
            ),
          },
          {
            key:'reports',label:'巡检报告',
            children:<div className="page-stack">{sites.length ? <>{workflowSite}{siteId&&<SiteReports key={siteId} siteId={siteId} readOnly={readOnly}/>}</> : emptySiteGuide}</div>,
          },
          {
            key:'checkup',label:'接入检查',
            children:<div className="page-stack">{sites.length ? <>{workflowSite}{siteId&&<SiteCheckup key={siteId} siteId={siteId} readOnly={readOnly}/>}</> : emptySiteGuide}</div>,
          },
          {
            key:'operations',label:'站点任务',
            children:<div className="page-stack">{sites.length ? <>{workflowSite}{siteId&&<SiteOperationsCenter key={siteId} siteId={siteId} readOnly={readOnly} incidents={alerts}/>}</> : emptySiteGuide}</div>,
          },
          {
            key: 'sites',
            label: '站点接入',
            children: (
              <section className="site-ops-section" aria-label="纳管站点与 Agent 凭据">
                <div className="site-ops-sec-head">
                  <h3>纳管站点与 Agent 凭据</h3>
                  <Space wrap>
                    {site && <Link to={'/nodes?site=' + encodeURIComponent(site.id)}>前往节点监控与拓扑</Link>}
                    {!readOnly ? (
                      <Button type="primary" onClick={() => setRegistration(true)}>
                        登记站点
                      </Button>
                    ) : null}
                  </Space>
                </div>
                {sites.length ? (
                  <div className="site-ops-access-row">
                    <Select
                      aria-label="纳管站点"
                      value={siteId}
                      onChange={chooseSite}
                      listHeight={256}
                      options={sites.map(item => ({ value: item.id, label: item.name }))}
                      className="site-ops-site-select"
                    />
                    <StatusTag
                      status={node?.online ? 'online' : node?.provisioned ? 'offline' : 'closed'}
                      label={node?.online ? 'Agent 在线' : node?.provisioned ? 'Agent 离线' : '等待接入'}
                    />
                    <span className="site-ops-meta-text">{containers.length} 个白名单容器</span>
                    {!readOnly && site && (
                      <Space wrap size={8}>
                        <Button
                          onClick={() =>
                            node?.provisioned
                              ? modal.confirm({
                                  title: '轮换 Agent 凭据',
                                  content: '需更新站点上的 agent.yaml。',
                                  onOk: provision,
                                })
                              : void provision()
                          }
                        >
                          {node?.provisioned ? '轮换接入凭据' : '生成 Agent 配置'}
                        </Button>
                        {node?.provisioned && (
                          <Button type="link" size="small" onClick={showTemplate}>
                            查看配置与安装模板
                          </Button>
                        )}
                      </Space>
                    )}
                    {site?.url && <span className="site-ops-meta-text mono">{site.url}</span>}
                  </div>
                ) : (
                  <Empty description="登记首个站点后即可配置 Agent" />
                )}
              </section>
            ),
          },
        ]}
      />
      <Modal
        open={registration}
        destroyOnHidden
        title="登记站点"
        footer={null}
        onCancel={() => setRegistration(false)}
      >
        <Form
          layout="vertical"
          onFinish={async values => {
            try {
              const created = await post<Site>('/api/support/sites', values);
              await loadSites();
              setSiteId(created.id);
              setRegistration(false);
            } catch (e) {
              message.error((e as Error).message);
            }
          }}
        >
          <Form.Item label="站点名称" name="name" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item label="健康检查 URL" name="url" rules={[{ required: true }]}>
            <Input placeholder="https://example.com/health" />
          </Form.Item>
          <Button htmlType="submit" type="primary">
            保存站点
          </Button>
        </Form>
      </Modal>
      <AgentConfigModal config={config} onClose={() => setConfig('')} />
      <TenantCredentialsModal open={settings} onClose={() => setSettings(false)} />
      <RemoteLogsModal open={logsOpen} siteId={siteId} siteName={site?.name} onClose={() => setLogsOpen(false)} />
    </div>
  );
}
