import { useEffect, useState } from 'react';
import { Alert, Empty, Spin, Tabs } from 'antd';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import AssistantMarkdown from './AssistantMarkdown';
import AssistantTrace from './AssistantTrace';
import DrillWalkthrough from './DrillWalkthrough';
import Investigation from './Investigation';
import DockerReplay from './DockerReplay';
import OperationRecords from './Operations';
import PageHeader from './ui/PageHeader';
import { api, formatTime } from './api';
import type { Hit, Session, SessionHistory } from './types';

const root = '/api/assistant/demo-cases';
type DemoHistory = SessionHistory & {
  context?: {
    site: string;
    environment: string;
    severity: string;
    impact: string;
    evidence: string;
    approval: string;
    comment: string;
    verification: string;
    follow_up: string;
  } | null;
};

const envLabels: Record<string, string> = { production: '生产', staging: '预发', test: '测试' };
const approvalLabels: Record<string, string> = { approved: '已批准', rejected: '已拒绝', pending: '待审批' };

function DemoCases({ id, onSource }: { id?: string; onSource: (hit: Hit) => void }) {
  const [cases, setCases] = useState<Session[]>();
  const [record, setRecord] = useState<DemoHistory>();
  const [listError, setListError] = useState('');
  const [recordError, setRecordError] = useState('');

  useEffect(() => {
    const request = new AbortController();
    void api<Session[]>(root, { signal: request.signal })
      .then(setCases)
      .catch(e => {
        if (!request.signal.aborted) setListError(e.message);
      });
    return () => request.abort();
  }, []);

  useEffect(() => {
    setRecord(undefined);
    setRecordError('');
    if (!id) return;
    const request = new AbortController();
    void api<DemoHistory>(root + '/' + encodeURIComponent(id), { signal: request.signal })
      .then(setRecord)
      .catch(e => {
        if (!request.signal.aborted) setRecordError(e.message);
      });
    return () => request.abort();
  }, [id]);

  return (
    <div className="demo-cases-layout">
      <aside className="demo-case-rail" aria-label="案例列表">
        <div className="demo-rail-head">
          <h3>案例列表</h3>
        </div>
        {!cases && !listError && <Spin size="small" />}
        {listError && <Alert type="error" title={listError} />}
        {cases?.length === 0 && <Empty description="暂无示例案例" />}
        <nav className="demo-case-links" aria-label="案例列表">
          {cases?.map(item => (
            <Link
              key={item.id}
              to={'/demo/cases/' + encodeURIComponent(item.id)}
              aria-current={item.id === id ? 'page' : undefined}
              className={`demo-case-link ${item.id === id ? 'is-active' : ''}`}
            >
              <strong>{item.title}</strong>
              <small className="mono">{item.created_at?.slice(0, 10)}</small>
            </Link>
          ))}
        </nav>
      </aside>

      <article className="demo-case-reader" aria-label={record?.title || '案例回放'}>
        <header className="demo-reader-head">
          <h2 className="demo-reader-title">{record?.title || '案例回放'}</h2>
        </header>
        {!!id && !record && !recordError && <Spin size="small" />}
        {recordError && <Alert type="error" title={recordError} />}
        {!id && <Empty description="选择案例查看排查过程" />}
        {record?.context && (
          <section className="demo-context-strip" aria-label="案例上下文">
            <div className="demo-context-title">案例上下文 · 合成演示</div>
            <p>
              环境：{record.context.site} · {envLabels[record.context.environment] || record.context.environment} ·{' '}
              {record.context.severity}
            </p>
            <p>影响：{record.context.impact || record.context.follow_up}</p>
            <p>
              审批：{approvalLabels[record.context.approval] || record.context.approval} ·{' '}
              {record.context.comment || '等待补充材料'}
            </p>
            <p>
              异常证据：<code className="mono">{record.context.evidence}</code>
            </p>
            <p>复测：{record.context.verification || '尚未完成，继续跟进'}</p>
          </section>
        )}
        <div className="demo-transcript">
          {record?.messages.map((item, index) => (
            <article className="demo-turn" key={index}>
              <div className="demo-byline">
                <strong>{item.role === 'user' ? '维护者' : 'OpsWarden'}</strong>
                {item.created_at && <time className="muted mono">{formatTime(item.created_at)}</time>}
              </div>
              {item.meta?.trace && <AssistantTrace data={item.meta.trace} />}
              <div className="message-body">
                {item.role === 'assistant' ? (
                  <AssistantMarkdown content={item.content} hits={item.meta?.hits} onSource={onSource} />
                ) : (
                  item.content
                )}
              </div>
            </article>
          ))}
        </div>
      </article>
    </div>
  );
}

export default function ProductDemo({
  readOnly,
  drillEnabled,
  onSource,
}: {
  readOnly: boolean;
  drillEnabled: boolean | null;
  onSource: (hit: Hit) => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const [, section, id] = location.pathname.split('/').filter(Boolean);
  const sandboxTab = section === 'sandbox' || section === 'repairs';
  if (readOnly && sandboxTab) return <Navigate to="/demo/replay" replace />;
  const tab = section === 'cases' || section === 'replay' || sandboxTab ? section : 'video';
  const showSandbox = drillEnabled === true && !readOnly;
  const tabs = [
    { key: 'video', label: '演示视频' },
    { key: 'replay', label: 'Docker 实测回放' },
    { key: 'cases', label: '案例回放' },
    ...(showSandbox ? [{ key: 'sandbox', label: '测试沙箱' }, { key: 'repairs', label: '沙箱处置记录' }] : []),
  ];

  return (
    <div className="page-stack product-demo">
      <PageHeader title="产品演示" description="通过视频和真实案例了解告警发现、证据排查与受控修复验证。" />
      <Tabs
        activeKey={sandboxTab && !showSandbox ? 'video' : tab}
        items={tabs}
        onChange={next => navigate(next === 'video' ? '/demo' : '/demo/' + next)}
      />
      {tab === 'video' && <DrillWalkthrough hasActiveChat={false} guest={readOnly} />}
      {tab === 'replay' && <DockerReplay guest={readOnly} />}
      {tab === 'cases' && <DemoCases id={id} onSource={onSource} />}
      {sandboxTab && drillEnabled === null && <Spin />}
      {sandboxTab && (!drillEnabled || readOnly) && (
        <Alert type="info" title="当前部署未启用测试沙箱" action={<Link to="/demo">查看视频</Link>} />
      )}
      {tab === 'sandbox' && showSandbox && (
        <Investigation
          canApprove={!readOnly}
          initialId={id}
          onSource={onSource}
          initialRunId={new URLSearchParams(location.search).get('run') || undefined}
          opened={next => {
            if (next !== id) navigate(next ? '/demo/sandbox/' + encodeURIComponent(next) : '/demo/sandbox');
          }}
        />
      )}
      {tab === 'repairs' && showSandbox && <OperationRecords readOnly={readOnly} sandbox />}
    </div>
  );
}
