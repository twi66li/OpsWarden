import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, App, Button, Drawer, Empty, Input, Modal, Select, Space, Switch, Tag } from 'antd';
import { ArrowUpOutlined, HistoryOutlined, PlusOutlined, SafetyCertificateOutlined, ToolOutlined } from '@ant-design/icons';
import { api, followChat, formatTime, newRequestId, post, savedAuth, streamChat, StreamDisconnected, streamSiteAssist, visitorChatKey } from './api';
import ConversationMenu from './ConversationMenu';
import TrendEvidenceCard from './TrendEvidenceCard';
import { approvalNotice, managedStateLabel } from './managedTypes';
import AssistantIncident from './AssistantIncident';
import AssistantTrace, { isTraceEvent, traceData } from './AssistantTrace';
import AssistantMarkdown from './AssistantMarkdown';
import { COMPOSITE_DEMO_PRESETS, type CompositeDemoPreset } from './compositeDemoTraces';
import type { AssistantRequest } from './assistantContext';
import ChatApprovalCard from './ChatApprovalCard';
import ChatDiagnosisCard from './ChatDiagnosisCard';
import EvidenceSummary, { RedactionNotice } from './EvidenceSummary';
import { MANAGED_ACTIONS, type ManagedNode } from './managedTypes';
import { type PersonalModel } from './AssistantSettings';
import { BrandMark } from './themeMode';
import StatusTag from './StatusTag';
import type {
  AgentEvent,
  AssistantTraceData,
  ChatApprovalTicket,
  ChatMessage,
  EvidencePreview,
  Hit,
  PersonalCase,
  SessionHistory,
  Site,
  Workflow,
} from './types';

const conversations = '/api/assistant/conversations';
const replaySite = 'visitor-demo-docker-replay';
type VisitorTurnHistory = { messages: ChatMessage[]; siteId?: string };
type VisitorNotebook = VisitorTurnHistory & { archive: VisitorTurnHistory[] };

function readVisitorChat(): VisitorNotebook {
  try {
    const value = JSON.parse(sessionStorage.getItem(visitorChatKey) || 'null');
    if (Array.isArray(value)) return { messages: value, archive: [] };
    if (Array.isArray(value?.messages)) {
      return { ...value, archive: Array.isArray(value.archive) ? value.archive : [] };
    }
  } catch {
    /* 浏览器存储不可用。 */
  }
  return { messages: [], archive: [] };
}

function saveVisitorChat(messages: ChatMessage[], siteId?: string, archive = readVisitorChat().archive) {
  try {
    sessionStorage.setItem(
      visitorChatKey,
      JSON.stringify({ siteId, messages: messages.slice(-24), archive: archive.slice(0, 8) }),
    );
  } catch {
    /* 保留页面内已加载的对话。 */
  }
}

type Thread = {
  site_name?: string;
  incident_name?: string;
  incident_id?: string;
  incident_status?: string;
  id: string;
  title: string;
  created_at?: string;
  read_only?: boolean;
};

type DiagnoseOut = {
  case: PersonalCase;
  workflow: Workflow;
  prompt: string;
  redaction: NonNullable<ChatMessage['meta']>['redaction'];
};

const LOG_SIGNAL =
  /(\b(ERROR|WARN|WARNING|CRITICAL|FATAL|Traceback|Exception|HTTP\/\d|50[0234]|40[013489]|429|timeout)\b|超时|异常|报错|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2})/i;

function looksLikeLog(text: string) {
  const trimmed = text.trim();
  return (trimmed.split('\n').length >= 3 || trimmed.length >= 140) && LOG_SIGNAL.test(trimmed);
}

const QUICK_PROMPTS = [
  {
    label: '查看最近 2 小时的资源水位和探针趋势',
    prompt: '查询最近两小时的主机与探针趋势，评估是否存在内存泄漏或突刺风险。',
  },
  {
    label: '分析当前站点最慢的接口',
    prompt: '帮我分析当前站点最慢的接口以及主要耗时在网关还是上游应用。',
  },
  {
    label: '总结 Nginx 502 和容器 OOM 的排查方法',
    prompt: '结合知识库手册，总结 Nginx 502 与容器 OOMKilled 的标准排查与止血步骤。',
  },
];

export default function AssistantChat({
  id,
  open,
  model,
  configure,
  onSource,
  onIssues,
  request,
  contextSite,
  compact,
  fullScreen,
  active,
}: {
  id?: string;
  open: (id?: string, reset?: boolean) => void;
  model: PersonalModel | null;
  configure: () => void;
  onSource: (hit: Hit) => void;
  onIssues: (caseId: string) => void;
  request?: AssistantRequest;
  contextSite?: string;
  compact?: boolean;
  fullScreen?: boolean;
  active?: boolean;
}) {
  const { message, modal } = App.useApp();
  const guest = !!savedAuth()?.is_guest;
  const [threads, setThreads] = useState<Thread[]>([]);
  const [loadingSites, setLoadingSites] = useState(true);
  const [sites, setSites] = useState<Site[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>(() => (guest && !id ? readVisitorChat().messages : []));
  const [cases, setCases] = useState<Record<string, PersonalCase>>({});
  const [question, setQuestion] = useState('');
  const [draft, setDraft] = useState('');
  const [draftHits, setDraftHits] = useState<Hit[]>([]);
  const [draftApprovals, setDraftApprovals] = useState<ChatApprovalTicket[]>([]);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [historyReadOnly, setReadOnly] = useState(false);
  const [runId, setRunId] = useState('');
  const [diagCaseId, setDiagCaseId] = useState('');
  const [diagPhase, setDiagPhase] = useState('');
  const [diagRunId, setDiagRunId] = useState('');
  const [diagModalOpen, setDiagModalOpen] = useState(false);
  const [ticketModalOpen, setTicketModalOpen] = useState(false);
  const [ticketBusy, setTicketBusy] = useState(false);
  const ticketLoad = useRef<AbortController | null>(null);
  const ticketRetry = useRef<{ key: string; id: string } | null>(null);
  const [ticketLoading, setTicketLoading] = useState(false);
  const [ticketAction, setTicketAction] = useState('restart_container');
  const [ticketTarget, setTicketTarget] = useState<string | undefined>();
  const [ticketReason, setTicketReason] = useState('');
  const [siteContainers, setSiteContainers] = useState<{ name: string; status: string }[]>([]);
  const [siteOnline, setSiteOnline] = useState(true);
  const [targetCaseId, setTargetCaseId] = useState<string | undefined>();
  const [stepIndex, setStepIndex] = useState<number | undefined>();
  const [siteId, setSiteId] = useState<string | undefined>();
  const [evLabel, setEvLabel] = useState('日志片段');
  const [evText, setEvText] = useState('');
  const [evNote, setEvNote] = useState('');
  const [evPreview, setEvPreview] = useState<EvidencePreview | null>(null);
  const [modalBusy, setModalBusy] = useState(false);
  const current = useRef<string | undefined>(undefined);
  const controller = useRef<AbortController | null>(null);
  const demoRequest = useRef<AbortController | null>(null);
  const retry = useRef<{ id: string; key: string; direct: PersonalModel | null } | null>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const [boundSite, setBoundSite] = useState<string | undefined>(() => (guest ? readVisitorChat().siteId : undefined));
  const [analyzeOnly, setAnalyzeOnly] = useState(guest);
  const [telemetry, setTelemetry] = useState(guest);
  const [attachment, setAttachment] = useState<string>();
  const [trace, setTrace] = useState<AgentEvent[]>([]);
  const [traceStatus, setTraceStatus] = useState('已完成');
  const selectedSite = boundSite || (guest ? sites.find(site => site.id === replaySite)?.id || sites[0]?.id : undefined);
  const targetSite = sites.find(site => site.id === selectedSite);
  const siteRequest = selectedSite && request?.siteId === selectedSite ? request : undefined;
  const snapshotId = siteRequest?.snapshotId;
  const usesAssist = guest || !!selectedSite || !!attachment || !!snapshotId;
  const title = threads.find(thread => thread.id === id)?.title;
  const [historyQuery, setHistoryQuery] = useState('');
  const history = threads.filter(
    t =>
      !t.read_only &&
      [t.title, t.site_name, t.incident_name].join(' ').toLowerCase().includes(historyQuery.trim().toLowerCase()),
  );

  useEffect(() => {
    if (!historyOpen) return;
    const ctrl = new AbortController();
    api<Thread[]>(conversations, { signal: ctrl.signal })
      .then(setThreads)
      .catch(e => {
        if (!ctrl.signal.aborted) setError(e.message);
      });
    return () => ctrl.abort();
  }, [guest, historyOpen]);

  const readOnly = historyReadOnly;

  useEffect(() => {
    const req = new AbortController();
    if (!guest) {
      api<Thread[]>(conversations, { signal: req.signal })
        .then(setThreads)
        .catch(e => {
          if (!req.signal.aborted) setError(e.message);
        });
    }
    return () => {
      req.abort();
      controller.current?.abort();
    };
  }, [guest]);

  useEffect(() => {
    if (!active) return;
    const req = new AbortController();
    setLoadingSites(true);
    api<Site[]>('/api/support/sites', { signal: req.signal })
      .then(rows => { if (!req.signal.aborted) setSites(rows); })
      .catch(() => {
        if (!req.signal.aborted) setError('站点列表加载失败，可刷新页面重试或继续普通知识问答。');
      })
      .finally(() => {
        if (!req.signal.aborted) setLoadingSites(false);
      });
    return () => req.abort();
  }, [guest, active, request, contextSite]);

  useEffect(() => {
    if (current.current === id) return;
    current.current = id;
    followLatest.current = true;
    controller.current?.abort();
    const req = new AbortController();
    controller.current = req;
    setMessages(guest && !id ? readVisitorChat().messages : []);
    if (!guest) {
      setBoundSite(undefined);
      setAnalyzeOnly(false);
      setTelemetry(false);
    }
    setAttachment(undefined);
    setTicketModalOpen(false);
    setCases({});
    setDraft('');
    setDraftHits([]);
    setDraftApprovals([]);
    setQuestion('');
    setError('');
    setPending('');
    setReadOnly(false);
    setTrace([]);
    setTraceStatus('已完成');
    setRunId('');
    setDiagCaseId('');
    setDiagPhase('');
    setDiagRunId('');
    retry.current = null;
    setBusy(!!id);
    if (id) {
      void read(id, req.signal, true)
        .catch(e => {
          if (!req.signal.aborted) setError(e.message);
        })
        .finally(() => {
          if (!req.signal.aborted) setBusy(false);
        });
    }
  }, [id]);

  useEffect(() => {
    const hasConversation = messages.length > 0 || !!pending || busy;
    if (timeline.current && followLatest.current && hasConversation) {
      timeline.current.scrollTop = timeline.current.scrollHeight;
    } else if (timeline.current && !hasConversation) {
      timeline.current.scrollTop = 0;
    }
  }, [messages, pending, draft, draftApprovals.length, diagPhase, trace.length, busy]);

  useEffect(() => () => demoRequest.current?.abort(), [id, selectedSite, request, active]);

  useEffect(() => {
    setTicketModalOpen(false);
    return () => ticketLoad.current?.abort();
  }, [selectedSite]);

  useEffect(() => {
    if (contextSite && !id) {
      if (contextSite !== selectedSite) setAttachment(undefined);
      setBoundSite(contextSite);
    }
  }, [contextSite]);

  useEffect(() => {
    if (request?.siteId) {
      if (request.siteId !== selectedSite) setAttachment(undefined);
      setBoundSite(request.siteId);
    }
    if (request?.question) setQuestion(request.question);
    if (request?.evidence) setAttachment(request.evidence);
    if (request?.telemetry !== undefined) setTelemetry(guest || request.telemetry);
    else if (request?.siteId) setTelemetry(true);
  }, [request, guest]);

  function addTrace(event: AgentEvent) {
    setTrace(previous => [...previous.slice(-79), { ...event, at: event.at || new Date().toISOString() }]);
  }

  function events(event: AgentEvent) {
    if (event.run_id) setRunId(event.run_id);
    if (isTraceEvent(event)) addTrace(event);
    if (event.type === 'answer_reset') setDraft('');
    if (event.type === 'retrieval') setDraftHits(event.hits || []);
    if (event.type === 'token') setDraft(previous => previous + (event.delta || ''));
    if (event.type === 'error') {
      setTraceStatus('未完成');
      setError(event.message || '回复失败，请稍后重试');
    }
  }

  function diagEvents(event: AgentEvent) {
    if (event.run_id) setDiagRunId(event.run_id);
    if (event.type === 'phase') setDiagPhase(event.message || '正在分析证据…');
    if (event.type === 'tool_start') setDiagPhase('正在检索相关资料…');
    if (event.type === 'tool') setDiagPhase('已取得资料，正在整理结论…');
    if (event.type === 'error') setError(event.message || '诊断未完成，证据已保留');
  }

  async function refreshCase(caseId: string, signal?: AbortSignal) {
    const saved = await api<PersonalCase>('/api/support/cases/' + caseId, signal ? { signal } : undefined);
    if (signal?.aborted) return;
    setCases(prev => ({ ...prev, [caseId]: saved }));
  }

  async function read(threadId: string, signal: AbortSignal, resume = false) {
    const result = await api<SessionHistory>(conversations + '/' + threadId, { signal });
    if (signal.aborted) return;
    setMessages(result.messages);
    if (resume && !guest) {
      const last = result.messages.at(-1)?.meta;
      const lastSite = last?.case_id ? result.cases?.[last.case_id]?.site_id : last?.managed_site_id;
      setBoundSite(lastSite || (!result.messages.length && fullScreen ? contextSite : undefined));
      setAnalyzeOnly(last?.allow_actions === false);
    }
    setReadOnly(!!result.read_only);
    const loadedCases = result.cases || {};
    setCases(loadedCases);
    if (resume && result.active_run_id) {
      setRunId(result.active_run_id);
      await followChat(result.active_run_id, events, signal);
      await read(threadId, signal);
      return;
    }
    if (resume) {
      const activeDiag = Object.values(loadedCases).find(c => c.active_run_id);
      if (activeDiag?.active_run_id) {
        setDiagCaseId(activeDiag.id);
        setDiagRunId(activeDiag.active_run_id);
        setDiagPhase('正在继续后台诊断…');
        await followChat(activeDiag.active_run_id, diagEvents, signal);
        await refreshCase(activeDiag.id, signal);
        setDiagCaseId('');
        setDiagRunId('');
        setDiagPhase('');
      }
    }
  }

  async function ensureThread(seedTitle: string, signal: AbortSignal) {
    if (id) return id;
    const thread = await api<Thread>(conversations, {
      method: 'POST',
      body: JSON.stringify({ title: seedTitle.slice(0, 70) || '新对话' }),
      signal,
    });
    signal.throwIfAborted();
    current.current = thread.id;
    setThreads(previous => [thread, ...previous]);
    open(thread.id);
    return thread.id;
  }

  async function send(preset?: string, previousEvidence?: { evidence: string; site?: string }) {
    const text = (preset ?? question).trim();
    if (!text || busy || !!diagCaseId || readOnly || (guest && loadingSites)) return;
    if (
      !preset &&
      !guest &&
      !analyzeOnly &&
      !previousEvidence &&
      !attachment &&
      !snapshotId &&
      !telemetry &&
      looksLikeLog(text)
    ) {
      const target = activeCaseInThread();
      await startDiagnosis({
        text,
        label: target?.plan ? '复测结果' : '粘贴的日志片段',
        caseId: target?.id,
        siteId: selectedSite,
        clearComposer: true,
      });
      return;
    }
    const wantsTrend = !previousEvidence && /趋势|突刺|内存泄漏/.test(text) && /探针|主机|站点|服务器/.test(text);
    const turnSite =
      previousEvidence?.site || selectedSite || (wantsTrend && sites.length === 1 ? sites[0].id : undefined);
    if (wantsTrend && !turnSite) {
      setQuestion(text);
      setError(
        loadingSites
          ? '正在加载站点，请稍后发送。'
          : sites.length
            ? '请选择要查询的站点，然后发送。'
            : '请先接入站点，或打开产品演示查看 Docker 实测回放。',
      );
      return;
    }
    if (wantsTrend && turnSite !== selectedSite) setBoundSite(turnSite);
    const excerpt = previousEvidence?.evidence || attachment;
    const useSite = usesAssist || !!previousEvidence || !!turnSite;
    const limit = useSite ? 2000 : 8000;
    if (text.length > limit) {
      setError(`当前提问最多支持 ${limit} 字，请缩短后再发送。`);
      return;
    }
    const mode = previousEvidence
      ? 'interpret'
      : wantsTrend || (telemetry && !guest) || attachment || snapshotId || siteRequest?.telemetry
        ? 'diagnose'
        : 'auto';
    if (model?.key && (text.includes(model.key) || excerpt?.includes(model.key))) {
      setError('消息包含当前模型凭据，请移除后再发送。');
      return;
    }
    demoRequest.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const { signal } = abort;
    followLatest.current = true;
    setBusy(true);
    setError('');
    setDraft('');
    setDraftHits([]);
    setDraftApprovals([]);
    setRunId('');
    setPending(text);
    setQuestion('');
    setTrace([{ type: 'phase', at: new Date().toISOString(), message: '请求已提交' }]);
    setTraceStatus('运行中');
    try {
      const threadId = guest ? undefined : await ensureThread(text, signal);
      if (signal.aborted) return;
      const preapproval = turnSite === replaySite && !previousEvidence && (siteRequest?.preapproval || text.includes('审批前'));
      const context = {
        evidence: preapproval ? undefined : excerpt,
        preapproval: preapproval || undefined,
        incident_id: previousEvidence ? undefined : snapshotId,
        log_selection: !previousEvidence && snapshotId ? siteRequest?.logSelection : undefined,
        mode,
        allow_actions: turnSite !== replaySite && !previousEvidence && !guest && !analyzeOnly,
        history: guest && !preapproval
          ? messages.filter(item => item.meta?.managed_site_id === turnSite).slice(-6)
              .map(item => ({ role: item.role, content: item.content.slice(0, 2400) }))
          : undefined,
      } as const;
      const key = JSON.stringify([threadId, text, turnSite, useSite ? context : null]);
      if (retry.current?.key !== key || retry.current.direct !== model) {
        retry.current = { id: newRequestId(), key, direct: model };
      }
      const turn = retry.current;
      if (useSite) {
        let answer = '';
        let hits: Hit[] | undefined;
        let summary: Partial<AssistantTraceData> = {};
        const turnEvents: AgentEvent[] = [];
        const turnApprovals: ChatApprovalTicket[] = [];
        await streamSiteAssist(
          turnSite,
          text,
          threadId,
          turn.id,
          event => {
            if (isTraceEvent(event)) {
              addTrace(event);
              turnEvents.push(event);
            }
            if (event.type === 'answer_reset') {
              answer = '';
              setDraft('');
            }
            if (event.type === 'done' && event.summary && typeof event.summary === 'object') summary = event.summary;
            if (event.type === 'retrieval') {
              hits = event.hits;
              setDraftHits(hits || []);
            }
            if (event.type === 'approval_ticket' && event.ticket) {
              const ticket = event.ticket;
              if (!turnApprovals.some(item => item.id === ticket.id)) turnApprovals.push(ticket);
              setDraftApprovals(prev => (prev.some(item => item.id === ticket.id) ? prev : [...prev, ticket]));
            }
            if (event.type === 'token') {
              answer += event.text || event.delta || '';
              setDraft(answer);
            }
            if (event.type === 'error') throw new Error(event.message || '站点排查失败');
          },
          signal,
          context,
        );
        if (signal.aborted) return;
        if (threadId && summary.status === 'cancelled') {
          setTraceStatus('已中止');
          retry.current = null;
          return;
        }
        if (threadId) await read(threadId, signal);
        else {
          const meta = { managed_site_id: turnSite };
          const next: ChatMessage[] = [
            ...messages,
            { role: 'user', content: text, meta },
            {
              role: 'assistant',
              content: answer,
              meta: {
                ...meta,
                hits,
                ...(turnEvents.length ? { trace: { ...traceData(turnEvents), ...summary } } : {}),
              },
            },
          ];
          setMessages(next.slice(-24));
          saveVisitorChat(next, turnSite);
        }
        if (turnApprovals.length) window.dispatchEvent(new Event('opspilot:workspace-changed'));
        setTraceStatus(
          summary.status === 'cancelled'
            ? '已中止'
            : summary.status && summary.status !== 'completed'
              ? '未完成'
              : '已完成',
        );
        retry.current = null;
        setAttachment(undefined);
        return;
      }
      if (!threadId) return;
      let failed = false;
      await streamChat(
        threadId,
        text,
        event => {
          if (event.type === 'error') failed = true;
          events(event);
        },
        signal,
        'chat',
        turn.id,
      );
      if (failed) {
        retry.current = null;
        setQuestion(text);
      }
      await read(threadId, signal);
      if (!failed) setTraceStatus('已完成');
      retry.current = null;
    } catch (e) {
      if (signal.aborted) return;
      setTraceStatus('未完成');
      if (guest && !model && e instanceof Error && 'status' in e && e.status === 409) {
        const submitted = retry.current;
        const notice = '原问题已登记，访客回答无法回放。重新提问将使用 1 次平台问答额度。';
        setError(notice);
        modal.confirm({
          title: '是否重新提问？',
          content: notice,
          okText: '重新提问',
          cancelText: '取消',
          onOk: () => {
            if (signal.aborted || retry.current !== submitted) return;
            retry.current = null;
            void send(text, previousEvidence);
          },
        });
      } else {
        setError(guest && e instanceof StreamDisconnected ? '连接已中断，请原样重发以核对提交状态。' : (e as Error).message);
      }
      setQuestion(text);
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        setDraft('');
        setDraftApprovals([]);
        setPending('');
        setRunId('');
      }
    }
  }

  function activeCaseInThread() {
    for (let i = messages.length - 1; i >= 0; i--) {
      const cid = messages[i].meta?.case_id;
      const item = cid ? cases[cid] : undefined;
      if (item && (item.site_id ?? undefined) === selectedSite && !item.archived && item.status !== 'user_resolved') return item;
    }
    return undefined;
  }

  function openDiagnoseModal(caseId?: string, step?: number, prefillText = '') {
    const existing = caseId ? cases[caseId] : activeCaseInThread();
    setTargetCaseId(existing?.id);
    setStepIndex(step);
    setSiteId(existing ? existing.site_id : selectedSite);
    setEvLabel(existing?.plan ? '复测结果' : '日志片段');
    setEvText(prefillText);
    setEvNote('');
    setEvPreview(null);
    setDiagModalOpen(true);
  }

  async function previewRedaction() {
    if (!evText.trim()) return;
    setModalBusy(true);
    try {
      const target = targetCaseId ? cases[targetCaseId] : undefined;
      const res = await post<EvidencePreview>('/api/support/evidence/preview', {
        text: evText,
        label: evLabel,
        kind: target?.plan ? 'check_result' : 'initial',
      });
      setEvText(res.text);
      setEvPreview(res);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setModalBusy(false);
    }
  }

  function attachPreview() {
    if (!evPreview) return;
    setAttachment(evPreview.text.slice(0, 8000));
    if (!question.trim() || question.trim() === evText.trim()) {
      setQuestion(evNote.trim() || '请分析附带的脱敏日志，给出证据和下一步检查。');
    }
    setDiagModalOpen(false);
  }

  async function startDiagnosis(payload: {
    text: string;
    label: string;
    question?: string;
    caseId?: string;
    siteId?: string;
    step?: number;
    clearComposer?: boolean;
  }) {
    const raw = payload.text.trim();
    if (!raw || busy || !!diagCaseId) return;
    demoRequest.current?.abort();
    setModalBusy(true);
    setError('');
    const req = new AbortController();
    controller.current = req;
    const { signal } = req;
    let activeCase = '';
    try {
      const threadId = await ensureThread(payload.question || payload.label || raw.split('\n')[0], signal);
      if (signal.aborted) return;
      const prepared = await api<DiagnoseOut>(`${conversations}/${threadId}/diagnose`, {
        method: 'POST',
        body: JSON.stringify({
          request_id: newRequestId(),
          text: raw.slice(0, 12000),
          label: payload.label.trim() || '日志片段',
          question: payload.question?.trim() || '',
          case_id: payload.caseId || null,
          site_id: payload.siteId || null,
          step_index: payload.step ?? null,
        }),
        signal,
      });
      if (payload.clearComposer) setQuestion('');
      setDiagModalOpen(false);
      setModalBusy(false);
      activeCase = prepared.case.id;
      setDiagCaseId(activeCase);
      setDiagPhase('正在结合证据诊断…');
      setDiagRunId('');
      await read(threadId, signal);
      await streamChat(activeCase, prepared.prompt, diagEvents, signal, prepared.workflow, newRequestId());
      await refreshCase(activeCase, signal);
    } catch (e) {
      if (!signal.aborted) setError((e as Error).message);
    } finally {
      setModalBusy(false);
      if (!signal.aborted) {
        setDiagCaseId('');
        setDiagPhase('');
        setDiagRunId('');
      }
    }
  }

  function choose(threadId?: string) {
    setHistoryOpen(false);
    if (threadId === id && !id) {
      setQuestion('');
      setError('');
      retry.current = null;
    }
    if (!guest && !threadId) {
      setBoundSite(undefined);
      setAnalyzeOnly(false);
      setTelemetry(false);
    }
    open(threadId, true);
  }

  async function openTicketModal() {
    if (!selectedSite || !targetSite || guest || readOnly || analyzeOnly) return;
    demoRequest.current?.abort();
    ticketLoad.current?.abort();
    const req = new AbortController();
    ticketLoad.current = req;
    setTicketAction('restart_container');
    setTicketTarget(undefined);
    setTicketReason('');
    setSiteContainers([]);
    setSiteOnline(true);
    setTicketModalOpen(true);
    setTicketLoading(true);
    try {
      const node = await api<ManagedNode>(`/api/managed/sites/${encodeURIComponent(selectedSite)}/agent`, { signal: req.signal });
      if (req.signal.aborted) return;
      const rows = (node.containers || []).map(item => ({ name: item.name, status: item.status }));
      setSiteOnline(!!node.online);
      setSiteContainers(rows);
      const preferred = rows.find(item => item.status !== 'running') || rows[0];
      if (preferred) setTicketTarget(preferred.name);
    } catch (err) {
      if (req.signal.aborted) return;
      setSiteOnline(false);
      message.error((err as Error).message);
    } finally {
      if (!req.signal.aborted) setTicketLoading(false);
    }
  }

  async function submitManualTicket() {
    if (!selectedSite || ticketBusy || ticketLoading) return;
    const needsTarget = ticketAction === 'restart_container' || ticketAction === 'rollback_container';
    if (needsTarget && !ticketTarget) {
      message.warning('请选择目标容器');
      return;
    }
    setTicketBusy(true);
    const abort = new AbortController();
    controller.current = abort;
    try {
      const actionText = MANAGED_ACTIONS[ticketAction] || ticketAction;
      const threadId = await ensureThread(`受控工单：${actionText}`, abort.signal);
      if (abort.signal.aborted) return;
      const payload = {
        action: ticketAction,
        target: needsTarget ? ticketTarget : null,
        reason: ticketReason.trim(),
        session_id: threadId,
      };
      const key = JSON.stringify([selectedSite, payload]);
      if (ticketRetry.current?.key !== key) ticketRetry.current = { key, id: newRequestId() };
      const ticket = await post<ChatApprovalTicket>(`/api/managed/sites/${encodeURIComponent(selectedSite)}/chat-approval`, {
        ...payload, request_id: ticketRetry.current.id,
      });
      if (abort.signal.aborted) return;
      followLatest.current = true;
      await read(threadId, abort.signal);
      if (abort.signal.aborted) return;
      ticketRetry.current = null;
      setTicketModalOpen(false);
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
      if (ticket.status === 'pending') message.success('已生成审批工单，请核对后点击「批准执行」');
      else message.open(approvalNotice(ticket.status));
    } catch (err) {
      if (!abort.signal.aborted) message.error((err as Error).message);
    } finally {
      setTicketBusy(false);
    }
  }

  function stop() {
    if (runId) void post('/api/agent/runs/' + runId + '/cancel').catch(e => setError(e.message));
    controller.current?.abort();
    setTraceStatus('已中止');
    setBusy(false);
    setPending('');
    setDraft('');
    setDraftApprovals([]);
  }

  const working = busy || !!diagCaseId;
  const pasteLooksLikeLog = !readOnly && !analyzeOnly && !working && looksLikeLog(question);
  const lastAnswer = messages.map(item => item.role).lastIndexOf('assistant');
  const traceCard = trace.length > 0 && (
    <AssistantTrace data={traceData(trace)} busy={busy} status={traceStatus} onStop={stop} />
  );
  const lastIndexByCase = new Map<string, number>();
  messages.forEach((m, idx) => {
    if (m.meta?.case_id) lastIndexByCase.set(m.meta.case_id, idx);
  });

  function switchGuestChat(index?: number) {
    demoRequest.current?.abort();
    const book = readVisitorChat();
    const next = index === undefined ? undefined : book.archive[index];
    const archive = book.archive.filter((_, i) => i !== index);
    if (messages.length) archive.unshift({ messages: messages.slice(-24), siteId: selectedSite });
    saveVisitorChat(next?.messages || [], next?.siteId, archive);
    setMessages(next?.messages || []);
    setBoundSite(next?.siteId);
    setTrace([]);
    setAttachment(undefined);
    setQuestion('');
    setDraft('');
    setError('');
    setHistoryOpen(false);
    retry.current = null;
  }

  function newConversation() {
    demoRequest.current?.abort();
    if (guest) switchGuestChat();
    setAttachment(undefined);
    retry.current = null;
    choose();
  }

  const newChatButton = (
    <Button size="small" icon={<PlusOutlined aria-hidden="true" />} onClick={newConversation} disabled={working}>
      新对话
    </Button>
  );

  const list = (
    <>
      <div className="chat-sidebar-head">
        <strong>对话历史</strong>
        {newChatButton}
      </div>
      <div className="chat-thread-list">
        {guest && (
          <>
            <small className="chat-thread-hint">当前标签页保留最近 8 段历史对话，退出访客后清除。</small>
            {messages.length > 0 && (
              <button type="button" className="chat-thread-item is-selected" onClick={() => setHistoryOpen(false)}>
                当前 · {messages.find(m => m.role === 'user')?.content.slice(0, 42)}
              </button>
            )}
            {historyOpen &&
              readVisitorChat().archive.map((chat, i) => (
                <button
                  key={i}
                  type="button"
                  className="chat-thread-item"
                  disabled={working}
                  onClick={() => switchGuestChat(i)}
                >
                  {chat.messages.find(m => m.role === 'user')?.content.slice(0, 42) || '访客对话'}
                </button>
              ))}
          </>
        )}
        {guest && threads.some(t => t.read_only) && (
          <>
            <small className="chat-thread-hint">站点案例 · 示例记录</small>
            {threads
              .filter(t => t.read_only)
              .map(t => (
                <Link className="chat-thread-item" to={'/demo/cases/' + t.id} key={t.id} onClick={() => setHistoryOpen(false)}>
                  {t.title}
                </Link>
              ))}
          </>
        )}
        {!guest && (
          <Input.Search
            size="small"
            aria-label="搜索对话历史"
            placeholder="搜索对话、站点或告警"
            value={historyQuery}
            onChange={e => setHistoryQuery(e.target.value)}
          />
        )}
        {!guest && !history.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无对话" />}
        {history.map(thread => (
          <div className="chat-thread-row" key={thread.id}>
            <button
              type="button"
              className={`chat-thread-item${id === thread.id ? ' is-selected' : ''}`}
              disabled={working}
              onClick={() => choose(thread.id)}
            >
              <span className="chat-thread-title">{thread.title}</span>
              {thread.site_name && (
                <small className="chat-thread-meta">
                  {[thread.site_name, thread.incident_name, thread.incident_status && managedStateLabel(thread.incident_status)]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              )}
            </button>
            <ConversationMenu
              title={thread.title}
              path={conversations + '/' + thread.id}
              disabled={working}
              renamed={name =>
                setThreads(previous => previous.map(item => (item.id === thread.id ? { ...item, title: name } : item)))
              }
              deleted={() => {
                setThreads(previous => previous.filter(item => item.id !== thread.id));
                if (id === thread.id) choose();
              }}
            />
          </div>
        ))}
      </div>
    </>
  );

  function renderTurn(
    role: string,
    content: string,
    key: string | number,
    at?: string,
    hits?: Hit[],
    approvals?: ChatApprovalTicket[],
  ) {
    if (role === 'user') {
      return (
        <article className="chat-turn is-user" key={key}>
          <div className="chat-user-bubble">
            {at && <time className="chat-turn-time">{formatTime(at)}</time>}
            <div className="chat-user-text">{content}</div>
          </div>
        </article>
      );
    }
    return (
      <article className="chat-turn is-assistant" key={key}>
        <div className="chat-assistant-mark" aria-hidden="true">
          <BrandMark size={20} />
        </div>
        <div className="chat-assistant-doc">
          {at && <time className="chat-turn-time">{formatTime(at)}</time>}
          <div className="chat-assistant-body">
            <AssistantMarkdown content={content} hits={hits} onSource={onSource} />
          </div>
          {!!hits?.length && (
            <details className="chat-refs" aria-label="参考片段">
              <summary>参考资料（{hits.length} 条）</summary>
              <ul className="diag-footnote-list">
                {hits.map(hit => (
                  <li key={hit.chunk_id}>
                    <button type="button" className="diag-footnote-btn" onClick={() => onSource(hit)}>
                      <span className="mono">[{hit.citation_id}]</span>
                      <span className="diag-footnote-title">
                        {hit.doc_title}
                        {hit.page_start ? ` · 第 ${hit.page_start} 页` : ''}
                      </span>
                      <span className="diag-footnote-meta">{hit.text.slice(0, 72)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {!!approvals?.length && (
            <div className="chat-approval-stack">
              {approvals.map(ticket => (
                <ChatApprovalCard key={ticket.id} initial={ticket} readOnly={guest || readOnly || analyzeOnly} />
              ))}
            </div>
          )}
        </div>
      </article>
    );
  }

  async function openCompositeDemo(preset: CompositeDemoPreset) {
    demoRequest.current?.abort();
    const req = new AbortController();
    demoRequest.current = req;
    let reply = preset.reply;
    const hit = reply.meta?.hits?.[0];
    if (hit?.doc_id) {
      try {
        const full = await api<Hit>(`/api/support/library/${encodeURIComponent(hit.doc_id)}`, { signal: req.signal });
        reply = {
          ...reply,
          meta: {
            ...reply.meta,
            hits: [{ ...hit, parent_text: full.parent_text || full.text, source: full.source || hit.source }],
          },
        };
      } catch {
        /* 保留内置摘要作为离线回退 */
      }
    }
    if (req.signal.aborted) return;
    const demoTurns: ChatMessage[] = [{ role: 'user', content: preset.question }, reply];
    setMessages(demoTurns);
    setTrace([]);
    setError('');
    if (guest) saveVisitorChat(demoTurns, selectedSite);
  }

  const modalCase = targetCaseId ? cases[targetCaseId] : undefined;

  return (
    <div className={`chat-shell${compact || guest ? ' is-compact' : ''}${fullScreen ? ' is-fullscreen' : ''}`}>
      {!guest && !fullScreen && <aside className="chat-sidebar">{list}</aside>}
      <Drawer
        className="chat-history-drawer"
        placement="left"
        title="对话历史"
        size={300}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
      >
        {list}
      </Drawer>

      <div className="chat-main">
        <div className="chat-topbar support-chat-top">
          <div className="chat-topbar-left">
            <Button
              className="chat-mobile-history assistant-mobile-history"
              type="text"
              size="small"
              icon={<HistoryOutlined />}
              aria-label="对话历史"
              title="对话历史"
              onClick={() => setHistoryOpen(true)}
            >
              历史
            </Button>
            <h3 className="chat-topbar-title" title={title}>
              {title || '新对话'}
            </h3>
            {readOnly && <StatusTag status="info" label="只读对话" />}
          </div>
          <Space size={6}>
            {readOnly && (
              <Button size="small" onClick={() => choose()}>
                返回对话
              </Button>
            )}
            {(guest || fullScreen || compact) && newChatButton}
            <Button size="small" type="text" onClick={configure}>
              {model ? '自带模型' : '模型设置'}
            </Button>
          </Space>
        </div>

        <div
          className="chat-scroll support-chat-scroll"
          ref={timeline}
          role="log"
          aria-label="聊天记录"
          aria-live="polite"
          onScroll={event => {
            const node = event.currentTarget;
            followLatest.current = node.scrollHeight - node.clientHeight - node.scrollTop < 80;
          }}
        >
          <div className="chat-stream">
            {!readOnly && active && selectedSite && siteRequest?.incidentId && (
              <AssistantIncident key={siteRequest.incidentId} id={siteRequest.incidentId} siteId={selectedSite} readOnly={guest || analyzeOnly} />
            )}

            {!readOnly && !messages.length && !pending && !working && !siteRequest?.incidentId && (
              <section className="chat-empty">
                <h2 className="chat-empty-title">
                  {guest ? '站点排查回放' : '从一条告警或一段日志开始'}
                </h2>
                <p className="chat-empty-desc">
                  {guest
                    ? '选择实测回放可核对历史样本、审批和复测。点「历史」可回到本标签页之前的对话。'
                    : '绑定站点后可以直接拉取指标和日志；也可以把报错日志粘贴进来。'}
                </p>

                <div className="chat-empty-group">
                  <div className="chat-empty-label">试试这样问：</div>
                  <div className="chat-empty-list">
                    {QUICK_PROMPTS.map(item => (
                      <button
                        key={item.label}
                        type="button"
                        className="chat-prompt-row"
                        onClick={() => void send(item.prompt)}
                      >
                        <span>{item.label}</span>
                        <span className="chat-row-arrow" aria-hidden="true">
                          →
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="chat-empty-group" aria-label="示例排查记录">
                  <div className="chat-empty-label">示例排查记录（无需模型额度）：</div>
                  <div className="chat-empty-list">
                    {COMPOSITE_DEMO_PRESETS.map(preset => (
                      <button
                        key={preset.id}
                        type="button"
                        className="chat-demo-row"
                        onClick={() => void openCompositeDemo(preset)}
                      >
                        <StatusTag status={preset.status} label={preset.statusLabel} />
                        <span className="chat-demo-text">
                          <span className="chat-demo-title">{preset.title}</span>
                          <span className="chat-demo-sub">{preset.subtitle}</span>
                        </span>
                        <span className="chat-row-arrow" aria-hidden="true">
                          →
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </section>
            )}

            {messages.map((item, i) => {
              const cid = item.meta?.case_id;
              if (cid) {
                if (lastIndexByCase.get(cid) !== i) return null;
                const record = cases[cid];
                if (!record) return renderTurn('assistant', '诊断记录加载中…', i);
                const isRunning = diagCaseId === cid;
                return (
                  <div className="support-report-flow" key={i}>
                    <ChatDiagnosisCard
                      record={record}
                      redaction={item.meta?.redaction}
                      running={isRunning}
                      phase={isRunning ? diagPhase : undefined}
                      disabled={guest || working}
                      onStop={
                        isRunning && diagRunId
                          ? () => void post('/api/agent/runs/' + diagRunId + '/cancel').catch(e => setError(e.message))
                          : undefined
                      }
                      onAddEvidence={step => openDiagnoseModal(cid, step)}
                      onChanged={next => {
                        if (next) setCases(prev => ({ ...prev, [cid]: next }));
                        else void refreshCase(cid);
                      }}
                      onSource={onSource}
                      onDetail={onIssues}
                    />
                  </div>
                );
              }
              const observed = item.meta?.observations;
              const savedTrace = item.meta?.trace;
              const showCurrent = !savedTrace && !busy && traceStatus === '已完成' && i === lastAnswer && traceCard;
              const trend = (savedTrace?.tools || (i === lastAnswer ? trace : [])).find(event => event.trend)?.trend;
              const linkedIncident = item.meta?.incident_id || item.meta?.approval_tickets?.[0]?.incident_id;
              const retryRead =
                !working && savedTrace?.retry_evidence
                  ? () =>
                      void send('请只根据已有采样和证据重新解读，指出仍需核对之处。', {
                        evidence: savedTrace.retry_evidence!,
                        site: item.meta?.managed_site_id,
                      })
                  : undefined;

              return (
                <div className="chat-turn-group" key={i}>
                  {item.role === 'assistant' && trend && <TrendEvidenceCard record={trend} retry={retryRead} />}
                  {!trend && retryRead && (
                    <Button size="small" onClick={retryRead}>
                      仅重新解读已采集证据
                    </Button>
                  )}
                  {linkedIncident && (
                    <Space wrap className="chat-linked-incident">
                      <Link to={'/managed?incident=' + linkedIncident}>查看关联告警、审批与复测</Link>
                      {!!item.meta?.incident_snapshot && (
                        <Link to={'/observability/logs?incident=' + linkedIncident}>打开原始日志快照</Link>
                      )}
                    </Space>
                  )}
                  {savedTrace ? (
                    <AssistantTrace data={savedTrace} />
                  ) : (
                    showCurrent ||
                    (!!observed?.length && (
                      <details className="chat-trace-legacy">
                        <summary>查看排查过程（{observed.length} 步）</summary>
                        <ol>
                          {observed.map((step, index) => (
                            <li key={index}>{step}</li>
                          ))}
                        </ol>
                      </details>
                    ))
                  )}
                  {renderTurn(
                    item.role,
                    item.content,
                    i,
                    readOnly ? item.created_at : undefined,
                    item.meta?.hits,
                    item.meta?.approval_tickets,
                  )}
                </div>
              );
            })}

            {pending && renderTurn('user', pending, 'pending')}
            {busy && traceCard}
            {busy && renderTurn('assistant', draft || '正在整理回复…', 'reply', undefined, draftHits, draftApprovals)}
            {!busy && (traceStatus === '已中止' || (traceStatus === '未完成' && lastAnswer < 0)) && traceCard}
          </div>
        </div>

        <div className="chat-composer-wrap">
          <div className="chat-composer-inner">
            {!readOnly && (attachment || snapshotId || guest) && (
              <div className="chat-composer-meta">
                {guest && (
                  <Link className="chat-guest-link" to="/demo/replay">
                    实测数据与审批回放
                  </Link>
                )}
                {snapshotId && <StatusTag status="info" label="使用故障证据快照" />}
                {attachment && (
                  <Tag closable={!working} onClose={() => setAttachment(undefined)}>
                    已附加现场证据 · {attachment.split('\n').length} 行
                  </Tag>
                )}
              </div>
            )}

            {error && (
              <div className="chat-inline-error" role="alert">
                <span>{error}</span>
                <Button type="text" size="small" onClick={() => setError('')}>
                  关闭
                </Button>
              </div>
            )}

            {pasteLooksLikeLog && (
              <div className="chat-log-hint" role="region" aria-label="日志诊断提示">
                <span>检测到日志或报错片段，可直接脱敏并按案卷格式诊断</span>
                <Button
                  size="small"
                  type="primary"
                  onClick={() =>
                    void startDiagnosis({
                      text: question,
                      label: activeCaseInThread()?.plan ? '复测结果' : '粘贴的日志片段',
                      caseId: activeCaseInThread()?.id,
                      siteId: selectedSite,
                      clearComposer: true,
                    })
                  }
                >
                  作为证据诊断
                </Button>
              </div>
            )}

            {!readOnly && (
              <div className="chat-composer-box">
                <textarea
                  aria-label="给维护助手发消息"
                  placeholder="发消息提问，或直接粘贴报错日志触发诊断"
                  value={question}
                  rows={fullScreen ? 1 : 2}
                  maxLength={usesAssist ? 2000 : 8000}
                  disabled={working}
                  onChange={e => setQuestion(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                />
                <div className="chat-composer-bar">
                  <div className="chat-composer-tools">
                    <div className="chat-composer-primary">
                      <Button
                        size="small"
                        type="text"
                        icon={<ToolOutlined aria-hidden="true" />}
                        onClick={() => openDiagnoseModal(undefined, undefined, looksLikeLog(question) ? question : '')}
                        disabled={(!guest && analyzeOnly) || working}
                      >
                        {guest ? '日志预览' : '诊断'}
                      </Button>
                      <Select
                        size="small"
                        className="chat-site-select"
                        aria-label="助手绑定站点"
                        placeholder={loadingSites ? '加载站点…' : '绑定站点'}
                        loading={loadingSites}
                        value={selectedSite}
                        allowClear={!guest}
                        options={[
                          ...sites.map(site => ({ value: site.id, label: site.name })),
                          ...(selectedSite && !targetSite ? [{ value: selectedSite, disabled: true,
                            label: selectedSite === replaySite ? 'Docker 实测回放' : loadingSites ? '加载站点…' : '站点不可用' }] : []),
                        ]}
                        disabled={working}
                        onChange={site => {
                          setBoundSite(site);
                          setAttachment(undefined);
                          if (guest) saveVisitorChat(messages, site);
                        }}
                      />
                      {!guest && !analyzeOnly && !!targetSite && (
                        <Button
                          size="small"
                          type="text"
                          icon={<SafetyCertificateOutlined aria-hidden="true" />}
                          onClick={() => void openTicketModal()}
                          disabled={working}
                        >
                          提工单
                        </Button>
                      )}
                    </div>
                    <div className="chat-composer-switches">
                      {!guest && (
                        <label className="chat-switch-item">
                          <Switch
                            size="small"
                            aria-label="站点实时排查"
                            checked={telemetry}
                            disabled={working}
                            onChange={checked => {
                              setTelemetry(checked);
                              if (checked) setAnalyzeOnly(false);
                            }}
                          />
                          <span>实时排查</span>
                        </label>
                      )}
                      <label className="chat-switch-item">
                        <Switch
                          size="small"
                          aria-label="只分析"
                          checked={analyzeOnly}
                          disabled={guest || working}
                          onChange={checked => {
                            setAnalyzeOnly(checked);
                            if (checked) setTelemetry(false);
                          }}
                        />
                        <span>只分析</span>
                      </label>
                    </div>
                  </div>
                  {!busy && (
                    <Button
                      className="chat-send-btn"
                      aria-label="发送"
                      title="发送"
                      type="primary"
                      size="small"
                      icon={<ArrowUpOutlined />}
                      disabled={working || !question.trim() || (guest && loadingSites)}
                      onClick={() => void send()}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <Modal
        open={diagModalOpen}
        title={guest ? '日志脱敏预览' : modalCase?.plan ? '补充复测结果' : '提交日志或证据开始诊断'}
        onCancel={() => setDiagModalOpen(false)}
        footer={
          <Space>
            <Button onClick={() => setDiagModalOpen(false)}>取消</Button>
            <Button loading={modalBusy} disabled={!evText.trim()} onClick={previewRedaction}>
              脱敏预览
            </Button>
            {guest ? (
              <Button type="primary" disabled={!evPreview || modalBusy} onClick={attachPreview}>
                附加到提问
              </Button>
            ) : (
              <Button
                type="primary"
                loading={modalBusy}
                disabled={!evText.trim() || !evLabel.trim()}
                onClick={() =>
                  void startDiagnosis({
                    text: evText,
                    label: evLabel,
                    question: evNote,
                    caseId: targetCaseId,
                    siteId,
                    step: stepIndex,
                    clearComposer: evText.trim() === question.trim(),
                  })
                }
              >
                提交并诊断
              </Button>
            )}
          </Space>
        }
      >
        <Alert type="info" title="提交时自动遮蔽常见密码、令牌和邮箱；请留意日志中的公网 IP 等信息。" />
        {!guest && !targetCaseId && !!sites.length && (
          <div className="form-field section-gap">
            <label>关联网站（选填）</label>
            <Select
              aria-label="诊断关联网站"
              allowClear
              className="chat-full-select"
              placeholder="选择网站以结合技术背景与私人手册"
              value={siteId}
              onChange={setSiteId}
              options={sites.map(s => ({ value: s.id, label: s.name }))}
            />
          </div>
        )}
        {stepIndex !== undefined && <Tag className="section-gap">关联已确认方案的检查 {stepIndex + 1}</Tag>}
        <label className="form-field section-gap">
          上传日志文件（TXT / LOG / JSON，最多 64KB）
          <input
            aria-label="上传日志片段"
            type="file"
            accept=".txt,.log,.json"
            onChange={async e => {
              const f = e.target.files?.[0];
              if (!f) return;
              setModalBusy(true);
              try {
                const body = new FormData();
                body.append('file', f);
                const r = await api<EvidencePreview>('/api/maintenance/evidence/file-preview', { method: 'POST', body });
                setEvText(r.text);
                setEvLabel((r.filename || f.name).slice(0, 100));
                setEvPreview(r);
              } catch (err) {
                message.error((err as Error).message);
              } finally {
                setModalBusy(false);
              }
            }}
          />
        </label>
        <div className="form-field">
          <label htmlFor="chat-evidence-label">证据名称</label>
          <Input id="chat-evidence-label" value={evLabel} maxLength={100} onChange={e => setEvLabel(e.target.value)} />
        </div>
        <Input.TextArea
          className="section-gap"
          aria-label="证据文本"
          value={evText}
          maxLength={12000}
          rows={8}
          onChange={e => {
            setEvText(e.target.value);
            setEvPreview(null);
          }}
          placeholder="粘贴报错堆栈、访问日志，或操作后的检查输出…"
        />
        <Input
          className="section-gap"
          aria-label="补充说明"
          value={evNote}
          maxLength={500}
          onChange={e => setEvNote(e.target.value)}
          placeholder="补充说明（选填，例如发生时间或刚做过的操作）"
        />
        {evPreview && (
          <div className="section-gap">
            <RedactionNotice value={evPreview} />
            {evPreview.summary && <EvidenceSummary value={evPreview.summary} />}
          </div>
        )}
      </Modal>

      <Modal
        open={ticketModalOpen}
        title="提交受控运维审批工单"
        onCancel={() => !ticketBusy && setTicketModalOpen(false)}
        footer={
          <Space>
            <Button disabled={ticketBusy} onClick={() => setTicketModalOpen(false)}>
              取消
            </Button>
            <Button
              type="primary"
              loading={ticketBusy}
              disabled={
                ticketLoading || !targetSite || !siteOnline ||
                ((ticketAction === 'restart_container' || ticketAction === 'rollback_container') && !ticketTarget)
              }
              onClick={() => void submitManualTicket()}
            >
              生成审批工单
            </Button>
          </Space>
        }
      >
        <Alert
          type="info"
          title={`目标站点 · ${targetSite?.name || '不可用'}`}
          description="仅限白名单操作。提交后将记录当前现场指纹并在对话中生成审批卡片，由你确认并点击「批准执行」后下发执行并复测。"
        />
        {!siteOnline && (
          <Alert
            className="section-gap"
            type="warning"
            title="当前站点的 Agent 离线，暂无法采集现场状态指纹与下发指令。"
          />
        )}
        <div className="form-field section-gap">
          <label>白名单操作动作</label>
          <Select
            aria-label="白名单操作动作"
            className="chat-full-select"
            value={ticketAction}
            onChange={val => {
              setTicketAction(val);
              if (val !== 'restart_container' && val !== 'rollback_container') setTicketTarget(undefined);
              else if (!ticketTarget && siteContainers[0]) setTicketTarget(siteContainers[0].name);
            }}
            options={Object.entries(MANAGED_ACTIONS).map(([value, label]) => ({
              value,
              label: `${label} (${value})`,
            }))}
          />
        </div>
        {(ticketAction === 'restart_container' || ticketAction === 'rollback_container') && (
          <div className="form-field section-gap">
            <label>目标容器</label>
            <Select
              aria-label="目标容器"
              className="chat-full-select"
              loading={ticketLoading}
              placeholder={siteContainers.length ? '选择目标容器' : '未发现可操作容器'}
              value={ticketTarget}
              onChange={setTicketTarget}
              options={siteContainers.map(c => ({
                value: c.name,
                label: `${c.name} (${c.status})`,
              }))}
            />
          </div>
        )}
        <div className="form-field section-gap">
          <label htmlFor="chat-ticket-reason">操作原因（选填）</label>
          <Input
            id="chat-ticket-reason"
            maxLength={240}
            value={ticketReason}
            onChange={e => setTicketReason(e.target.value)}
            placeholder="例如：重启异常容器恢复服务 / 安全重载 Nginx 配置"
          />
        </div>
      </Modal>
    </div>
  );
}
