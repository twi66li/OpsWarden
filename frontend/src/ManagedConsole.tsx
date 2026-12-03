import { useEffect, useState } from 'react';
import { Alert, App, Button, Card, Col, Empty, Form, Grid, Input, Modal, Row, Select, Space, Statistic, Table, Tabs, Tag, Typography } from 'antd';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { RadarChartOutlined, RobotOutlined } from '@ant-design/icons';
import { api, post } from './api';
import { useAssistant } from './assistantContext';
import PageHero from './PageHero';
import { AgentConfigModal, RemoteLogsModal, TenantCredentialsModal } from './ManagedCredentialsModal';
import ManagedIncidentDetail from './ManagedIncidentDetail';
import IncidentWorkflow from './IncidentWorkflow';
import { SiteCheckup, SiteReports } from './SiteOperations';
import SiteOperationsCenter from './SiteOperationsCenter';
import { SiteTopologyGraph } from './SiteTopologyView';
import {
  MANAGED_API,
  managedStateColor,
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
  const view = params.has('incident') ? 'incidents' : params.get('view') === 'assist' ? 'sites' : params.get('view') || 'sites';
  const incidentId = params.get('incident');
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
    if (!incidentId) return;
    const controller = new AbortController();
    const refresh = () =>
      api<ManagedIncident>(`${MANAGED_API}/incidents/${incidentId}`, { signal: controller.signal })
        .then(value => {
          if (!controller.signal.aborted) {
            setIncident(value);
            setSiteId(value.site_id);
          }
        })
        .catch(e => {
          if (!controller.signal.aborted) setError(e.message);
        });
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3500);
    return () => {
      controller.abort();
      window.clearInterval(timer);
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
    try {
      const changed = await post<ManagedTicket>(`${MANAGED_API}/approvals/${ticket.id}/decision`, { approved });
      setIncident(previous => (previous ? { ...previous, ticket: changed } : previous));
      message.success('审批决定已保存');
    } catch (e) {
      message.error((e as Error).message);
    }
  }

  async function proposeAction(values: { action: string; target?: string }) {
    if (!incident) return;
    setProposing(true);
    try {
      const created = await post<ManagedTicket>(`${MANAGED_API}/incidents/${incident.id}/approval-request`, {
        action: values.action,
        target: values.target || undefined,
      });
      setIncident(previous => (previous ? { ...previous, status: 'awaiting_approval', ticket: created } : previous));
      message.success('已发起受控自愈审批单');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setProposing(false);
    }
  }

  const site = sites.find(item => item.id === siteId);
  const containers = node?.containers?.length ? node.containers : topology?.containers || [];
  const chooseSite = (id:string) => {setSiteId(id);setParams({view,site:id});};
  if (params.get('view') === 'assist' && !incidentId) {
    return <Navigate replace to={'/aiops/chat' + (querySite ? '?site=' + encodeURIComponent(querySite) : '')}/>;
  }
  const workflowSite = <Select aria-label="工作流站点" value={siteId} placeholder="选择站点" onChange={chooseSite}
    options={sites.map(item=>({value:item.id,label:item.name}))} style={{minWidth:180,maxWidth:'100%'}}/>;

  return (
    <div className="page-stack">
      <PageHero title={view==='incidents'?'告警历史':'站点运维'} description="查看站点运行指标、告警历史与受控自愈审批。" actions={<Space wrap>
          {siteId&&<Link to={'/websites/'+siteId}>返回站点</Link>}
          <Button icon={<RobotOutlined/>} disabled={!siteId} onClick={()=>openAssistant({
            siteId,incidentId:incident?.id,snapshotId:incident?.snapshot_available?incident.id:undefined,telemetry:true,
            question:incident?`请分析告警「${incident.classification}」的原因和待核对证据。`:undefined,
          })}>交给助手</Button>
          {!readOnly && node?.online && (
            <Button onClick={() => setLogsOpen(true)}>远程日志</Button>
          )}
          {!readOnly && (
            <Button onClick={() => setSettings(true)}>租户凭据</Button>
          )}
        </Space>}/>
      {error && <Alert type="error" title={error} closable onClose={() => setError('')} />}
      <Tabs
        activeKey={view}
        onChange={key => setParams({ view: key, ...(siteId ? {site: siteId} : {}) })}
        items={[
          {
            key: 'sites',
            label: '站点监控',
            children: (
              <div className="page-stack">
                <Card
                  title="纳管站点"
                  extra={
                    !readOnly ? (
                      <Button type="primary" onClick={() => setRegistration(true)}>
                        登记站点
                      </Button>
                    ) : null
                  }
                >
                  {sites.length ? (
                    <Space wrap>
                      <Select
                        aria-label="纳管站点"
                        value={siteId}
                        onChange={chooseSite}
                        listHeight={256}
                        options={sites.map(item => ({ value: item.id, label: item.name }))}
                        style={{ minWidth: 180 }}
                      />
                      <Tag color={node?.online ? 'green' : 'default'}>
                        {node?.online ? 'Agent 在线' : node?.provisioned ? 'Agent 离线' : '等待接入'}
                      </Tag>
                      {!readOnly && site && (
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
                      )}
                      {site?.url && <Typography.Text type="secondary">{site.url}</Typography.Text>}
                    </Space>
                  ) : (
                    <Empty description="登记首个站点后即可配置 Agent" />
                  )}
                </Card>
                {node?.metrics && (
                  <Row gutter={[12, 12]}>
                    {[
                      ['cpu_pct', 'CPU'],
                      ['mem_pct', '内存'],
                      ['disk_pct', '磁盘'],
                    ].map(([key, label]) => (
                      <Col key={key} xs={24} sm={8}>
                        <Card>
                          <Statistic
                            title={label}
                            value={(node.metrics as Record<string, number | undefined>)?.[key] ?? '—'}
                            suffix="%"
                            precision={1}
                          />
                        </Card>
                      </Col>
                    ))}
                  </Row>
                )}
                {(topology || containers.length > 0) && (
                  <Card title="站点拓扑与白名单容器">
                    <SiteTopologyGraph
                      siteName={site?.name}
                      siteUrl={site?.url}
                      node={node}
                      topology={topology}
                      containers={containers}
                    />
                  </Card>
                )}
              </div>
            ),
          },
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
              <Card title="告警记录">
                {compact ? <div className="incident-mobile-list">{alerts.length ? alerts.map(row=>
                  <Link key={row.id} to={'/managed?incident='+row.id}>
                    <Space wrap><Tag color={row.severity==='P1'||row.severity==='P0'?'red':'orange'}>{row.severity}</Tag>
                      <Tag color={managedStateColor(row.status)}>{managedStateLabel(row.status)}</Tag></Space>
                    <strong>{row.classification}</strong><small>{row.site_name} · 查看详情</small>
                  </Link>) : <Empty description="暂无告警"/>}</div> :
                <Table
                  rowKey="id"
                  dataSource={alerts}
                  pagination={{ pageSize: 10 }}
                  scroll={{ x: 560 }}
                  columns={[
                    { title: '站点', dataIndex: 'site_name' },
                    {
                      title: '定性',
                      dataIndex: 'classification',
                      render: (text: string, row: ManagedIncident) => (
                        <Space size={6} wrap><Link to={`/managed?incident=${row.id}`}>{text}</Link>
                          {row.demo&&<Tag color="cyan">演示</Tag>}</Space>
                      ),
                    },
                    { title: '级别', dataIndex: 'severity' },
                    {
                      title: '状态',
                      dataIndex: 'status',
                      render: (v: string) => <Tag color={managedStateColor(v)}>{managedStateLabel(v)}</Tag>,
                    },
                  ]}
                />}
              </Card>
            ),
          },
          {
            key:'checkup',label:'接入检查',
            children:<div className="page-stack">{workflowSite}
              {siteId&&<SiteCheckup key={siteId} siteId={siteId} readOnly={readOnly}/>}</div>,
          },
          {
            key:'reports',label:'巡检报告',
            children:<div className="page-stack">{workflowSite}
              {siteId&&<SiteReports key={siteId} siteId={siteId} readOnly={readOnly}/>}</div>,
          },
          {
            key:'operations',label:'站点任务',
            children:<div className="page-stack">{workflowSite}
              {siteId&&<SiteOperationsCenter key={siteId} siteId={siteId} readOnly={readOnly} incidents={alerts}/>}</div>,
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
