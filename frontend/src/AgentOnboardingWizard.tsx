import { useEffect, useState } from 'react';
import { Alert, App, Button, Descriptions, Form, Input, Modal, Select, Space, Steps, Tabs } from 'antd';
import { api, copyText, formatTime, post } from './api';
import { formatAgentYaml, SYSTEMD_UNIT_TEMPLATE } from './ManagedCredentialsModal';
import StatusTag from './StatusTag';
import { type Guardrails } from './controlState';

const levels = [
  { value: 'L0', label: 'L0 · 仅通知' },
  { value: 'L1', label: 'L1 · 诊断建议' },
  { value: 'L2', label: 'L2 · 审批处置' },
  { value: 'L3', label: 'L3 · 低风险自动处置' },
];
const guardPath = (id: string) => '/api/managed/sites/' + id + '/guardrails';
const put = <T,>(path: string, data: unknown) => api<T>(path, { method: 'PUT', body: JSON.stringify(data) });

export function GuardrailPanel({ siteId, readOnly }: { siteId: string; readOnly: boolean }) {
  const { message } = App.useApp();
  const [value, setValue] = useState<Guardrails>();
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState('');

  useEffect(() => {
    const request = new AbortController();
    void api<Guardrails>(guardPath(siteId), { signal: request.signal })
      .then(row => {
        if (!request.signal.aborted) {
          setValue(row);
          setNotes(row.ops_notes);
        }
      })
      .catch(err => {
        if (!request.signal.aborted) message.error(err.message);
      });
    return () => request.abort();
  }, [siteId, message]);

  async function save(data: object) {
    setBusy(true);
    try {
      const row = await put<Guardrails>(guardPath(siteId), data);
      setValue(row);
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
      if ('ops_notes' in data) setNotes(row.ops_notes);
      message.success('站点护栏已更新');
    } catch (err) {
      message.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!value) return null;
  const muted = Boolean(value.mute_until && Date.parse(value.mute_until) > Date.now());

  if (readOnly) {
    const levelLabel = levels.find(item => item.value === value.autonomy_level)?.label || value.autonomy_level;
    return (
      <Descriptions
        size="small"
        column={{ xs: 1, sm: 2 }}
        items={[
          {
            key: 'level',
            label: '自治等级',
            children: (
              <Space size={8} wrap>
                <StatusTag status="info" label={levelLabel} />
                {muted && <StatusTag status="warn" label={`维护静默至 ${formatTime(value.mute_until!)}`} />}
              </Space>
            ),
          },
          { key: 'notes', label: 'AI 运维须知', children: value.ops_notes || <span className="muted">暂未填写</span> },
        ]}
      />
    );
  }

  return (
    <div className="page-stack">
      <Space wrap>
        <Select
          aria-label="站点自治等级"
          value={value.autonomy_level}
          options={levels}
          className="sys-level-select"
          disabled={readOnly || busy}
          onChange={autonomy_level => void save({ autonomy_level })}
        />
        {muted && <StatusTag status="warn" label={`维护静默至 ${formatTime(value.mute_until!)}`} />}
        {!readOnly && (
          <>
            <Button size="small" disabled={busy} onClick={() => void save({ mute_minutes: 30 })}>
              静默 30 分钟
            </Button>
            <Button size="small" disabled={busy} onClick={() => void save({ mute_minutes: 120 })}>
              静默 2 小时
            </Button>
            {muted && (
              <Button size="small" disabled={busy} onClick={() => void save({ mute_minutes: 0 })}>
                取消静默
              </Button>
            )}
          </>
        )}
      </Space>
      <Input.TextArea
        aria-label="AI 运维须知"
        value={notes}
        onChange={e => setNotes(e.target.value)}
        maxLength={1200}
        showCount
        autoSize={{ minRows: 2, maxRows: 4 }}
        disabled={readOnly}
        placeholder="填写已知依赖、维护注意事项或验收路径"
      />
      {!readOnly && (
        <div>
          <Button disabled={notes === value.ops_notes} loading={busy} onClick={() => void save({ ops_notes: notes })}>
            保存运维须知
          </Button>
        </div>
      )}
    </div>
  );
}

type Site = { id: string; name: string; url?: string };
type Inventory = {
  online: boolean;
  last_heartbeat_at?: string;
  containers: string[];
  routes: string[];
  log_sources: string[];
  inventory_ready: boolean;
};
type FormValues = { name: string; url: string; autonomy_level: string; ops_notes: string };
const INSTALL = 'sudo sh node_agent/scripts/install.sh';

export default function AgentOnboardingWizard({
  close,
  completed,
  existing,
}: {
  close: () => void;
  completed: (id: string) => void;
  existing?: Site;
}) {
  const { message } = App.useApp();
  const [form] = Form.useForm<FormValues>();
  const [step, setStep] = useState(existing ? 2 : 0);
  const [site, setSite] = useState<Site | undefined>(existing);
  const [config, setConfig] = useState('');
  const [inventory, setInventory] = useState<Inventory>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (step !== 2 || !site) return;
    const controller = new AbortController();
    let pending = false;
    const poll = async () => {
      if (pending) return;
      pending = true;
      try {
        const value = await api<Inventory>('/api/managed/sites/' + site.id + '/inventory', { signal: controller.signal });
        if (!controller.signal.aborted) {
          setInventory(value);
          setError('');
        }
      } catch (err) {
        if (!controller.signal.aborted) setError((err as Error).message);
      } finally {
        pending = false;
      }
    };
    void poll();
    const timer = window.setInterval(poll, 3000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [step, site]);

  async function issue() {
    let values: FormValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    setBusy(true);
    setError('');
    try {
      const row = site || (await post<Site>('/api/support/sites', { name: values.name, url: values.url }));
      setSite(row);
      await put(guardPath(row.id), { autonomy_level: values.autonomy_level, ops_notes: values.ops_notes || '' });
      const token = await post<Record<string, string>>('/api/managed/sites/' + row.id + '/agent-token');
      setConfig(formatAgentYaml(JSON.stringify(token)));
      setStep(1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function snippet(value: string) {
    return (
      <div className="sys-snippet-wrap">
        <Button
          size="small"
          onClick={() => void copyText(value).then(() => message.success('已复制')).catch(err => message.error(err.message))}
        >
          复制
        </Button>
        <pre className="mono-pre sys-install-snippet">{value}</pre>
      </div>
    );
  }

  return (
    <Modal
      title={existing ? existing.name + ' · 接入清单' : '接入新服务器'}
      open
      onCancel={close}
      width={640}
      footer={
        step === 0 ? (
          <Button type="primary" loading={busy} onClick={() => void issue()}>
            登记并签发令牌
          </Button>
        ) : step === 1 ? (
          <Button type="primary" onClick={() => setStep(2)}>
            开始等待心跳
          </Button>
        ) : (
          <Button
            type="primary"
            disabled={!inventory?.online || !inventory.inventory_ready}
            onClick={() => {
              if (site) {
                window.dispatchEvent(new Event('opspilot:workspace-changed'));
                completed(site.id);
              }
            }}
          >
            确认接入
          </Button>
        )
      }
    >
      {!existing && <Steps size="small" current={step} items={[{ title: '站点登记' }, { title: '安装配置' }, { title: '确认心跳' }]} />}
      {error && <Alert type="error" title={error} />}
      <div className="section-gap">
        {step === 0 && (
          <Form form={form} layout="vertical" initialValues={{ autonomy_level: 'L2' }}>
            <Form.Item name="name" label="站点名称" rules={[{ required: true }]}>
              <Input maxLength={100} disabled={!!site} />
            </Form.Item>
            <Form.Item name="url" label="监控 URL" rules={[{ required: true }]}>
              <Input placeholder="https://example.com/health" disabled={!!site} />
            </Form.Item>
            <Form.Item name="autonomy_level" label="默认自治等级">
              <Select options={levels} />
            </Form.Item>
            <Form.Item name="ops_notes" label="AI 运维须知">
              <Input.TextArea rows={3} maxLength={1200} />
            </Form.Item>
          </Form>
        )}
        {step === 1 && (
          <>
            <Alert type="info" title="在目标服务器的项目目录运行安装命令。核对白名单并保存 agent.yaml 后，在安装脚本中确认启动。" />
            <Tabs
              items={[
                { key: 'install', label: '安装命令', children: snippet(INSTALL) },
                { key: 'yaml', label: 'agent.yaml', children: snippet(config) },
                { key: 'service', label: 'systemd', children: snippet(SYSTEMD_UNIT_TEMPLATE) },
              ]}
            />
          </>
        )}
        {step === 2 && (
          <div className="page-stack">
            <Space wrap>
              <StatusTag
                status={inventory?.online ? 'online' : 'closed'}
                label={inventory?.online ? 'WSS 在线' : '等待 WSS 心跳'}
              />
              {inventory?.last_heartbeat_at && <span className="mono muted">{formatTime(inventory.last_heartbeat_at)}</span>}
            </Space>
            {inventory?.online && (
              <Descriptions
                column={1}
                size="small"
                items={[
                  { key: 'containers', label: '白名单容器', children: inventory.containers.join('、') || '暂无观测' },
                  { key: 'routes', label: 'Nginx 路由', children: inventory.routes.join('、') || '暂无观测' },
                  { key: 'logs', label: '可读日志源', children: inventory.log_sources.join('、') || '暂无观测' },
                ]}
              />
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
