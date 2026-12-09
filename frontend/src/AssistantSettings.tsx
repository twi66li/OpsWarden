import { Alert, Button, Form, Input, Modal, Space } from 'antd';
import { savedAuth, type PersonalModel } from './api';

export type { PersonalModel } from './api';

const DEFAULT_PERSONAL_MODEL: PersonalModel = {endpoint: 'https://api.deepseek.com', model: 'deepseek-flash'};
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

function modelUrl(endpoint: string, guest: boolean) {
  const url = new URL(endpoint);
  const loopback = LOOPBACK_HOSTS.includes(url.hostname);
  if ((guest && loopback) || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.origin === window.location.origin || url.username || url.password || url.search || url.hash) {
    throw new Error(guest?'请输入可从公网访问的 HTTPS 模型网关':'请输入独立的 HTTPS 模型网关，或本机回环地址');
  }
  return url.href.replace(/\/+$/, '');
}

export default function AssistantSettings({value, save, close}: {
  value: PersonalModel | null; save: (model: PersonalModel | null) => void; close: () => void;
}) {
  const [form] = Form.useForm<PersonalModel>();
  const guest=!!savedAuth()?.is_guest;
  return <Modal open title="模型设置" onCancel={close} footer={null}>
    <Form form={form} layout="vertical" initialValues={value ?? DEFAULT_PERSONAL_MODEL}
      onFinish={fields => {
        try {
          const endpoint = modelUrl(fields.endpoint.trim(),guest);
          save({endpoint, model: fields.model.trim(), key: fields.key?.trim()});
        } catch (error) { form.setFields([{name: 'endpoint', errors: [(error as Error).message]}]); }
      }}>
      {!window.isSecureContext && (
        <Alert
          type="warning"
          showIcon
          className="section-bottom"
          title="当前连接未使用 HTTPS"
          description="发起对话时 API Key 会经网络发往后端临时调用，存在明文传输风险。建议仅使用临时或低额度 Key，正式环境请通过 HTTPS 访问。"
        />
      )}
      <p className="muted">{guest?'自带模型用于助手问答，手册使用关键词检索，问答不占平台额度。':'切换后用于聊天问答、手册检索、证据诊断与复测。'} 凭据保存在当前页面内存，随问答交给后端临时调用，刷新页面后清除。</p>
      <Form.Item name="endpoint" label="Base URL" rules={[{required: true, whitespace: true}]}>
        <Input placeholder="https://你的网关/v1" />
      </Form.Item>
      <Form.Item name="model" label="模型 ID" rules={[{required: true, whitespace: true}]}><Input /></Form.Item>
      <Form.Item name="key" label="API Key" dependencies={['endpoint']} rules={[({getFieldValue}) => {
        const endpoint = (getFieldValue('endpoint') || '').trim();
        const loopback = URL.canParse(endpoint) && LOOPBACK_HOSTS.includes(new URL(endpoint).hostname);
        return loopback ? {} : {required: true, whitespace: true, message: '请输入 API Key'};
      }]}>
        <Input.Password autoComplete="off" />
      </Form.Item>
      <Space>
        <Button type="primary" htmlType="submit">使用自带模型</Button>
        <Button onClick={() => save(null)}>使用平台模型</Button>
      </Space>
    </Form>
  </Modal>;
}
