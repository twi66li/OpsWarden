import { useEffect, useState } from 'react';
import { App, Button, Divider, Form, Input } from 'antd';
import { api, post, saveAuth } from './api';
import type { Auth } from './types';
import NoticeBanner from './NoticeBanner';
import { BrandMark, ThemeToggleButton } from './themeMode';
import CaseThread, { type CaseThreadItem } from './ui/CaseThread';
import EvidenceMark from './ui/EvidenceMark';
import CitationRef from './ui/CitationRef';

// 静态案卷样例：不调接口，让用户一眼看到「取证 → 假设 → 排除 → 结论」
const LOGIN_SAMPLE_THREAD: CaseThreadItem[] = [
  {
    key: 'alert',
    label: '告警',
    status: 'done',
    time: '10:02',
    summary: '结算接口返回 502',
  },
  {
    key: 'evidence',
    label: '取证',
    status: 'done',
    time: '10:03',
    summary: (
      <>
        nginx 日志：
        <code className="auth-sample-code">
          <EvidenceMark id="login-sample-e1" animateIndex={0}>upstream timed out</EvidenceMark>
        </code>
      </>
    ),
  },
  {
    key: 'hypothesis',
    label: '假设',
    status: 'done',
    time: '10:04',
    hypotheses: [
      { text: '上游连接池耗尽', status: 'confirmed' },
      { text: '容器 OOM', status: 'ruled_out' },
      { text: '网络抖动', status: 'ruled_out' },
    ],
  },
  {
    key: 'conclusion',
    label: '结论',
    status: 'done',
    time: '10:05',
    summary: (
      <>
        连接池上限过低
        <CitationRef id="login-sample-e1" label="E1" />
      </>
    ),
  },
];

export default function AuthPanel({ signedIn }: { signedIn: (auth: Auth) => void }) {
  const { message } = App.useApp();
  const [busy, setBusy] = useState(false);
  const [visitor, setVisitor] = useState(false);

  useEffect(() => {
    api<{ guest_enabled: boolean }>('/auth/options')
      .then(v => setVisitor(v.guest_enabled))
      .catch(() => {});
  }, []);

  async function submit(values?: { username: string; password: string }) {
    setBusy(true);
    try {
      const auth = await post<Auth>(values ? '/auth/login' : '/auth/guest', values);
      saveAuth(auth);
      signedIn(auth);
      message.success(auth.is_guest ? '已进入访客工作区' : '登录成功');
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-shell">
      <div className="auth-theme-corner">
        <ThemeToggleButton />
      </div>

      <section className="auth-story-pane">
        <div className="auth-story-inner">
          <div className="login-brand auth-brand">
            <BrandMark size={26} />
            <span className="auth-brand-name">OpsWarden</span>
          </div>

          <h1 className="auth-title">
            把每次线上告警，
            <br />
            查成可验证的证据链。
          </h1>
          <p className="auth-subtitle">
            OpsWarden 在你的服务器上取证、排查，把每一步结论连同证据交给你确认。
          </p>

          <figure className="auth-sample" aria-label="排查案卷样例">
            <figcaption className="auth-sample-head">
              <span>案卷样例</span>
              <span className="auth-sample-meta">结算接口 · HTTP 502</span>
            </figcaption>
            <CaseThread items={LOGIN_SAMPLE_THREAD} size="full" />
          </figure>

          {visitor && (
            <div className="auth-visitor-notice">
              <NoticeBanner>可以用访客身份查看示例站点和完整的排查记录。</NoticeBanner>
            </div>
          )}
        </div>
      </section>

      <section className="auth-form-pane">
        <div className="login-card auth-form-box">
          <div className="auth-form-head">
            <h2>登录工作台</h2>
            <p>账号由部署者开通。</p>
          </div>
          <Form className="auth-form-body" layout="vertical" onFinish={submit} requiredMark={false}>
            <Form.Item
              label="用户名"
              name="username"
              rules={[{ required: true, message: '请输入用户名' }]}
            >
              <Input autoComplete="username" spellCheck={false} placeholder="请输入用户名" size="large" maxLength={64} />
            </Form.Item>
            <Form.Item
              label="密码"
              name="password"
              rules={[{ required: true, message: '请输入密码' }]}
            >
              <Input.Password autoComplete="current-password" placeholder="请输入密码" size="large" maxLength={128} />
            </Form.Item>
            <Button type="primary" size="large" htmlType="submit" loading={busy} block>
              登录
            </Button>
            {visitor && (
              <section className="visitor-login" aria-label="访客体验账号">
                <Divider plain>或</Divider>
                <Button className="visitor-enter-btn" block size="large" loading={busy} onClick={() => void submit()}>
                  访客直接进入
                </Button>
              </section>
            )}
          </Form>
        </div>
      </section>
    </div>
  );
}
