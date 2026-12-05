import { useEffect, useState } from 'react';
import { App, Button, Card, Divider, Form, Input } from 'antd';
import { api, post, saveAuth } from './api';
import type { Auth } from './types';
import NoticeBanner from './NoticeBanner';
import { BrandMark, ThemeToggleButton } from './themeMode';

export default function AuthPanel({signedIn}: {signedIn: (auth: Auth) => void}) {
  const {message} = App.useApp();
  const [busy, setBusy] = useState(false);
  const [visitor,setVisitor]=useState(false);
  useEffect(()=>{api<{guest_enabled:boolean}>('/auth/options').then(v=>setVisitor(v.guest_enabled)).catch(()=>{});},[]);
  async function submit(values?: {username: string; password: string}) {
    setBusy(true);
    try {
      const auth = await post<Auth>(values?'/auth/login':'/auth/guest', values);
      saveAuth(auth); signedIn(auth); message.success(auth.is_guest?'已进入访客工作区':'登录成功');
    } catch (error) {message.error((error as Error).message);} finally {setBusy(false);}
  }
  return <div className="auth-screen">
    <div className="auth-bg-canvas" aria-hidden="true">
      <div className="auth-aura auth-aura-1" />
      <div className="auth-aura auth-aura-2" />
      <svg className="auth-bg-svg" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice" fill="none">
        <defs>
          <pattern id="authWideGrid" width="96" height="96" patternUnits="userSpaceOnUse">
            <path d="M 96 0 L 0 0 0 96" stroke="var(--grid-stroke)" strokeWidth="1" />
          </pattern>
          <radialGradient id="authGridMaskGrad" cx="55%" cy="48%" r="62%">
            <stop offset="0%" stopColor="#fff" stopOpacity="1" />
            <stop offset="100%" stopColor="#fff" stopOpacity="0" />
          </radialGradient>
          <mask id="authFadeMask">
            <rect width="1440" height="900" fill="url(#authGridMaskGrad)" />
          </mask>
        </defs>
        <rect width="1440" height="900" fill="url(#authWideGrid)" mask="url(#authFadeMask)" />
        <g stroke="var(--arc-stroke)" strokeWidth="1">
          <circle cx="1180" cy="460" r="260" />
          <circle cx="1180" cy="460" r="420" />
          <circle cx="1180" cy="460" r="600" />
          <circle cx="1180" cy="460" r="800" strokeDasharray="6 10" />
        </g>
        <g stroke="var(--arc-stroke)" strokeWidth="1" opacity="0.7">
          <circle cx="180" cy="820" r="320" />
          <circle cx="180" cy="820" r="520" strokeDasharray="4 10" />
        </g>
      </svg>
    </div>

    <div className="auth-topbar">
      <div>{visitor && <NoticeBanner>访客可以使用维护助手并查看示例排障记录。</NoticeBanner>}</div>
      <ThemeToggleButton />
    </div>

    <div className="login-page">
      <section className="login-story">
        <div className="login-brand"><BrandMark size={32} />OpsWarden</div>
        <h1>网站出了问题，<br />陪你<span className="headline-accent">一步步排查</span>。</h1>
        <ol className="login-flow">
          <li><span className="step-main">脱敏提交日志或接入告警</span><span className="step-tag">Webhook / HTTP</span></li>
          <li><span className="step-main">混合检索官方资料与手册</span><span className="step-tag">Milvus + BM25</span></li>
          <li><span className="step-main">补充复测样本由程序核对</span><span className="step-tag">只读 Skill</span></li>
          <li><span className="step-main">变更预检与人工审批闭环</span><span className="step-tag">Preflight</span></li>
        </ol>
      </section>

      <div className="login-mobile-brand">
        <div className="login-mobile-brand-mark"><BrandMark size={26} />OpsWarden</div>
      </div>

      <Card className="login-card">
        <div className="auth-heading">
          <h2>登录工作台</h2>
          <p>工作台账号由部署者开通。</p>
        </div>
        <Form className="auth-body" layout="vertical" onFinish={submit} requiredMark={false}>
          <Form.Item label="用户名" name="username" rules={[{required:true,message:'请输入用户名'}]}><Input autoComplete="username" placeholder="请输入用户名" size="large" maxLength={64} /></Form.Item>
          <Form.Item label="密码" name="password" rules={[{required:true,message:'请输入密码'}]}><Input.Password autoComplete="current-password" placeholder="请输入密码" size="large" maxLength={128} /></Form.Item>
          <Button type="primary" size="large" htmlType="submit" loading={busy} block>登录</Button>
          {visitor&&<section className="visitor-login" aria-label="访客体验账号"><Divider plain>或</Divider><Button className="visitor-enter-btn" block size="large" loading={busy} onClick={()=>void submit()}>访客直接进入</Button></section>}
        </Form>
      </Card>
    </div>
  </div>;
}
