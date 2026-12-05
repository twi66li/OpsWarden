import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Input, Segmented, Space, Tag, Tooltip, Typography } from 'antd';
import {
  ArrowUpOutlined,
  ClearOutlined,
  CompressOutlined,
  ExpandOutlined,
  ExportOutlined,
  RadarChartOutlined,
  RobotOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { api, newRequestId, savedAuth, streamChat } from './api';
import type { AgentEvent, Hit, SessionHistory, Site } from './types';
import { MANAGED_API, type ManagedNode, type ManagedTelemetryEvidence } from './managedTypes';

type CopilotMode = 'telemetry' | 'knowledge';

type CopilotTurn = {
  id: string;
  question: string;
  answer: string;
  mode: CopilotMode;
  evidence?: ManagedTelemetryEvidence;
  tools?: string[];
  hits?: Hit[];
  error?: string;
};

function ShieldAvatar() {
  return (
    <span className="v2-copilot-avatar" aria-hidden="true">
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2.5L4 6.8v5.4c0 5 3.4 8.2 8 9.3 4.6-1.1 8-4.3 8-9.3V6.8l-8-4.3z" />
        <path d="M8.5 12.2h2.2l1.3-2.6 1.8 4.4 1.2-1.8h1.5" />
      </svg>
    </span>
  );
}

export default function WorkbenchCopilot({
  site,
  node,
  canUseTelemetry,
  expanded,
  onToggleExpand,
  onOpenFullChat,
  onSource,
  onTelemetry,
  externalPrompt,
  onExternalPromptConsumed,
}: {
  site?: Site;
  node?: ManagedNode;
  canUseTelemetry: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  onOpenFullChat: () => void;
  onSource?: (hit: Hit) => void;
  onTelemetry?: (data: ManagedTelemetryEvidence) => void;
  externalPrompt?: { id: number; text: string; preferTelemetry?: boolean } | null;
  onExternalPromptConsumed?: () => void;
}) {
  const telemetryReady = canUseTelemetry && !!site?.id && !!node?.online;
  const [mode, setMode] = useState<CopilotMode>(telemetryReady ? 'telemetry' : 'knowledge');
  const [turns, setTurns] = useState<CopilotTurn[]>([]);
  const [question, setQuestion] = useState('');
  const [phase, setPhase] = useState('');
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState('');
  const threadRef = useRef<string>('');
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastPromptId = useRef<number>(0);

  useEffect(() => {
    setMode(telemetryReady ? 'telemetry' : 'knowledge');
  }, [telemetryReady, site?.id]);

  useEffect(() => {
    setTurns([]);
    setError('');
    setPhase('');
    threadRef.current = '';
    abortRef.current?.abort();
  }, [site?.id]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [turns, phase]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const sendTelemetry = useCallback(
    async (text: string, turnId: string, signal: AbortSignal) => {
      if (!site?.id) throw new Error('请先选择一个站点');
      const response = await fetch(`${MANAGED_API}/sites/${site.id}/assist`, {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${savedAuth()?.access_token || ''}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question: text }),
      });
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => null);
        throw new Error(typeof body?.detail === 'string' ? body.detail : '站点实时排障暂不可用');
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            if (!frame.startsWith('data: ')) continue;
            const event = JSON.parse(frame.slice(6));
            if (event.type === 'phase') setPhase(event.message || '正在分析实时指标…');
            if (event.type === 'tool') {
              setTurns(prev => prev.map(item => item.id === turnId
                ? { ...item, tools: [...(item.tools || []), event.name] } : item));
            }
            if (event.type === 'evidence') {
              onTelemetry?.(event.data);
              setTurns(prev => prev.map(item => (item.id === turnId ? { ...item, evidence: event.data } : item)));
            }
            if (event.type === 'token') {
              setTurns(prev =>
                prev.map(item => (item.id === turnId ? { ...item, answer: item.answer + (event.text || '') } : item)),
              );
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    },
    [site?.id, onTelemetry],
  );

  const sendKnowledge = useCallback(
    async (text: string, turnId: string, signal: AbortSignal) => {
      let threadId = threadRef.current;
      if (!threadId) {
        const created = await api<{ id: string }>('/api/assistant/conversations', {
          method: 'POST',
          signal,
          body: JSON.stringify({ title: (site?.name ? `${site.name} · ` : '') + text.slice(0, 48) }),
        });
        threadId = created.id;
        threadRef.current = threadId;
      }
      const contextPrefix = site
        ? `[当前工作台站点：${site.name}${site.url ? ` (${site.url})` : ''}；Agent：${node?.online ? '在线' : '未连接'}]\n`
        : '';
      await streamChat(
        threadId,
        contextPrefix + text,
        (event: AgentEvent) => {
          if (event.type === 'phase') setPhase(event.message || '正在检索资料并思考…');
          if (event.type === 'tool_start') setPhase(`正在调用工具 ${event.name || ''}…`);
          if (event.type === 'answer_reset') {
            setTurns(prev => prev.map(item => (item.id === turnId ? { ...item, answer: '' } : item)));
          }
          if (event.type === 'token') {
            setTurns(prev =>
              prev.map(item => (item.id === turnId ? { ...item, answer: item.answer + (event.delta || '') } : item)),
            );
          }
          if (event.type === 'final' && event.answer) {
            setTurns(prev =>
              prev.map(item => (item.id === turnId && !item.answer ? { ...item, answer: event.answer || '' } : item)),
            );
          }
          if (event.type === 'error') {
            throw new Error(event.message || '助手回复失败');
          }
        },
        signal,
        'chat',
        newRequestId(),
      );
      if (signal.aborted) return;
      const history = await api<SessionHistory>(`/api/assistant/conversations/${threadId}`, { signal });
      const lastAssistant = [...history.messages].reverse().find(m => m.role === 'assistant');
      if (lastAssistant) {
        setTurns(prev =>
          prev.map(item =>
            item.id === turnId
              ? {
                  ...item,
                  answer: lastAssistant.content || item.answer,
                  hits: lastAssistant.meta?.hits,
                }
              : item,
          ),
        );
      }
    },
    [site, node?.online],
  );

  const ask = useCallback(
    async (rawText?: string, overrideMode?: CopilotMode) => {
      const text = (rawText ?? question).trim();
      if (!text || asking) return;
      const chosenMode = overrideMode || mode;
      const activeMode: CopilotMode = chosenMode === 'telemetry' && !telemetryReady ? 'knowledge' : chosenMode;
      const turnId = newRequestId();
      const controller = new AbortController();
      abortRef.current?.abort();
      abortRef.current = controller;

      setQuestion('');
      setError('');
      setAsking(true);
      setPhase(activeMode === 'telemetry' ? '正在经 Node Agent 读取指标、拓扑与慢请求…' : '正在连接运维助手与知识库…');
      setTurns(prev => [...prev, { id: turnId, question: text, answer: '', mode: activeMode }]);

      try {
        if (activeMode === 'telemetry') {
          await sendTelemetry(text, turnId, controller.signal);
        } else {
          await sendKnowledge(text, turnId, controller.signal);
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          const msg = (e as Error).message || '请求失败';
          setError(msg);
          setTurns(prev => prev.map(item => (item.id === turnId ? { ...item, error: msg } : item)));
        }
      } finally {
        if (!controller.signal.aborted) {
          setAsking(false);
          setPhase('');
        }
      }
    },
    [asking, mode, question, sendKnowledge, sendTelemetry, telemetryReady],
  );

  useEffect(() => {
    if (!externalPrompt || externalPrompt.id === lastPromptId.current) return;
    lastPromptId.current = externalPrompt.id;
    const targetMode: CopilotMode = externalPrompt.preferTelemetry && telemetryReady ? 'telemetry' : mode;
    setMode(targetMode);
    void ask(externalPrompt.text, targetMode);
    onExternalPromptConsumed?.();
  }, [externalPrompt, telemetryReady, mode, ask, onExternalPromptConsumed]);

  const prompts = telemetryReady
    ? [
        '哪个接口最慢？耗时主要在网关还是上游？',
        '全面体检当前站点 CPU/内存水位与容器健康态',
        '检查当前 Nginx 反代路由配置与潜在瓶颈',
        '如果线上突发 502，结合手册应先查什么？',
      ]
    : [
        '结合站点背景和知识库，如何排查 Nginx 502？',
        'Docker 容器 OOM 反复退出该如何定位与止损？',
        '接口响应变慢时怎么区分网关、应用和数据库瓶颈？',
        '给我一份上线前的只读自检清单',
      ];

  return (
    <section className={`v2-copilot-panel ${expanded ? 'is-expanded' : ''}`} aria-label="AI 运维助手">
      <header className="v2-copilot-header">
        <div className="v2-copilot-brand">
          <ShieldAvatar />
          <div className="v2-copilot-title-wrap">
            <div className="v2-copilot-title-row">
              <strong>OpsPilot 运维助手</strong>
              <Tag color={telemetryReady ? 'green' : 'processing'} className="v2-copilot-badge">
                {telemetryReady ? '实时 Agent 已接入' : '知识库协同'}
              </Tag>
            </div>
            <span className="v2-copilot-sub">
              {site ? `当前上下文：${site.name}` : '未绑定站点 · 通用运维咨询'}
            </span>
          </div>
        </div>
        <Space size={4}>
          {turns.length > 0 && (
            <Tooltip title="清空当前面板对话">
              <Button
                type="text"
                size="small"
                icon={<ClearOutlined />}
                disabled={asking}
                onClick={() => {
                  setTurns([]);
                  setError('');
                  threadRef.current = '';
                }}
              />
            </Tooltip>
          )}
          <Tooltip title={expanded ? '恢复工作台分栏' : '全屏展开助手'}>
            <Button
              type="text"
              size="small"
              aria-label={expanded ? '恢复工作台分栏' : '全屏展开助手'}
              icon={expanded ? <CompressOutlined /> : <ExpandOutlined />}
              onClick={onToggleExpand}
            />
          </Tooltip>
          <Tooltip title="打开完整对话历史页">
            <Button
              type="text"
              size="small"
              aria-label="打开完整对话历史页"
              icon={<ExportOutlined />}
              onClick={onOpenFullChat}
            />
          </Tooltip>
        </Space>
      </header>

      <div className="v2-copilot-modebar">
        <Segmented
          size="small"
          block
          value={mode}
          onChange={val => setMode(val as CopilotMode)}
          options={[
            {
              value: 'telemetry',
              disabled: !telemetryReady,
              label: (
                <Space size={4}>
                  <RadarChartOutlined />
                  <span>站点实时排查</span>
                </Space>
              ),
            },
            {
              value: 'knowledge',
              label: (
                <Space size={4}>
                  <RobotOutlined />
                  <span>知识库与排障</span>
                </Space>
              ),
            },
          ]}
        />
      </div>

      <div className="v2-copilot-stream" ref={scrollRef} role="log" aria-live="polite" aria-label="工作台运维助手对话">
        {turns.length === 0 ? (
          <div className="v2-copilot-empty">
            <div className="v2-copilot-welcome">
              <ThunderboltOutlined className="v2-welcome-icon" />
              <h4>{telemetryReady ? `随时守护「${site?.name}」` : '你的 24 小时 AI 运维副驾'}</h4>
              <p>
                {telemetryReady
                  ? '已直连节点 Agent，可直接读取主机指标、容器状态、Nginx 拓扑与慢请求日志，输出证据化排查与优化建议。'
                  : '可结合站点架构与 20+ 篇官方及私有排障手册解答疑问；为站点接入 Node Agent 后即可实时分析线上遥测数据。'}
              </p>
            </div>
            <div className="v2-prompt-chips">
              {prompts.map(text => (
                <button
                  key={text}
                  type="button"
                  className="v2-prompt-chip"
                  disabled={asking}
                  onClick={() => void ask(text, text.includes('手册') && telemetryReady ? 'knowledge' : mode)}
                >
                  {text}
                </button>
              ))}
            </div>
          </div>
        ) : (
          turns.map(turn => (
            <div key={turn.id} className="v2-turn">
              <div className="v2-bubble-user">
                <Tag className="v2-turn-tag">{turn.mode === 'telemetry' ? '实时遥测' : '知识库'}</Tag>
                <span>{turn.question}</span>
              </div>
              <div className="v2-bubble-ai">
                {turn.evidence && (
                  <details className="v2-evidence-fold">
                    <summary>
                      已采集站点实时证据 ·{' '}
                      {turn.evidence.http?.slow_routes?.[0]
                        ? `最慢 ${turn.evidence.http.slow_routes[0].path} (P95 ${turn.evidence.http.slow_routes[0].p95_seconds}s)`
                        : `CPU ${turn.evidence.metrics?.cpu_pct?.toFixed(1) ?? '—'}% / 内存 ${turn.evidence.metrics?.mem_pct?.toFixed(1) ?? '—'}%`}
                    </summary>
                    <pre className="v2-evidence-pre">{JSON.stringify(turn.evidence, null, 2)}</pre>
                  </details>
                )}
                {!!turn.tools?.length && <Typography.Text type="secondary">已查询 {turn.tools.join('、')}</Typography.Text>}
                <div className="v2-ai-text">{turn.answer || (turn.error ? '' : '正在整理分析结果…')}</div>
                {turn.error && <Alert type="error" showIcon title={turn.error} style={{ marginTop: 8 }} />}
                {turn.hits && turn.hits.length > 0 && (
                  <div className="v2-citation-bar">
                    <span className="muted">引用依据：</span>
                    {turn.hits.slice(0, 4).map((hit, idx) => (
                      <button
                        key={hit.chunk_id || idx}
                        type="button"
                        className="v2-citation-pill"
                        onClick={() => onSource?.(hit)}
                      >
                        [{hit.citation_id || idx + 1}] {hit.doc_title}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))
        )}
        {phase && (
          <div className="v2-copilot-phase" role="status">
            <span className="v2-pulse-dot" />
            <span>{phase}</span>
          </div>
        )}
      </div>

      {error && turns.length === 0 && (
        <Alert type="error" showIcon title={error} closable onClose={() => setError('')} style={{ margin: '0 14px 8px' }} />
      )}

      <footer className="v2-copilot-composer">
        <Input.TextArea
          aria-label="向工作台运维助手提问"
          value={question}
          disabled={asking}
          autoSize={{ minRows: 2, maxRows: 4 }}
          maxLength={2000}
          placeholder={
            telemetryReady
              ? `针对「${site?.name}」提问：慢接口原因、资源水位、Nginx 优化…（Enter 发送）`
              : '提问网站故障、性能排查或运维知识…（Enter 发送，Shift+Enter 换行）'
          }
          onChange={e => setQuestion(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void ask();
            }
          }}
        />
        <div className="v2-copilot-composer-bar">
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {mode === 'telemetry' && telemetryReady
              ? '自动采集主机指标 + Nginx 慢请求 + 拓扑'
              : '混合检索官方/私有手册 · 只读安全'}
          </Typography.Text>
          <Button
            type="primary"
            aria-label="发送"
            icon={<ArrowUpOutlined aria-hidden="true" />}
            loading={asking}
            disabled={!question.trim()}
            onClick={() => void ask()}
          >
            发送
          </Button>
        </div>
      </footer>
    </section>
  );
}
