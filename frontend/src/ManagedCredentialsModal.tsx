import { useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Form, Input, Modal, Select, Space, Spin, Tabs, Tag, Typography } from 'antd';
import {
  CodeOutlined,
  CopyOutlined,
  KeyOutlined,
  LockOutlined,
  MailOutlined,
  ReloadOutlined,
  RobotOutlined,
} from '@ant-design/icons';
import { api, copyText } from './api';
import StatusTag from './StatusTag';
import { MANAGED_API, type TenantCredentials } from './managedTypes';

export const SYSTEMD_UNIT_TEMPLATE = `[Unit]
Description=OpsPilot Node Agent
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=opspilot-agent
SupplementaryGroups=docker
ExecStartPre=/opt/opspilot-agent/venv/bin/opspilot-agent --config /etc/opspilot-agent/agent.yaml --check-config
ExecStart=/opt/opspilot-agent/venv/bin/opspilot-agent --config /etc/opspilot-agent/agent.yaml
Restart=always
RestartSec=3
OOMScoreAdjust=-500
MemoryMax=128M
StateDirectory=opspilot-agent
StateDirectoryMode=0700
UMask=0077
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target`;

const INSTALL_CMD_SNIPPET = `sudo sh node_agent/scripts/install.sh`;

export function formatAgentYaml(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as {
      site_id?: string;
      control_plane_url?: string;
      site_token?: string;
      site_secret?: string;
      whitelist?: {
        allowed_containers?: string[];
        nginx_container?: string;
        nginx_conf_paths?: string[];
        log_sources?: Record<string, string>;
        temp_log_cleanup_dirs?: string[];
      };
    };
    const wl = parsed.whitelist || {};
    const confPaths = wl.nginx_conf_paths?.length ? wl.nginx_conf_paths : ['/etc/nginx/conf.d/site.conf'];
    const logSources = wl.log_sources || {
      nginx_error: '/var/log/nginx/error.log',
      nginx_access: '/var/log/nginx/access.log',
    };
    const quote = (v: string) => JSON.stringify(v);
    const listLine = (items?: string[]) => (items && items.length ? `[${items.map(quote).join(', ')}]` : '[]');

    const logLines = Object.entries(logSources)
      .map(([k, v]) => `    ${k}: ${quote(v)}`)
      .join('\n');

    return [
      `control_plane_url: ${quote(parsed.control_plane_url || '')}`,
      `site_id: ${quote(parsed.site_id || '')}`,
      `site_token: ${quote(parsed.site_token || '')}`,
      `site_secret: ${quote(parsed.site_secret || '')}`,
      '',
      '# 严格限定允许 Agent 接触的容器与文件路径，超出白名单一律拒绝',
      'whitelist:',
      `  allowed_containers: ${listLine(wl.allowed_containers)}`,
      `  nginx_container: ${quote(wl.nginx_container || '')}`,
      `  nginx_conf_paths: ${listLine(confPaths)}`,
      '  log_sources:',
      logLines,
      `  temp_log_cleanup_dirs: ${listLine(wl.temp_log_cleanup_dirs)}`,
    ].join('\n');
  } catch {
    return rawJson;
  }
}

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
  const [activeTab, setActiveTab] = useState<'model' | 'smtp'>('model');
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
      setCredentials(prev =>
        prev ? { ...prev, [key]: data } : { model: { configured: false }, smtp: { configured: false }, [key]: data },
      );
      reset();
      message.success('凭据已使用 AES-256-GCM 独立信封加密落库');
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
    <Modal open={open} width={620} destroyOnHidden title="租户加密凭据（BYOK / SMTP）" footer={null} onCancel={onClose}>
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
        <div className="sys-cred-wrap">
          <div className="sys-cred-security-bar">
            <Space size={8} wrap>
              <Tag icon={<LockOutlined />} className="mono">
                AES-256-GCM 信封加密
              </Tag>
              <span className="muted">主密钥由环境变量注入，凭据仅调用瞬间内存解密，接口永不回显明文</span>
            </Space>
          </div>

          <div className="sys-cred-cards">
            <button
              type="button"
              className={`sys-cred-card ${activeTab === 'model' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('model')}
            >
              <div className="sys-cred-card-head">
                <Space size={6}>
                  <KeyOutlined />
                  <strong>模型网关 (BYOK)</strong>
                </Space>
                <StatusTag
                  status={credentials?.model.configured ? 'ok' : 'closed'}
                  label={credentials?.model.configured ? '已加密落库' : '走平台默认'}
                />
              </div>
              <div className="mono muted">
                {credentials?.model.configured ? 'enc_v1: •••••• (AAD 租户隔离)' : '未配置自定义网关'}
              </div>
            </button>

            <button
              type="button"
              className={`sys-cred-card ${activeTab === 'smtp' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('smtp')}
            >
              <div className="sys-cred-card-head">
                <Space size={6}>
                  <MailOutlined />
                  <strong>SMTP 告警邮件</strong>
                </Space>
                <StatusTag
                  status={credentials?.smtp.configured ? 'ok' : 'closed'}
                  label={credentials?.smtp.configured ? '已加密落库' : '未配置'}
                />
              </div>
              <div className="mono muted">
                {credentials?.smtp.configured ? 'enc_v1: •••••• (告警/审批自动投递)' : '配置后发送审批与复测通知'}
              </div>
            </button>
          </div>

          <Tabs
            activeKey={activeTab}
            onChange={key => setActiveTab(key as 'model' | 'smtp')}
            items={[
              {
                key: 'model',
                label: (
                  <Space size={6}>
                    <span>模型网关</span>
                    {credentials?.model.configured && <StatusTag status="ok" label="已配置" />}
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
                      <Input.Password autoComplete="off" spellCheck={false} placeholder="sk-…" />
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
                    {credentials?.smtp.configured && <StatusTag status="ok" label="已配置" />}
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
                    <div className="sys-cred-smtp-row">
                      <Form.Item label="端口" name="port" rules={[{ required: true }]} className="sys-cred-smtp-field">
                        <Input inputMode="numeric" />
                      </Form.Item>
                      <Form.Item label="加密方式" name="mode" className="sys-cred-smtp-field">
                        <Select options={['starttls', 'tls', 'plain'].map(value => ({ value, label: value.toUpperCase() }))} />
                      </Form.Item>
                    </div>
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
        </div>
      )}
    </Modal>
  );
}

export function AgentConfigModal({ config, onClose }: { config: string; onClose: () => void }) {
  const { message } = App.useApp();
  const [fileTab, setFileTab] = useState<'yaml' | 'systemd' | 'json'>('yaml');

  const yamlText = useMemo(() => (config ? formatAgentYaml(config) : ''), [config]);
  const activeContent = fileTab === 'yaml' ? yamlText : fileTab === 'systemd' ? SYSTEMD_UNIT_TEMPLATE : config;

  useEffect(() => {
    if (config) setFileTab('yaml');
  }, [config]);

  async function copy(text: string, label: string) {
    try {
      await copyText(text);
      message.success(`已复制${label}`);
    } catch (e) {
      message.error((e as Error).message);
    }
  }

  return (
    <Modal
      open={!!config}
      width={720}
      title={
        <Space size={8}>
          <CodeOutlined />
          <span>Node Agent 接入配置（一次性签发）</span>
        </Space>
      }
      onCancel={onClose}
      footer={
        <Space wrap>
          <Button
            icon={<CopyOutlined />}
            onClick={() =>
              void copy(
                activeContent,
                fileTab === 'yaml' ? ' agent.yaml' : fileTab === 'systemd' ? ' systemd 配置' : ' JSON 配置',
              )
            }
          >
            复制当前文件
          </Button>
          <Button type="primary" onClick={onClose}>
            完成
          </Button>
        </Space>
      }
    >
      <div className="sys-agent-modal-stack">
        <Alert
          type="warning"
          showIcon
          title="接入令牌与 HMAC 签名密钥仅本次展示"
          description="请将 agent.yaml 写入目标机 /etc/opspilot-agent/agent.yaml（chmod 600），核对白名单后经 --check-config 自检启动。"
        />

        <div className="sys-security-badges mono">
          <StatusTag status="ok" label="不用开放服务器端口 · 主动出站 WSS" />
          <StatusTag status="info" label="独立 venv + systemd" />
          <Tag className="mono">OOMScoreAdjust=-500</Tag>
          <Tag className="mono">MemoryMax=128M</Tag>
          <StatusTag status="warn" label="shell=False 白名单" />
        </div>

        <div className="sys-cmd-box">
          <div className="sys-cmd-head">
            <span>目标服务器安装命令（自动创建独立 venv 与权限自检）</span>
            <Button size="small" icon={<CopyOutlined />} onClick={() => void copy(INSTALL_CMD_SNIPPET, '安装命令')}>
              复制命令
            </Button>
          </div>
          <code className="mono">{INSTALL_CMD_SNIPPET}</code>
        </div>

        <div className="sys-code-tabs">
          <Tabs
            size="small"
            activeKey={fileTab}
            onChange={key => setFileTab(key as 'yaml' | 'systemd' | 'json')}
            items={[
              {
                key: 'yaml',
                label: '/etc/opspilot-agent/agent.yaml',
                children: (
                  <Input.TextArea
                    aria-label="Agent 配置"
                    readOnly
                    rows={13}
                    value={yamlText}
                    className="sys-code-textarea mono"
                  />
                ),
              },
              {
                key: 'systemd',
                label: 'opspilot-agent.service',
                children: (
                  <Input.TextArea
                    aria-label="systemd 服务配置"
                    readOnly
                    rows={13}
                    value={SYSTEMD_UNIT_TEMPLATE}
                    className="sys-code-textarea mono"
                  />
                ),
              },
              {
                key: 'json',
                label: '原始 JSON',
                children: (
                  <Input.TextArea
                    aria-label="Agent 原始 JSON 配置"
                    readOnly
                    rows={13}
                    value={config}
                    className="sys-code-textarea mono"
                  />
                ),
              },
            ]}
          />
        </div>
      </div>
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
      <Space wrap className="sys-remote-log-bar">
        <Select
          aria-label="日志源"
          value={sourceId}
          className="sys-remote-log-source"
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
          className="sys-remote-log-lines"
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
      {error && <Alert type="error" showIcon title={error} className="sys-remote-log-error" />}
      {loading ? (
        <div className="site-loading">
          <Spin />
          <span>正在经 Node Agent 拉取远端日志…</span>
        </div>
      ) : (
        <pre className="sys-remote-log-viewer mono">{text || '暂无日志内容'}</pre>
      )}
    </Modal>
  );
}
