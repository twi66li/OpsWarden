import { useEffect, useState } from 'react';
import { Alert, App, Button, Card, Col, Descriptions, Empty, Form, Input, Modal, Row, Select, Space, Statistic, Table, Tabs, Tag, Typography } from 'antd';
import { Link, useSearchParams } from 'react-router-dom';
import { RadarChartOutlined, RobotOutlined } from '@ant-design/icons';
import { api, post, savedAuth } from './api';
import { useAssistant } from './assistantContext';
import PageHero from './PageHero';
import { AgentConfigModal, RemoteLogsModal, TenantCredentialsModal } from './ManagedCredentialsModal';
import {
  MANAGED_ACTIONS,
  MANAGED_API,
  managedStateColor,
  managedStateLabel,
  type ManagedIncident,
  type ManagedNode,
  type ManagedTicket,
  type ManagedTopology,
} from './managedTypes';

type Site = { id: string; name: string; url?: string };
type Answer = { question: string; text: string };

export default function ManagedConsole({readOnly}: {readOnly: boolean}) {
  const { message, modal } = App.useApp();
  const {open:openAssistant,setSite:setAssistantSite}=useAssistant();
  const [params, setParams] = useSearchParams();
  const view = params.has('incident') ? 'incidents' : params.get('view') || 'sites';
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
  const [question, setQuestion] = useState('');
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [phase, setPhase] = useState('');
  const [asking, setAsking] = useState(false);
  const [evidence, setEvidence] = useState<Record<string, unknown>>();
  const [proposing, setProposing] = useState(false);
  const [proposalForm] = Form.useForm();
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
    setAnswers([]);
    setEvidence(undefined);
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
      proposalForm.resetFields();
      message.success('已发起受控自愈审批单');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setProposing(false);
    }
  }

  async function ask() {
    if (!siteId || !question.trim() || asking) return;
    const request = question.trim();
    setQuestion('');
    setAsking(true);
    setPhase('正在读取站点证据');
    setAnswers(previous => [...previous, { question: request, text: '' }]);
    try {
      const response = await fetch(`${MANAGED_API}/sites/${siteId}/assist`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${savedAuth()?.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: request }),
      });
      if (!response.ok || !response.body) throw new Error('无法开始协同排查');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';
        for (const frame of frames) {
          if (!frame.startsWith('data: ')) continue;
          const event = JSON.parse(frame.slice(6));
          if (event.type === 'phase') setPhase(event.message);
          if (event.type === 'evidence') setEvidence(event.data);
          if (event.type === 'token')
            setAnswers(previous =>
              previous.map((turn, index) => (index === previous.length - 1 ? { ...turn, text: turn.text + event.text } : turn)),
            );
        }
      }
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setAsking(false);
      setPhase('');
    }
  }

  const site = sites.find(item => item.id === siteId);
  const containers = node?.containers?.length ? node.containers : topology?.containers || [];

  return (
    <div className="page-stack">
      <PageHero title="站点运维" icon={<RadarChartOutlined/>} description="查看站点运行指标、告警和自愈审批。" actions={<Space wrap>
          <Button icon={<RobotOutlined/>} disabled={!siteId} onClick={()=>openAssistant({
            siteId,incidentId:incident?.id,telemetry:true,
            question:incident?`请分析告警「${incident.classification}」的原因和待核对证据。`:undefined,
          })}>交给助手</Button>
          <Button disabled={readOnly || !node?.online} onClick={() => setLogsOpen(true)}>
            远程日志
          </Button>
          <Button disabled={readOnly} onClick={() => setSettings(true)}>租户凭据</Button>
        </Space>}/>
      {error && <Alert type="error" title={error} closable onClose={() => setError('')} />}
      <Tabs
        activeKey={view}
        onChange={key => setParams({ view: key })}
        items={[
          {
            key: 'sites',
            label: '站点监控',
            children: (
              <div className="page-stack">
                <Card
                  title="纳管站点"
                  extra={
                    <Button type="primary" disabled={readOnly} onClick={() => setRegistration(true)}>
                      登记站点
                    </Button>
                  }
                >
                  {sites.length ? (
                    <Space wrap>
                      <Select
                        aria-label="纳管站点"
                        value={siteId}
                        onChange={setSiteId}
                        listHeight={256}
                        options={sites.map(item => ({ value: item.id, label: item.name }))}
                        style={{ minWidth: 180 }}
                      />
                      <Tag color={node?.online ? 'green' : 'default'}>
                        {node?.online ? 'Agent 在线' : node?.provisioned ? 'Agent 离线' : '等待接入'}
                      </Tag>
                      <Button
                        disabled={readOnly || !site}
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
                {topology && (
                  <Card title="站点拓扑">
                    {(topology.routes || []).map(route => (
                      <div key={route.path}>
                        <code>{route.path}</code> → <code>{route.upstream}</code>
                      </div>
                    ))}
                    <Space wrap style={{ marginTop: 8 }}>
                      {(topology.containers || []).map(container => (
                        <Tag key={container.name} color={container.status === 'running' ? 'green' : 'red'}>
                          {container.name} · {container.status}
                        </Tag>
                      ))}
                    </Space>
                  </Card>
                )}
              </div>
            ),
          },
          {
            key: 'incidents',
            label: '告警与审批',
            children: incidentId ? (
              <div className="page-stack">
                <Button style={{ width: 'fit-content' }} onClick={() => setParams({ view: 'incidents' })}>
                  返回告警列表
                </Button>
                {incident && (
                  <Card title={incident.site_name} extra={<Tag color="orange">{incident.severity}</Tag>}>
                    <Descriptions
                      column={1}
                      items={[
                        { key: 'classification', label: '告警定性', children: incident.classification },
                        {
                          key: 'status',
                          label: '状态',
                          children: <Tag color={managedStateColor(incident.status)}>{managedStateLabel(incident.status)}</Tag>,
                        },
                        { key: 'summary', label: '诊断', children: incident.report?.summary || '暂无诊断报告' },
                        { key: 'mail', label: '邮件', children: incident.email_sent ? '已发送' : '暂无发送记录' },
                      ]}
                    />
                    {incident.case_id && <Link to={'/issues/' + incident.case_id}>查看诊断报告与引用</Link>}
                  </Card>
                )}
                {incident?.ticket ? (
                  <Card
                    title="修复审批"
                    extra={
                      <Tag color={managedStateColor(incident.ticket.status)}>{managedStateLabel(incident.ticket.status)}</Tag>
                    }
                  >
                    <p>{MANAGED_ACTIONS[incident.ticket.action] || incident.ticket.action}</p>
                    {incident.ticket.params.target && (
                      <p>
                        目标容器 <Typography.Text code>{incident.ticket.params.target}</Typography.Text>
                      </p>
                    )}
                    <Typography.Text code copyable>
                      {incident.ticket.expected_state_hash}
                    </Typography.Text>
                    {incident.ticket.status === 'pending' && (
                      <Space style={{ display: 'flex', marginTop: 12 }}>
                        <Button
                          type="primary"
                          disabled={readOnly}
                          onClick={() =>
                            modal.confirm({
                              title: '批准此修复动作？',
                              content: '执行前系统会重新核对故障和现场版本。',
                              okText: '确认批准',
                              onOk: () => decide(incident.ticket!, true),
                            })
                          }
                        >
                          批准修复
                        </Button>
                        <Button disabled={readOnly} onClick={() => void decide(incident.ticket!, false)}>拒绝</Button>
                      </Space>
                    )}
                    {incident.ticket.result?.trace && (
                      <pre className="evidence-lines">{JSON.stringify(incident.ticket.result.trace, null, 2)}</pre>
                    )}
                  </Card>
                ) : (
                  incident &&
                  incident.kind === 'application' &&
                  incident.status === 'open' && (
                    <Card title="手动发起白名单自愈审批">
                      <Form
                        form={proposalForm}
                        disabled={readOnly}
                        layout="inline"
                        initialValues={{ action: 'restart_container' }}
                        onFinish={values => void proposeAction(values)}
                      >
                        <Form.Item name="action" rules={[{ required: true }]}>
                          <Select
                            style={{ minWidth: 220 }}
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
                              <Form.Item name="target" rules={[{ required: true, message: '请选择目标容器' }]}>
                                <Select
                                  placeholder="选择目标容器"
                                  style={{ minWidth: 180 }}
                                  options={containers.map(c => ({ value: c.name, label: `${c.name} (${c.status})` }))}
                                />
                              </Form.Item>
                            );
                          }}
                        </Form.Item>
                        <Form.Item>
                          <Button type="primary" htmlType="submit" loading={proposing}>
                            生成审批单
                          </Button>
                        </Form.Item>
                      </Form>
                    </Card>
                  )
                )}
                {incident?.evidence?.map(item => (
                  <Card key={item.id} title={item.label}>
                    <pre className="evidence-lines">{item.text}</pre>
                  </Card>
                ))}
              </div>
            ) : (
              <Card title="告警记录">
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
                        <Link to={`/managed?incident=${row.id}`}>{text}</Link>
                      ),
                    },
                    { title: '级别', dataIndex: 'severity' },
                    {
                      title: '状态',
                      dataIndex: 'status',
                      render: (v: string) => <Tag color={managedStateColor(v)}>{managedStateLabel(v)}</Tag>,
                    },
                  ]}
                />
              </Card>
            ),
          },
          {
            key: 'assist',
            label: '协同排障',
            children: (
              <Card
                title="站点性能排查"
                extra={
                  <Select
                    aria-label="排查站点"
                    disabled={asking}
                    value={siteId}
                    onChange={setSiteId}
                    options={sites.map(item => ({ value: item.id, label: item.name }))}
                    style={{ minWidth: 150 }}
                  />
                }
              >
                <div className="page-stack" aria-live="polite">
                  {answers.map((turn, i) => (
                    <div key={i}>
                      <Typography.Text strong>{turn.question}</Typography.Text>
                      <p>{turn.text}</p>
                    </div>
                  ))}
                  {phase && (
                    <Typography.Text type="secondary" role="status">
                      {phase}
                    </Typography.Text>
                  )}
                  {evidence && (
                    <details>
                      <summary>查看指标、拓扑与请求样本</summary>
                      <pre className="evidence-lines">{JSON.stringify(evidence, null, 2)}</pre>
                    </details>
                  )}
                  <Input.TextArea
                    aria-label="站点排查问题"
                    rows={3}
                    value={question}
                    maxLength={2000}
                    disabled={asking}
                    onChange={event => setQuestion(event.target.value)}
                  />
                  <Button
                    type="primary"
                    style={{ width: 'fit-content' }}
                    onClick={() => void ask()}
                    loading={asking}
                    disabled={!siteId || !question.trim()}
                  >
                    开始排查
                  </Button>
                </div>
              </Card>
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
