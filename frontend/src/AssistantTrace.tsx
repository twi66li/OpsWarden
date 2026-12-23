import { useEffect, useState } from 'react';
import { Button } from 'antd';
import { RightOutlined, DownOutlined } from '@ant-design/icons';
import CaseThread, { type CaseStepStatus, type CaseThreadItem } from './ui/CaseThread';
import StatusTag from './StatusTag';
import type { AgentEvent, AssistantTraceData } from './types';

export function isTraceEvent(event: AgentEvent) {
  return ['phase', 'plan_round', 'plan_round_end', 'tool_plan', 'tool_start', 'tool'].includes(event.type);
}

export function traceData(events: AgentEvent[]): AssistantTraceData {
  const tools = new Map<string, AgentEvent>();
  for (const event of events) {
    if (event.type === 'tool_start' || event.type === 'tool') {
      tools.set(event.tool_call_id ? `${event.round ?? ''}:${event.tool_call_id}` : `tool-${tools.size}`, event);
    }
  }
  return {
    steps: events.filter(event => event.type !== 'tool' && event.type !== 'tool_start'),
    tools: [...tools.values()],
  };
}

function stepState(status?: string, stage?: string): CaseStepStatus {
  if (status === 'running') return 'active';
  if (status === 'error' || status === 'failed' || status === 'timeout') return 'failed';
  if (status === 'stopped' || status === 'cancelled' || stage === 'queued') return 'pending';
  return 'done';
}

function stepStageLabel(step: AgentEvent): string {
  if (step.stage === 'env_context') return '现场';
  if (step.stage === 'rag') return '资料';
  if (step.stage === 'post_verify') return '核对';
  if (step.type === 'plan_round' || step.type === 'plan_round_end') {
    return step.round ? `第 ${step.round} 轮` : '规划';
  }
  return '取证';
}

function foldSteps(events: AgentEvent[], busy: boolean, status: string) {
  const steps: AgentEvent[] = [];
  const running = new Map<string, number>();
  for (const event of events) {
    const key = event.type.startsWith('plan_round') ? `round:${event.round}` : event.stage;
    const index = key ? running.get(key) : undefined;
    if (key && index !== undefined && event.status !== 'running') {
      const start = steps[index];
      steps[index] = {
        ...start,
        ...event,
        at: start.at || event.at,
        message: event.message || start.message,
        duration_ms: start.at && event.at ? Math.max(0, Date.parse(event.at) - Date.parse(start.at)) : undefined,
      };
      running.delete(key);
    } else {
      if (key && event.status === 'running') running.set(key, steps.length);
      steps.push(event);
    }
  }
  return steps.map((step, index) =>
    step.status === 'running' && (!busy || index < steps.length - 1)
      ? {
          ...step,
          status: index < steps.length - 1 || status === '已完成' ? 'ok' : status === '已中止' ? 'stopped' : 'warning',
        }
      : step,
  );
}

function toolSummary(item: AgentEvent) {
  if (item.type === 'tool_start') return '正在读取证据';
  if (typeof item.summary === 'string' && item.summary) return item.summary;
  switch (item.status || item.result?.status) {
    case 'timeout':
      return '工具超时，证据暂不可用';
    case 'no_samples':
      return '当前范围内暂无样本';
    case 'unavailable':
      return '数据源暂不可用';
    case 'error':
      return '工具执行失败';
  }
  if (item.executed === false) return '工具已跳过';
  return '工具已返回';
}

export default function AssistantTrace({
  data,
  busy = false,
  onStop,
  status = data.status === 'cancelled' ? '已中止' : data.status && data.status !== 'completed' ? '未完成' : '已完成',
}: {
  data: AssistantTraceData;
  busy?: boolean;
  onStop?: () => void;
  status?: string;
}) {
  const [expanded, setExpanded] = useState(busy);
  const [selected, setSelected] = useState<number>();
  const [failOpen, setFailOpen] = useState<Record<number, boolean>>({});
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!busy) return;
    setExpanded(true);
    const timer = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [busy]);

  const stamps = [...data.steps, ...data.tools]
    .flatMap(row => (row.at ? [Date.parse(row.at)] : []))
    .filter(Number.isFinite);
  const first = stamps.length ? Math.min(...stamps) : now;
  const end = busy ? now : stamps.length ? Math.max(...stamps) : first;
  const elapsed = Math.max(0, data.duration_ms ?? end - first);
  const rounds = data.rounds ?? Math.max(0, ...data.steps.map(step => step.round ?? 0));
  const toolCount = data.tool_count ?? data.tools.filter(tool => tool.executed !== false).length;
  const folded = foldSteps(data.steps, busy, status);
  const stepCount = folded.length + (toolCount > 0 ? 0 : 0);
  const tool = data.tools[selected ?? -1];
  const toolElapsed = tool?.elapsed_ms ?? tool?.duration_ms;
  const rawResult =
    typeof tool?.data === 'string'
      ? tool.data
      : typeof tool?.result?.data === 'string'
        ? tool.result.data
        : undefined;
  const result = rawResult ? rawResult.replace(/<\/?untrusted_log_data>/gi, '').trim() : undefined;
  const badgeStatus = busy ? 'running' : status === '已完成' ? 'healthy' : status === '已中止' ? 'muted' : 'warn';
  const verifyWarnings = data.steps
    .filter(step => step.stage === 'post_verify' && step.detail?.warnings?.length)
    .flatMap(step => step.detail?.warnings || [])
    .map(w => w.replace(/^[·•\s]+/, '').trim())
    .filter(Boolean);

  if (
    !busy &&
    status === '已完成' &&
    !toolCount &&
    !rounds &&
    !data.steps.some(step => step.status === 'warning' || step.status === 'error' || step.stage === 'env_context')
  ) {
    return null;
  }

  const threadSteps: CaseThreadItem[] = folded.map((step, index) => {
    const state = stepState(step.status, step.stage);
    const observation = step.detail?.observation;
    const duration =
      step.duration_ms ?? (state === 'active' && step.at ? Math.max(0, now - Date.parse(step.at)) : undefined);
    const timeText = step.at
      ? `${new Date(step.at).toLocaleTimeString('zh-CN', { hour12: false })}${duration !== undefined && duration >= 100 ? ` · ${(duration / 1000).toFixed(1)}s` : ''}`
      : undefined;

    const hasDetail = Boolean(
      step.summary ||
        step.tools?.length ||
        step.failures?.length ||
        step.detail?.warnings?.length ||
        (typeof observation === 'object' && observation !== null && 'type' in observation),
    );

    return {
      key: `step-${index}`,
      label: stepStageLabel(step),
      summary: step.message || step.name || '执行步骤',
      status: state,
      time: timeText,
      detail: hasDetail ? (
        <div className="trace-step-extra">
          {typeof step.summary === 'string' && <p className="trace-step-summary">{step.summary}</p>}
          {!!step.tools?.length && (
            <div className="trace-plan-tools">
              {step.tools.map((item, idx) => (
                <code key={item.name + idx} title={item.args_brief}>
                  {item.label || item.name}
                </code>
              ))}
            </div>
          )}
          {!!step.failures?.length && (
            <>
              <button
                type="button"
                className="trace-fail-link"
                onClick={() => setFailOpen(prev => ({ ...prev, [index]: !prev[index] }))}
              >
                失败 {step.failures.length} 个
              </button>
              {failOpen[index] && (
                <div className="trace-fail-box">
                  {step.failures.map((entry, i) => (
                    <div key={i}>
                      <strong>{entry.name}</strong>：{entry.reason}（{entry.fallback}）
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
          {!!step.detail?.warnings?.length && (
            <ul className="trace-warnings">
              {step.detail.warnings.map(note => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
          {typeof observation === 'object' && observation !== null && 'type' in observation && (
            <details className="trace-observation">
              <summary>查看 {String(observation.type)}</summary>
              <pre className="evidence-lines">{JSON.stringify(observation, null, 2)}</pre>
            </details>
          )}
        </div>
      ) : undefined,
    };
  });

  return (
    <section className="chat-trace" aria-label="排查过程">
      <div className="chat-trace-head">
        <button
          type="button"
          className="chat-trace-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          <span className="chat-trace-chevron" aria-hidden="true">
            {expanded ? <DownOutlined /> : <RightOutlined />}
          </span>
          <span className="chat-trace-title">
            查看排查过程（{stepCount || toolCount || 1} 步）
          </span>
        </button>
        <span className="chat-trace-meta mono">
          {(elapsed / 1000).toFixed(1)}s{rounds ? ` · ${rounds} 轮` : ''}
          {toolCount ? ` · ${toolCount} 次取证` : ''}
        </span>
        <div className="chat-trace-right">
          <StatusTag status={badgeStatus} label={busy ? '排查中' : status} />
          {busy && onStop && (
            <Button size="small" danger onClick={onStop}>
              停止生成
            </Button>
          )}
        </div>
      </div>

      {!expanded && verifyWarnings.length > 0 && (
        <div className="chat-trace-guardrail" role="alert">
          <strong>处置红线提醒：</strong>
          <span>{verifyWarnings.join('；')}</span>
        </div>
      )}

      {expanded && (
        <div className="chat-trace-body">
          <CaseThread items={threadSteps} size="full" />
          {!!data.tools.length && (
            <div className="chat-trace-tools" aria-label="工具执行结果">
              <div className="chat-trace-tool-list">
                {data.tools.map((item, index) => {
                  const ms = item.elapsed_ms ?? item.duration_ms;
                  const summary =
                    item.type === 'tool_start' && !busy
                      ? status === '已中止'
                        ? '读取已停止'
                        : '读取未完成'
                      : toolSummary(item);
                  const active = selected === index;
                  return (
                    <button
                      type="button"
                      className={`chat-trace-tool-row${active ? ' is-selected' : ''}`}
                      aria-expanded={active}
                      key={index}
                      onClick={() => setSelected(active ? undefined : index)}
                    >
                      <span className="chat-trace-tool-name">{item.label || item.name}</span>
                      <span className="chat-trace-tool-summary">{summary}</span>
                      {ms !== undefined && <span className="chat-trace-tool-ms mono">{Math.round(ms)}ms</span>}
                    </button>
                  );
                })}
              </div>
              {tool && (
                <div className="chat-trace-tool-detail">
                  <div className="chat-trace-tool-detail-head">
                    <code className="mono">{tool.name}</code>
                    {toolElapsed !== undefined && <span className="mono">{Math.round(toolElapsed)} ms</span>}
                  </div>
                  <div className="chat-trace-tool-block">
                    <span className="chat-trace-tool-label">入参</span>
                    <pre className="mono">{JSON.stringify(tool.args || {}, null, 2)}</pre>
                  </div>
                  <div className="chat-trace-tool-block">
                    <span className="chat-trace-tool-label">返回证据</span>
                    {result ? (
                      <pre className="mono">{result}</pre>
                    ) : (
                      <p className="muted">{tool.type === 'tool_start' ? '正在等待返回…' : '暂无原文'}</p>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
