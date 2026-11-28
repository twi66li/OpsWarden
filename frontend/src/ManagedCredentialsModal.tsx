import { useEffect, useState } from 'react';
import { Alert, App, Button, Form, Input, Modal, Select, Space, Spin, Tabs, Tag, Typography } from 'antd';
import { CopyOutlined, ReloadOutlined, RobotOutlined } from '@ant-design/icons';
import { api, copyText } from './api';
import { MANAGED_API, type TenantCredentials } from './managedTypes';

export function TenantCredentialsModal({
  open,
  onClose,
  readOnly = false,
}: {
  open: boolean;
  onClose: () => void;
  readOnly?: boolean;
}) {
  const { message } = App.useApp();
  const [credentials, setCredentials] = useState<TenantCredentials>();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<'model' | 'smtp' | null>(null);
  const [modelForm] = Form.useForm();
  const [smtpForm] = Form.useForm();

  useEffect(() => {
    if (!open || readOnly) return;
    let active = true;
    setLoading(true);
    api<TenantCredentials>(MANAGED_API + '/credentials')
      .then(data => {
        if (active) setCredentials(data);
      })
      .catch(e => {
        if (active) message.error((e as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, readOnly, message]);

  async function save(key: 'model' | 'smtp', values: Record<string, unknown>, reset: () => void) {
    setSaving(key);
    try {
      const data = await api<{ configured: boolean }>(`${MANAGED_API}/credentials/${key}`, {
        method: 'PUT',
        body: JSON.stringify(values),
      });
      setCredentials(prev => (prev ? { ...prev, [key]: data } : { model: { configured: false }, smtp: { configured: false }, [key]: data }));
      reset();
      message.success('凭据已使用 AES-256-GCM 加密保存');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setSaving(null);
    }
  }

  async function remove(key: 'model' | 'smtp') {
    setSaving(key);
    try {
      const data = await api<{ configured: boolean }>(`${MANAGED_API}/credentials/${key}`, { method: 'DELETE' });
      setCredentials(prev => (prev ? { ...prev, [key]: data } : undefined));
      message.success(key === 'model' ? '已清除租户模型凭据' : '已清除 SMTP 凭据');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setSaving(null);
    }
  }

  return (
    <Modal open={open} destroyOnHidden title="租户加密凭据（BYOK / SMTP）" footer={null} onCancel={onClose}>
      {readOnly ? (
        <Alert
          type="info"
          showIcon
          title="访客模式仅支持浏览"
          description="请使用普通账号登录后配置自己的模型 API Key 与 SMTP 告警服务器。"
        />
      ) : loading ? (
        <div className="site-loading">
          <Spin />
          <span>正在读取凭据配置状态</span>
        </div>
      ) : (
        <Tabs
          items={[
            {
              key: 'model',
              label: (
                <Space size={6}>
                  <span>模型网关</span>
                  {credentials?.model.configured && <Tag color="green">已配置</Tag>}
                </Space>
              ),
              children: (
                <Form
                  form={modelForm}
                  layout="vertical"
                  onFinish={values => void save('model', values, modelForm.resetFields)}
                >
                  <p className="muted">
                    {credentials?.model.configured
                      ? '已配置租户自带模型（后台告警诊断与工作台助手自动按需解密调用，不回显明文）。'
                      : '尚未配置租户模型网关。保存后可用于无人值守告警自动诊断。'}
                  </p>
                  <Form.Item label="Base URL" name="endpoint" rules={[{ required: true, message: '请输入模型网关地址' }]}>
                    <Input placeholder="https://api.deepseek.com/v1" />
                  </Form.Item>
                  <Form.Item label="模型 ID" name="model" rules={[{ required: true, message: '请输入模型 ID' }]}>
                    <Input placeholder="deepseek-v4.1-flash" />
                  </Form.Item>
                  <Form.Item label="API Key" name="api_key" rules={[{ required: true, message: '请输入 API Key' }]}>
                    <Input.Password autoComplete="off" placeholder="sk-..." />
                  </Form.Item>
                  <Space>
                    <Button htmlType="submit" type="primary" loading={saving === 'model'}>
                      加密保存模型凭据
                    </Button>
                    {credentials?.model.configured && (
                      <Button danger onClick={() => void remove('model')} loading={saving === 'model'}>
                        清除配置
                      </Button>
                    )}
                  </Space>
                </Form>
              ),
            },
            {
              key: 'smtp',
              label: (
                <Space size={6}>
                  <span>SMTP 告警邮件</span>
                  {credentials?.smtp.configured && <Tag color="green">已配置</Tag>}
                </Space>
              ),
              children: (
                <Form
                  form={smtpForm}
                  layout="vertical"
                  initialValues={{ port: '587', mode: 'starttls' }}
                  onFinish={values => void save('smtp', { ...values, port: Number(values.port) }, smtpForm.resetFields)}
                >
                  <p className="muted">
                    {credentials?.smtp.configured
                      ? '已配置 SMTP 邮件通道，故障告警、审批请求与复测结果将自动发信。'
                      : '尚未配置 SMTP 邮件服务器。本地沙箱支持 mailpit:1025（PLAIN）。'}
                  </p>
                  <Form.Item label="SMTP 主机" name="host" rules={[{ required: true, message: '请输入 SMTP 主机' }]}>
                    <Input placeholder="smtp.example.com" />
                  </Form.Item>
                  <Space style={{ width: '100%' }} size={12}>
                    <Form.Item label="端口" name="port" rules={[{ required: true }]} style={{ flex: 1 }}>
                      <Input inputMode="numeric" />
                    </Form.Item>
                    <Form.Item label="加密方式" name="mode" style={{ flex: 1 }}>
                      <Select options={['starttls', 'tls', 'plain'].map(value => ({ value, label: value.toUpperCase() }))} />
                    </Form.Item>
                  </Space>
                  <Form.Item label="账号（可选）" name="username">
                    <Input />
                  </Form.Item>
                  <Form.Item label="密码（可选）" name="password">
                    <Input.Password autoComplete="off" />
                  </Form.Item>
                  <Form.Item label="发件地址" name="sender" rules={[{ type: 'email', required: true }]}>
                    <Input placeholder="opspilot@example.com" />
                  </Form.Item>
                  <Form.Item label="收件地址" name="recipient" rules={[{ type: 'email', required: true }]}>
                    <Input placeholder="ops@example.com" />
                  </Form.Item>
                  <Space>
                    <Button htmlType="submit" type="primary" loading={saving === 'smtp'}>
                      加密保存 SMTP 凭据
                    </Button>
                    {credentials?.smtp.configured && (
                      <Button danger onClick={() => void remove('smtp')} loading={saving === 'smtp'}>
                        清除配置
                      </Button>
                    )}
                  </Space>
                </Form>
              ),
            },
          ]}
        />
      )}
    </Modal>
  );
}

export function AgentConfigModal({ config, onClose }: { config: string; onClose: () => void }) {
  const { message } = App.useApp();

  async function copy() {
    try {
      await copyText(config);
      message.success('已复制 Agent 配置内容');
    } catch (e) {
      message.error((e as Error).message);
    }
  }

  return (
    <Modal
      open={!!config}
      title="Node Agent 接入配置（一次性签发）"
      onCancel={onClose}
      footer={
        <Space>
          <Button icon={<CopyOutlined />} onClick={() => void copy()}>
            复制配置
          </Button>
          <Button type="primary" onClick={onClose}>
            完成
          </Button>
        </Space>
      }
    >
      <Alert
        type="warning"
        showIcon
        style={{ marginBottom: 12 }}
        title="接入令牌与签名密钥仅本次展示"
        description="请保存至目标服务器 /etc/opspilot-agent/agent.yaml（chmod 600），核对 allowed_containers、nginx_conf_paths 与 log_sources 白名单后再启动服务。"
      />
      <Input.TextArea aria-label="Agent 配置" readOnly rows={11} value={config} style={{ fontFamily: 'var(--mono)', fontSize: 12 }} />
    </Modal>
  );
}

export function RemoteLogsModal({
  open,
  siteId,
  siteName,
  onClose,
  onAskCopilot,
}: {
  open: boolean;
  siteId?: string;
  siteName?: string;
  onClose: () => void;
  onAskCopilot?: (prompt: string) => void;
}) {
  const [sourceId, setSourceId] = useState('nginx_error');
  const [lines, setLines] = useState(50);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const { message } = App.useApp();

  async function fetchLogs(targetSource = sourceId, targetLines = lines) {
    if (!siteId) return;
    setLoading(true);
    setError('');
    try {
      const res = await api<{ source_id: string; text: string }>(
        `${MANAGED_API}/sites/${siteId}/logs?source_id=${encodeURIComponent(targetSource)}&lines=${targetLines}`,
      );
      setText(res.text || '');
    } catch (e) {
      setError((e as Error).message);
      setText('');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (open && siteId) {
      void fetchLogs(sourceId, lines);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, siteId]);

  return (
    <Modal
      open={open}
      width={760}
      title={`远程实时日志 · ${siteName || '站点'}`}
      onCancel={onClose}
      footer={
        <Space>
          {onAskCopilot && text && (
            <Button
              type="primary"
              icon={<RobotOutlined />}
              onClick={() => {
                onClose();
                onAskCopilot(`请帮我分析 ${siteName || '当前站点'} 的 ${sourceId} 最近日志是否有异常或性能隐患。`);
              }}
            >
              让运维助手分析
            </Button>
          )}
          <Button
            icon={<CopyOutlined />}
            disabled={!text}
            onClick={() => void copyText(text).then(() => message.success('已复制脱敏日志'))}
          >
            复制
          </Button>
          <Button onClick={onClose}>关闭</Button>
        </Space>
      }
    >
      <Space wrap style={{ marginBottom: 12 }}>
        <Select
          aria-label="日志源"
          value={sourceId}
          style={{ width: 170 }}
          options={[
            { value: 'nginx_error', label: 'nginx_error（错误日志）' },
            { value: 'nginx_access', label: 'nginx_access（访问日志）' },
          ]}
          onChange={val => {
            setSourceId(val);
            void fetchLogs(val, lines);
          }}
        />
        <Select
          aria-label="拉取行数"
          value={lines}
          style={{ width: 110 }}
          options={[50, 100, 200].map(n => ({ value: n, label: `近 ${n} 行` }))}
          onChange={val => {
            setLines(val);
            void fetchLogs(sourceId, val);
          }}
        />
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void fetchLogs()}>
          刷新
        </Button>
        <Typography.Text type="secondary">经出站 WSS 通道只读拉取，出口已强制脱敏</Typography.Text>
      </Space>
      {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} />}
      {loading ? (
        <div className="site-loading">
          <Spin />
          <span>正在经 Node Agent 拉取远端日志…</span>
        </div>
      ) : (
        <pre className="v2-log-viewer">{text || '暂无日志内容'}</pre>
      )}
    </Modal>
  );
}
