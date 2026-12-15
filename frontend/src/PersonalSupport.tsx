import { Link } from 'react-router-dom';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Checkbox,
  Collapse,
  Drawer,
  Empty,
  Input,
  Modal,
  Pagination,
  Select,
  Skeleton,
  Space,
  Tag,
} from 'antd';
import { ArrowLeftOutlined, HistoryOutlined } from '@ant-design/icons';
import { savedAuth, api, formatTime, followChat, newRequestId, post, streamChat } from './api';
import type {
  AgentEvent,
  ChatMessage,
  EvidencePreview,
  Hit,
  PageData,
  PersonalCase,
  SessionHistory,
  Site,
  SupportEntry,
  Workflow,
} from './types';
import { caseStates as states, verdictLabels as verdicts, workflowNames } from './supportTypes';
import NoticeBanner from './NoticeBanner';
import StatusTag, { SeverityTag } from './StatusTag';
import { BrandMark } from './themeMode';
import CaseThread, { type CaseHypothesis, type CaseThreadItem } from './ui/CaseThread';
import MarginNotes, { type MarginNoteItem } from './ui/MarginNotes';
import SiteEditor from './SiteEditor';
import CollectionGuide from './CollectionGuide';
import MaintenanceTimeline from './MaintenanceTimeline';
import SampleResults from './SampleResults';
import PlanChecklist from './PlanChecklist';
import ConversationList from './ConversationList';
import ResultCard from './ResultCard';
import ProcessFold from './ProcessFold';
import EvidenceSummary, { RedactionNotice } from './EvidenceSummary';
import { HandoffEditor } from './CaseHandoff';

function parseStringHypothesis(raw: string): { text: string; status: 'confirmed' | 'ruled_out' | 'pending'; note?: string } {
  const excludedMatch = raw.match(/^(.*?)[（(]\s*(?:已排除|排除)(?:[：:]\s*([^）)]*))?[）)]\s*$/);
  if (excludedMatch) {
    return {
      text: excludedMatch[1].trim() || raw,
      status: 'ruled_out',
      note: excludedMatch[2]?.trim() || undefined,
    };
  }
  const confirmedMatch = raw.match(/^(.*?)[（(]\s*(?:已证实|证实|成立|确认|高可能)(?:[：:]\s*([^）)]*))?[）)]\s*$/);
  if (confirmedMatch) {
    return {
      text: confirmedMatch[1].trim() || raw,
      status: 'confirmed',
      note: confirmedMatch[2]?.trim() || undefined,
    };
  }
  if (/已排除|排除[：:]/.test(raw)) {
    return { text: raw, status: 'ruled_out' };
  }
  return { text: raw, status: 'pending' };
}

function buildIssueThread(record: PersonalCase): CaseThreadItem[] {
  const report = record.report;
  const verification = record.sample_checks?.verification || report?.verification;
  const items: CaseThreadItem[] = [];

  items.push({
    key: 'symptom',
    label: '问题',
    status: 'done',
    time: record.created_at ? formatTime(record.created_at) : undefined,
    summary: record.problem?.symptom || record.title || '已登记线上异常',
  });

  const evCount = record.evidence?.length || 0;
  items.push({
    key: 'evidence',
    label: '取证',
    status: evCount > 0 ? 'done' : 'pending',
    summary:
      evCount > 0
        ? `已采集 ${evCount} 份现场证据（${record.evidence!.map(e => e.label).slice(0, 2).join('、')}${evCount > 2 ? ' 等' : ''}）`
        : '等待补充日志或巡检样本',
  });

  if (report?.hypotheses?.length) {
    const hypotheses: CaseHypothesis[] = report.hypotheses.map(h => {
      if (typeof h === 'string') return parseStringHypothesis(h);
      const st =
        h.contradicting.length > 0 && h.supporting.length === 0
          ? 'ruled_out'
          : h.supporting.length > 0 && h.contradicting.length === 0 && h.missing.length === 0
            ? 'confirmed'
            : 'pending';
      return {
        text: h.cause,
        status: st,
        note: h.missing.length ? `待补充：${h.missing[0]}` : undefined,
      };
    });
    items.push({
      key: 'hypotheses',
      label: '假设',
      status: hypotheses.some(h => h.status === 'confirmed') ? 'done' : 'active',
      summary: `已整理 ${hypotheses.length} 项候选原因`,
      hypotheses,
    });
  }

  if (report?.summary) {
    // 脉络中的结论只保留首句简明定位，避免与下方详细诊断报告产生整段语义重叠
    const firstSentence = report.summary.split(/[。！？]/)[0]?.trim();
    const concise =
      firstSentence && firstSentence.length < report.summary.length
        ? `${firstSentence}。`
        : report.summary;
    items.push({
      key: 'conclusion',
      label: '结论',
      status: 'done',
      summary: concise,
    });
  }

  const verified = record.recovery?.verified || verification?.verdict === 'sample_recovered' || record.status === 'user_resolved';
  items.push({
    key: 'verify',
    label: '复测',
    status: verified ? 'done' : record.plan ? 'active' : 'pending',
    summary: record.recovery
      ? record.recovery.verified
        ? '处置复测通过，服务已恢复'
        : '监控已恢复'
      : verification
        ? `${verdicts[verification.verdict] || verification.verdict}${verification.reason ? ` · ${verification.reason}` : ''}`
        : record.plan
          ? '检查方案已确认，等待提交复测结果'
          : '待确认检查步骤并复测',
  });

  return items;
}

export default function PersonalSupport({
  entry,
  onSource,
  onKnowledge,
  onIssues,
  onChat,
  opened,
  issueDetail = false,
}: {
  issueDetail?: boolean;
  opened?: (id: string) => void;
  entry?: SupportEntry;
  onSource: (hit: Hit) => void;
  onKnowledge: () => void;
  onIssues: (id?: string) => void;
  onChat?: () => void;
}) {
  const { message } = App.useApp();
  const [cases, setCases] = useState<PersonalCase[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [current, setCurrent] = useState<PersonalCase | null>(null);
  const [siteId, setSiteId] = useState<string | undefined>();
  const [caseTitle, setCaseTitle] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [hits, setHits] = useState<Hit[]>([]);
  const [siteOpen, setSiteOpen] = useState(false);
  const [editingSite, setEditingSite] = useState<string | undefined>();
  const [workflow, setWorkflow] = useState<Workflow>('auto');
  const [evidenceEndpoint, setEvidenceEndpoint] = useState('');
  const [evidenceStep, setEvidenceStep] = useState<number | undefined>();
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [evidencePanelOpen, setEvidencePanelOpen] = useState(false);
  const [evidenceText, setEvidenceText] = useState('');
  const [evidenceLabel, setEvidenceLabel] = useState('应用错误日志');
  const [evidenceFocus, setEvidenceFocus] = useState<{
    id: string;
    start: number;
    end: number;
    lines?: number[];
  } | null>(null);
  const [evidenceKeys, setEvidenceKeys] = useState<string[]>([]);
  const [evidencePreview, setEvidencePreview] = useState<EvidencePreview | null>(null);
  const evidenceLine = useRef<HTMLSpanElement | null>(null);
  const [evidenceKind, setEvidenceKind] = useState<'initial' | 'check_result'>('initial');
  const [collectedAt, setCollectedAt] = useState('');
  const [previewed, setPreviewed] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [recordAction, setRecordAction] = useState<'archive' | 'resolve' | null>(null);
  const [solution, setSolution] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const request = useRef({ id: '', signature: '' });
  const [waitingRun, setWaitingRun] = useState(false);
  const [casePage, setCasePage] = useState(1);
  const [caseTotal, setCaseTotal] = useState(0);
  const run = useRef('');
  const liveWorkflow = useRef('auto');
  const rawDraft = useRef('');
  const [phase, setPhase] = useState('');
  const [draft, setDraft] = useState('');
  const [updated, setUpdated] = useState<number | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [loadError, setLoadError] = useState('');
  const [loadingCase, setLoadingCase] = useState(false);
  const [lastQuestion, setLastQuestion] = useState('');
  const [failed, setFailed] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  const guest = !!savedAuth()?.is_guest;

  const refresh = useCallback(async () => {
    const [records, profiles] = await Promise.all([
      api<PageData<PersonalCase>>(`/api/workspace/cases?page=${casePage}&page_size=10`),
      api<Site[]>('/api/support/sites'),
    ]);
    setCases(records.items);
    setCaseTotal(records.total);
    setSites(profiles);
  }, [casePage]);

  useEffect(() => {
    refresh().catch(e => message.error(e.message));
  }, [refresh, message]);

  useEffect(() => () => controller.current?.abort(), []);

  useEffect(() => {
    if (entry?.question) request.current = { id: '', signature: '' };
    if (entry?.caseId) {
      if (entry.caseId !== current?.id) void load(entry.caseId);
      else if (entry.question) {
        setQuestion(entry.question);
        setWorkflow(entry.workflow || 'auto');
      }
    } else {
      fresh();
      setSiteId(entry?.siteId);
      setWorkflow(entry?.workflow || 'auto');
      setQuestion(entry?.question || '');
      if (entry?.pasteLogs && !guest) openEvidence('initial');
    }
  }, [entry]);

  useEffect(() => {
    const line = evidenceLine.current;
    const pre = line?.parentElement;
    if (evidencePanelOpen && line && pre) {
      pre.scrollTop = line.offsetTop - 24;
      line.focus({ preventScroll: true });
    }
  }, [evidenceFocus, evidencePanelOpen]);

  useEffect(() => {
    if (!cancelling && !waitingRun) return;
    const timer = setInterval(() => {
      const runId = run.current;
      if (!runId) return;
      void api<{ status: string }>(`/api/agent/runs/${runId}`)
        .then(({ status }) => {
          if (run.current !== runId || ['running', 'cancel_requested'].includes(status)) return;
          setCancelling(false);
          setWaitingRun(false);
          setPhase(['completed', 'answered'].includes(status) ? '分析已完成' : '运行已结束，已有证据保留');
          if (current) void load(current.id);
        })
        .catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [cancelling, waitingRun, current?.id]);

  async function stop() {
    const runId = run.current;
    const subscription = controller.current;
    if (!runId) return;
    setCancelling(true);
    setPhase('正在停止，请等待当前请求收尾');
    try {
      await post(`/api/agent/runs/${runId}/cancel`);
      if (controller.current !== subscription) return;
      subscription?.abort();
      setDraft('');
    } catch (error) {
      if (controller.current !== subscription) return;
      setCancelling(false);
      message.error((error as Error).message);
    }
  }

  async function load(id: string) {
    controller.current?.abort();
    const subscription = new AbortController();
    controller.current = subscription;
    setEvidencePanelOpen(false);
    setEvidenceFocus(null);
    setEvidenceKeys([]);
    setLoadingCase(true);
    setBusy(true);
    setCurrent(null);
    setCaseTitle('');
    setMessages([]);
    setHits([]);
    setLoadError('');
    setEvents([]);
    setWorkflow('auto');
    setQuestion('');
    setDraft('');
    setPhase('');
    setFailed(false);
    run.current = '';
    rawDraft.current = '';
    liveWorkflow.current = 'auto';
    let loaded = false;
    try {
      const [record, history] = await readCase(id, subscription.signal);
      if (subscription.signal.aborted) return;
      setCurrent(record);
      setCaseTitle(history.title);
      opened?.(record.id);
      setSiteId(record.site_id);
      setMessages(history.messages);
      setHits(record.report_hits || []);
      loaded = true;
      setLoadingCase(false);
      if (entry?.caseId === id && entry.question) {
        setQuestion(entry.question);
        setWorkflow(entry.workflow || 'auto');
      }
      if (history.active_run_id) {
        run.current = history.active_run_id;
        setPhase('已连接到后台分析');
        await followChat(history.active_run_id, event => receiveRunEvent(event, 'auto'), subscription.signal);
        await refreshResult(id, subscription.signal);
      }
    } catch (error) {
      if (subscription.signal.aborted) return;
      if (loaded) setPhase('连接中断，重新打开问题可查看后台状态');
      else setLoadError((error as Error).message);
      message.error((error as Error).message);
    } finally {
      if (controller.current === subscription) {
        setLoadingCase(false);
        setBusy(false);
      }
    }
  }

  function readCase(id: string, signal: AbortSignal) {
    return Promise.all([
      api<PersonalCase>('/api/support/cases/' + id, { signal }),
      api<SessionHistory>('/api/sessions/' + id, { signal }),
    ]);
  }

  async function refreshResult(id: string, signal: AbortSignal) {
    const [saved, history] = await readCase(id, signal);
    if (signal.aborted) return;
    setCurrent(saved);
    setHits(saved.report_hits || []);
    setMessages(history.messages);
    window.dispatchEvent(new Event('opspilot:workspace-changed'));
    await refresh();
  }

  function fresh() {
    setLoadError('');
    setCurrent(null);
    setCaseTitle('');
    setMessages([]);
    setHits([]);
    setEvents([]);
    setQuestion('');
    setWorkflow('auto');
    setDraft('');
    setPhase('');
    setEvidencePanelOpen(false);
    setEvidenceFocus(null);
    setEvidenceKeys([]);
    liveWorkflow.current = 'auto';
  }

  async function ensureCase() {
    if (current) return current;
    const kind =
      workflow === 'history'
        ? 'history'
        : workflow === 'diagnose' || workflow === 'review' || /报错|异常|错误|超时|502|504|反复退出/.test(question)
          ? 'problem'
          : 'consult';
    const title = question.trim().slice(0, 70) || '网站维护';
    const created = await post<PersonalCase>('/api/support/cases', {
      title,
      site_id: siteId || null,
      kind,
      draft: !!onChat,
      symptom: kind === 'problem' ? question.trim().slice(0, 2000) : '',
    });
    setCurrent(created);
    setCaseTitle(title);
    opened?.(created.id);
    await refresh();
    return created;
  }

  function receiveRunEvent(event: AgentEvent, chosenWorkflow: Workflow) {
    if (event.run_id) run.current = event.run_id;
    setUpdated(Date.now());
    if (event.type === 'existing_run' && ['running', 'cancel_requested'].includes(event.status || '')) {
      setWaitingRun(true);
      setPhase('已连接到相同请求，正在等待结果');
    }
    if (event.type === 'connected') setPhase('后台分析已连接');
    if (event.type === 'reconnecting') setPhase('后台仍在分析，正在恢复连接');
    if (event.type === 'resumed') setPhase(event.message || '已从保存的检查点继续');
    if (event.type === 'phase') {
      liveWorkflow.current = String(event.workflow || chosenWorkflow);
      setPhase(event.message || '正在分析');
    }
    if (event.type === 'tool_start') setPhase('正在检索相关资料');
    if (event.type === 'tool') setPhase('已取得资料，正在组织回答');
    if (event.type === 'answer_reset') {
      rawDraft.current = '';
      setDraft('');
    }
    if (event.type === 'token' && liveWorkflow.current === 'consult') {
      rawDraft.current += event.delta || '';
      const summary = rawDraft.current.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)/);
      if (summary) {
        try {
          setDraft(JSON.parse('"' + summary[1] + '"'));
        } catch {
          /* 等待完整的转义字符。 */
        }
      }
    }
    if (event.type === 'cancelled') {
      setCancelling(false);
      setPhase(event.message || '已停止');
    }
    if (['phase', 'tool_start', 'tool', 'error', 'cancelled', 'existing_run', 'resumed', 'final'].includes(event.type)) {
      setEvents(previous => [...previous, event]);
    }
    if (event.type === 'final') {
      setDraft('');
      setPhase(event.end_reason === 'answered' ? '本次分析已完成' : '本次分析未完成，已有证据保留');
      setFailed(event.end_reason !== 'answered');
    }
    if (event.type === 'error') {
      setFailed(true);
      setPhase('分析未完成，已有证据保留');
      message.error(event.message || '分析未完成');
    }
  }

  async function send(text = question.trim(), chosenWorkflow = workflow, explicitCase?: PersonalCase) {
    if (!text || busy || cancelling || waitingRun || loadError) return;
    setBusy(true);
    setFailed(false);
    setLastQuestion(text);
    setStartedAt(Date.now());
    setPhase('正在开始本次分析');
    setDraft('');
    rawDraft.current = '';
    liveWorkflow.current = chosenWorkflow;
    run.current = '';
    setUpdated(Date.now());
    setEvents([]);
    const subscription = new AbortController();
    controller.current = subscription;
    try {
      const record = explicitCase || (await ensureCase());
      if (subscription.signal.aborted) return;
      setQuestion('');
      const signature = JSON.stringify([record.id, text, chosenWorkflow, (record.evidence || []).map(e => e.id)]);
      if (request.current.signature !== signature) request.current = { id: newRequestId(), signature };
      setMessages(previous => [...previous, { role: 'user', content: text }]);
      await streamChat(
        record.id,
        text,
        event => receiveRunEvent(event, chosenWorkflow),
        subscription.signal,
        chosenWorkflow,
        request.current.id,
      );
      await refreshResult(record.id, subscription.signal);
    } catch (error) {
      if (!subscription.signal.aborted) {
        setFailed(true);
        setPhase('连接中断，重新打开问题可查看后台状态');
        message.error((error as Error).message);
      }
    } finally {
      if (controller.current === subscription) {
        setBusy(false);
        setUpdated(Date.now());
      }
    }
  }

  function editSite(edit: boolean) {
    const site = edit ? sites.find(s => s.id === siteId) : undefined;
    setEditingSite(site?.id);
    setSiteOpen(true);
  }

  function openEvidence(kind?: 'initial' | 'check_result', step?: number) {
    const resolvedKind = kind ?? (current?.plan ? 'check_result' : 'initial');
    setEvidencePreview(null);
    setEvidenceKind(resolvedKind);
    setEvidenceText('');
    setEvidenceLabel(resolvedKind === 'check_result' ? '复测结果' : '应用错误日志');
    setCollectedAt('');
    setPreviewed(false);
    setEvidenceOpen(true);
    setEvidenceEndpoint(current?.problem?.endpoint || '');
    setEvidenceStep(step);
  }

  async function preview() {
    setActionBusy(true);
    try {
      const value = await post<EvidencePreview>('/api/support/evidence/preview', {
        text: evidenceText,
        label: evidenceLabel,
        kind: evidenceKind,
        endpoint: evidenceEndpoint,
      });
      setEvidenceText(value.text);
      setPreviewed(true);
      setEvidencePreview(value);
      message.info(`已遮蔽 ${value.replacements} 处常见敏感内容。`);
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setActionBusy(false);
    }
  }

  async function submitEvidence() {
    setActionBusy(true);
    try {
      const record = await ensureCase();
      const savedEv = await post<{ replacements?: number; review_findings?: { count: number }[] }>(
        `/api/support/cases/${record.id}/evidence`,
        {
          text: evidenceText,
          label: evidenceLabel,
          kind: evidenceKind,
          collected_at: collectedAt,
          endpoint: evidenceEndpoint,
          step_index: evidenceStep ?? null,
          plan_revision: evidenceKind === 'check_result' ? record.plan?.revision : null,
        },
      );
      const updatedCase = await api<PersonalCase>(`/api/support/cases/${record.id}`);
      setCurrent(updatedCase);
      setEvidenceOpen(false);
      setEvidenceText('');
      const nextWorkflow: Workflow = evidenceKind === 'check_result' ? 'review' : 'diagnose';
      const nextPrompt =
        question.trim() ||
        (evidenceKind === 'check_result'
          ? '已提交检查后的新结果，请结合已确认方案核对原异常是否消失及仍缺少的信息。'
          : '请结合提交的日志和网站背景定位异常原因，并给出下一步检查方案。');
      setWorkflow(nextWorkflow);
      const masked = savedEv.replacements || 0;
      const ipCount = (savedEv.review_findings || []).reduce((n, f) => n + f.count, 0);
      message.success(
        `证据已保存${masked ? `（已遮蔽 ${masked} 处敏感信息）` : ''}${ipCount ? `，含 ${ipCount} 处 IP 请留意` : ''}，正在开始分析`,
      );
      await refresh();
      setActionBusy(false);
      await send(nextPrompt, nextWorkflow, updatedCase);
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setActionBusy(false);
    }
  }

  async function confirmPlan() {
    if (!current) return;
    setActionBusy(true);
    try {
      const value = await post<{ message: string }>(`/api/support/cases/${current.id}/confirm-plan`);
      setCurrent(await api<PersonalCase>(`/api/support/cases/${current.id}`));
      message.info(value.message);
      await refresh();
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setActionBusy(false);
    }
  }

  async function saveCase() {
    if (!current) return;
    setActionBusy(true);
    try {
      const path = '/api/support/cases/' + current.id;
      if (recordAction === 'resolve') {
        await post(path + '/status', { status: 'user_resolved', note: solution, user_confirmed: confirmed });
        setCurrent(await api<PersonalCase>(path));
        message.success('已记录你确认的实际结局');
      } else {
        await post(path + '/save', { solution, user_confirmed: confirmed });
        setCurrent(await api<PersonalCase>(path));
        message.success('已保存，下次排查同一网站时可检索此案例。');
      }
      setRecordAction(null);
      await refresh();
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setActionBusy(false);
    }
  }

  async function trackIssue() {
    if (!current) return;
    setActionBusy(true);
    try {
      await post(`/api/support/cases/${current.id}/track`);
      setCurrent(await api<PersonalCase>(`/api/support/cases/${current.id}`));
      message.success('已保存到问题中心');
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setActionBusy(false);
    }
  }

  const report = current?.report;
  const planConfirmed = !!current?.plan;
  const problemFlow = report && ['diagnose', 'review'].includes(report.workflow || 'diagnose');
  const readOnly = guest || !!current?.archived || current?.status === 'user_resolved';
  const running = busy || waitingRun || cancelling;
  const lastAssistant = messages.map(m => m.role).lastIndexOf('assistant');

  const renderMessages = () =>
    messages.map((m, i) =>
      i === lastAssistant && report?.summary && m.content.trim().startsWith(report.summary.trim()) ? null : m.role ===
        'user' ? (
        <article className="chat-turn is-user" key={i}>
          <div className="chat-user-bubble">{m.content}</div>
        </article>
      ) : (
        <article className="chat-turn is-assistant" key={i}>
          <span className="chat-assistant-mark" aria-hidden="true">
            <BrandMark size={20} />
          </span>
          <div className="chat-assistant-doc">
            <div className="chat-assistant-body">{m.content}</div>
          </div>
        </article>
      ),
    );

  const sampleChecks = current?.sample_checks || report?.program_checks;
  const verification = sampleChecks?.verification || report?.verification;
  const resultReady = verification?.verdict === 'sample_recovered';
  const latestEvidence = current?.evidence?.at(-1);
  const checkResultSaved = latestEvidence?.kind === 'check_result' && current?.status === 'evidence_submitted';
  const probeEvidenceSaved =
    latestEvidence?.source_kind === 'scheduled_http_probe' && current?.status === 'evidence_submitted';
  const needsPlanConfirmation =
    report?.workflow !== 'review' &&
    !!report?.steps.length &&
    current?.status !== 'needs_information' &&
    (!planConfirmed || current?.plan?.revision !== current?.revision);
  const recovery = current?.recovery;
  const ReportContainer = recovery ? 'details' : 'section';
  const retryEvidence = !!latestEvidence && !report;

  const primaryAction = resultReady
    ? {
        label: '确认已解决',
        run: () => {
          setSolution(current?.solution || '');
          setConfirmed(false);
          setRecordAction('resolve');
        },
      }
    : checkResultSaved
      ? { label: '核对新结果', run: () => void send('请核对新样本，说明原问题是否仍出现及缺少的证据。', 'review') }
      : probeEvidenceSaved
        ? {
            label: '分析巡检异常',
            run: () => void send('请分析这次定时 HTTP 巡检的异常证据，列出需要核实的原因。', 'diagnose'),
          }
        : needsPlanConfirmation
          ? { label: '确认检查方案', run: () => void confirmPlan() }
          : retryEvidence
            ? {
                label: '用已有证据分析',
                run: () => {
                  request.current = { id: '', signature: '' };
                  void send('请根据已保存的证据分析当前问题，并给出下一步检查。', 'diagnose');
                },
              }
            : { label: '补充证据', run: () => openEvidence() };

  const issueStatus = current?.status === 'sample_recovered' && !resultReady ? 'awaiting_results' : current?.status;

  useEffect(() => {
    const node = conversation.current;
    if (node && !issueDetail && (node.scrollHeight - node.scrollTop - node.clientHeight < 140 || messages.length <= 2)) {
      node.scrollTop = node.scrollHeight;
    }
  }, [messages, draft, phase, report, issueDetail]);

  const examples = [
    '不知道如何取日志？',
    '网站返回 502，但我还没有日志，应该先收集什么信息？',
    '日志出现 QueuePool 连接等待超时，这说明什么，下一步怎么检查？',
    'Docker 里的 Python 应用反复退出，该怎么看日志？',
  ];

  // 页边批注内容：推理要点、已提交证据与知识库来源
  const marginNotes: MarginNoteItem[] = [];
  if (current?.profile?.name) {
    const stack = [
      current.profile.framework,
      current.profile.deployment,
      current.profile.database,
      current.profile.versions,
    ]
      .filter(Boolean)
      .join(' · ');
    marginNotes.push({
      id: 'site-profile',
      title: `站点环境 · ${current.profile.name}`,
      content: stack || '技术栈尚未补充，可在证据抽屉中完善背景。',
    });
  }
  if (recovery) {
    marginNotes.push({
      id: 'recovery',
      title: `恢复状态 · ${recovery.verified ? '处置复测通过' : '监控已恢复'}`,
      content: recovery.at ? `恢复时间 ${formatTime(recovery.at)}` : '当前关联站点异常已解除。',
    });
  } else if (verification && current?.status !== 'user_resolved') {
    marginNotes.push({
      id: 'verification',
      title: `复测核对 · ${verdicts[verification.verdict] || verification.verdict}`,
      content: verification.reason,
    });
  }
  if (report?.missing_info?.length && !recovery && current?.status !== 'user_resolved') {
    marginNotes.push({
      id: 'missing',
      title: '仍待补充的关键信息',
      content: report.missing_info.join('；'),
    });
  }
  if (current?.evidence?.length) {
    marginNotes.push({
      id: 'evidences',
      title: `现场证据（${current.evidence.length} 份）`,
      content: current.evidence.map(e => e.label).join('、'),
      source: {
        label: '打开原文与脱敏摘要',
        onClick: () => {
          setEvidenceFocus(null);
          setEvidencePanelOpen(true);
        },
      },
    });
  }
  hits.slice(0, 4).forEach(hit => {
    const clean = hit.text
      .replace(/^#+\s*/gm, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    const snippet = clean.length > 96 ? clean.slice(0, 96).replace(/[，、；：\s]+$/, '') + '…' : clean;
    marginNotes.push({
      id: `hit-${hit.chunk_id}`,
      title: `[${hit.citation_id}] ${hit.doc_title}`,
      content: snippet,
      source: { label: '查看知识库原文', onClick: () => onSource(hit) },
    });
  });

  const history = (
    <>
      <div className="chat-sidebar-head">
        <strong>{guest ? '排查示例' : '排查记录'}</strong>
        {!guest && (
          <Button
            size="small"
            disabled={running || actionBusy}
            onClick={() => {
              fresh();
              setSiteId(undefined);
              opened?.('');
            }}
          >
            新排查
          </Button>
        )}
      </div>
      <div className="chat-thread-list">
        {!cases.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无排查记录" />}
        <ConversationList
          items={cases.map(c => ({
            id: c.id,
            title: c.title || '维护对话',
            detail: `${c.kind === 'problem' ? states[c.status] || c.status : c.kind === 'history' ? '历史查询' : '知识咨询'}${c.archived ? ' · 已归档' : ''}`,
          }))}
          current={current?.id}
          busy={running || actionBusy}
          open={id => {
            setHistoryOpen(false);
            void load(id);
          }}
          renamed={(id, title) => {
            setCases(previous => previous.map(item => (item.id === id ? { ...item, title } : item)));
            if (current?.id === id) setCaseTitle(title);
          }}
          deleted={async ids => {
            if (current && ids.includes(current.id)) {
              fresh();
              setSiteId(undefined);
              opened?.('');
            }
            await refresh();
          }}
        />
      </div>
      {caseTotal > 10 && (
        <div className="issue-list-footer">
          <Pagination simple current={casePage} total={caseTotal} pageSize={10} onChange={setCasePage} />
        </div>
      )}
    </>
  );

  const mainDocBody = (
    <div className="issue-doc-stack">
      {guest && !issueDetail && (
        <NoticeBanner>
          访客模式下工作区排障记录为只读；如需体验交互问答与日志预览，可前往 <Link to="/aiops/chat">AI 对话</Link>。
        </NoticeBanner>
      )}
      {loadingCase && <Skeleton active paragraph={{ rows: 6 }} />}

      {issueDetail && current && (
        <section className="issue-progress-wrap" aria-label="处理进度">
          <header className="issue-doc-header">
            <div className="issue-doc-title-row">
              <h2 className="issue-doc-h2">{caseTitle || current.title || '问题详情'}</h2>
              <div className="issue-doc-badges">
                {current.severity && <SeverityTag value={current.severity} />}
                {recovery ? (
                  <StatusTag status="healthy" label="服务已恢复" />
                ) : (
                  <StatusTag status={issueStatus || 'investigating'} />
                )}
                {current.archived && <StatusTag status="muted" label="已归档" />}
                {recovery ? (
                  <Link className="issue-link" to={'/managed?incident=' + recovery.incident_id}>
                    {recovery.verified ? '查看复测' : '查看恢复记录'} →
                  </Link>
                ) : (
                  !readOnly && (
                    <Button type="primary" size="small" disabled={running || actionBusy} onClick={primaryAction.run}>
                      {primaryAction.label}
                    </Button>
                  )
                )}
                {!guest && (
                  <HandoffEditor
                    key={current.id}
                    inline
                    record={current}
                    changed={handoff =>
                      setCurrent(previous => (previous?.id === current.id ? { ...previous, handoff } : previous))
                    }
                  />
                )}
              </div>
            </div>
            {current.handoff?.review_note && (
              <p className="issue-doc-fallback">复核意见：{current.handoff.review_note}</p>
            )}
            <div className="issue-doc-meta">
              {current.profile?.name && <span>{current.profile.name}</span>}
              {current.problem?.endpoint && <code className="mono">{current.problem.endpoint}</code>}
              {current.created_at && <span className="mono">创建于 {formatTime(current.created_at)}</span>}
              {current.updated_at && <span className="mono">更新于 {formatTime(current.updated_at)}</span>}
              {current.evidence?.some(item => item.source_kind === 'scheduled_http_probe') && <span>定时 HTTP 巡检</span>}
              {current.evidence?.some(item => item.source_kind === 'webhook_alert') && <span>Webhook 告警</span>}
            </div>
            {!report?.summary && (
              <p className="issue-doc-fallback">
                {recovery
                  ? `${recovery.verified ? '处置复测通过' : '监控已恢复'}${recovery.at ? ' · ' + formatTime(recovery.at) : ''} · ${current.status === 'user_resolved' ? '问题已确认解决' : '可继续复盘根因'}`
                  : current.problem?.symptom || (retryEvidence ? '已保存现场证据，可直接开始分析。' : '补充日志后可以进行排查')}
              </p>
            )}
            {running && phase && (
              <small className="issue-running-phase" role="status">
                {phase}
              </small>
            )}
          </header>

          <div className="issue-thread-sec" aria-label="排查主线">
            <CaseThread items={buildIssueThread(current)} size="full" />
          </div>
        </section>
      )}

      {loadError && <Alert type="error" title="无法打开这条维护记录" description={loadError} />}

      {!messages.length && !report && !busy && (
        <section className="issue-greeting">
          <h3 className="issue-greeting-title">网站遇到了什么问题？</h3>
          <p className="issue-greeting-desc">选择常见问题快速开始，或通过下方收集向导整理脱敏日志。</p>
          <div className="support-suggestions issue-suggestions">
            {examples.map(text => (
              <button
                key={text}
                type="button"
                className="chat-prompt-row"
                disabled={running || readOnly || !!loadError}
                onClick={() => setQuestion(text)}
              >
                <span>{text}</span>
                <span className="chat-row-arrow" aria-hidden="true">
                  →
                </span>
              </button>
            ))}
          </div>
          <div className="issue-guide-bar">
            <CollectionGuide
              disabled={running || readOnly || !!loadError}
              label="证据收集向导"
              useResult={() => openEvidence('initial')}
            />
          </div>
        </section>
      )}

      {messages.length > 0 &&
        (issueDetail ? (
          <Collapse
            size="small"
            className="issue-conv-fold"
            items={[{ key: 'conversation', label: '查看排障对话', children: <div className="issue-conv-list">{renderMessages()}</div> }]}
          />
        ) : (
          <div className="issue-conv-list">{renderMessages()}</div>
        ))}

      {draft && busy && <div className="message-body support-draft">{draft}</div>}

      <div className="support-report-flow">
        {report && !problemFlow && (
          <section className="support-answer" aria-label={workflowNames[report.workflow || 'consult']}>
            <div className="chat-assistant-body">{report.summary}</div>
          </section>
        )}

        {!!current?.related_cases?.length && (
          <section className="diag-section" aria-label="历史处理记录">
            <h4 className="diag-sec-title">查到的历史处理记录</h4>
            <div className="issue-related-list">
              {current.related_cases.map(c => (
                <div className="issue-related-item" key={c.session_id}>
                  <Space wrap size={6}>
                    <StatusTag status={c.outcome} />
                    {c.archived && <StatusTag status="muted" label="已归档" />}
                  </Space>
                  <p>{c.solution}</p>
                  <Button size="small" type="link" onClick={() => load(c.session_id)}>
                    查看这次问题的证据与处理过程 →
                  </Button>
                </div>
              ))}
            </div>
          </section>
        )}

        {report && problemFlow && (
          <ReportContainer key={current?.id} className="case-analysis-history">
            {recovery && <summary className="issue-history-summary">查看此前的诊断与检查方案</summary>}
            {current && (
              <div className="support-result-card">
                <ResultCard
                  record={current}
                  hits={hits}
                  showSummary={!issueDetail}
                  disabled={running || actionBusy || readOnly}
                  confirmPlan={confirmPlan}
                  onSource={onSource}
                  onEvidence={(id, start, end) => {
                    setEvidenceFocus({ id, start, end });
                    setEvidenceKeys([id]);
                    setEvidencePanelOpen(true);
                  }}
                />
              </div>
            )}
            {current?.plan && (
              <PlanChecklist
                record={current}
                disabled={running || actionBusy || readOnly}
                changed={setCurrent}
                evidence={index => openEvidence('check_result', index)}
              />
            )}
            <section className="diag-section issue-verify-sec" aria-label="处理结果核对">
              <h4 className="diag-sec-title">处理结果核对</h4>
              {verification && (
                <div className={`chat-diag-verdict${resultReady ? ' is-ok' : ''}`}>
                  <strong>{verdicts[verification.verdict]}</strong>
                  <span>{verification.reason}</span>
                </div>
              )}
              <SampleResults value={sampleChecks} />
              <Space wrap size={8}>
                {!issueDetail &&
                  !guest &&
                  (current?.draft ? (
                    <Button size="small" disabled={running || actionBusy} onClick={() => void trackIssue()}>
                      保存到问题中心
                    </Button>
                  ) : (
                    <Button size="small" onClick={() => onIssues(current?.id)}>
                      在问题中心打开
                    </Button>
                  ))}
                <Button
                  size="small"
                  disabled={running || actionBusy || readOnly}
                  onClick={() => {
                    setSolution(current?.solution || '');
                    setConfirmed(false);
                    setRecordAction('archive');
                  }}
                >
                  归档当前记录
                </Button>
              </Space>
            </section>
          </ReportContainer>
        )}

        {!report && messages.length > 0 && !busy && (
          <Alert
            type="info"
            title={retryEvidence ? '本次未生成报告，现场证据已保留。' : '本次未生成报告，可补充报错信息后重试。'}
          />
        )}

        {(phase || current) && (
          <ProcessFold
            phase={phase}
            failed={failed}
            events={events}
            startedAt={startedAt}
            updatedAt={updated}
            cancelling={cancelling}
            action={
              !running && lastQuestion ? (
                <Button
                  type="text"
                  size="small"
                  disabled={readOnly || !!loadError || actionBusy}
                  onClick={() => {
                    request.current = { id: '', signature: '' };
                    setQuestion(lastQuestion);
                  }}
                >
                  {failed ? '重试本次问题' : '重新分析此问题'}
                </Button>
              ) : undefined
            }
          >
            {current && (
              <MaintenanceTimeline
                caseId={current.id}
                revision={current.updated_at || current.revision}
                severity={current.severity}
                labels={current.labels}
                onMetadataChanged={meta => {
                  setCurrent(prev => (prev && prev.id === current.id ? { ...prev, ...meta } : prev));
                  void refresh();
                }}
              />
            )}
          </ProcessFold>
        )}
      </div>
    </div>
  );

  return (
    <>
      <div className={`issue-shell${issueDetail ? ' is-detail' : ''}`}>
        {!issueDetail && (
          <>
            <aside className="support-conversations chat-sidebar">{history}</aside>
            <Drawer
              className="chat-history-drawer"
              placement="left"
              title="排查记录"
              size={300}
              open={historyOpen}
              onClose={() => setHistoryOpen(false)}
            >
              {history}
            </Drawer>
          </>
        )}

        <main className="issue-main">
          <div className="issue-topbar support-chat-top">
            <div className="issue-topbar-left">
              {onChat && (
                <Button type="text" size="small" icon={<ArrowLeftOutlined aria-hidden="true" />} onClick={onChat}>
                  返回聊天
                </Button>
              )}
              {issueDetail && (
                <Button type="text" size="small" icon={<ArrowLeftOutlined aria-hidden="true" />} onClick={() => onIssues()}>
                  问题中心
                </Button>
              )}
              {!issueDetail && (
                <Button
                  className="chat-mobile-history assistant-mobile-history"
                  type="text"
                  size="small"
                  icon={<HistoryOutlined />}
                  aria-label="排查历史"
                  onClick={() => setHistoryOpen(true)}
                />
              )}
              {!issueDetail && (
                <h3 className="issue-topbar-title" title={caseTitle}>
                  {loadingCase ? '正在加载记录…' : caseTitle || '网站排查'}
                </h3>
              )}
            </div>
            <div className="issue-topbar-actions">
              {!issueDetail && (
                <Select
                  size="small"
                  className="issue-site-select"
                  aria-label="选择网站"
                  allowClear
                  disabled={guest || !!current || running}
                  placeholder="关联站点（选填）"
                  value={siteId}
                  onChange={setSiteId}
                  options={sites.map(s => ({ value: s.id, label: s.name }))}
                />
              )}
              <Button
                className="support-evidence-trigger"
                size="small"
                disabled={loadingCase}
                onClick={() => {
                  setEvidenceFocus(null);
                  setEvidencePanelOpen(true);
                }}
              >
                证据与资料 · {(current?.evidence?.length || 0) + hits.length}
              </Button>
            </div>
          </div>

          <div
            className="issue-scroll support-chat-scroll"
            ref={conversation}
            role="log"
            aria-label="维护对话"
            aria-live="polite"
          >
            <div className="issue-canvas">
              {marginNotes.length > 0 ? (
                <MarginNotes notes={marginNotes} collapseLabel="推理说明与资料来源">
                  {mainDocBody}
                </MarginNotes>
              ) : (
                <div className="issue-single-col">{mainDocBody}</div>
              )}
            </div>
          </div>

          <div className="issue-composer support-composer">
            <div className="issue-composer-inner">
              <div className="chat-composer-box">
                <Input.TextArea
                  aria-label="网站排障问题"
                  variant="borderless"
                  disabled={readOnly || !!loadError || cancelling || waitingRun || loadingCase}
                  placeholder="描述异常现象，或点「补充证据」提交日志自动脱敏后分析"
                  value={question}
                  maxLength={6000}
                  autoSize={{ minRows: 2, maxRows: 4 }}
                  onChange={e => setQuestion(e.target.value)}
                  onKeyDown={e => {
                    if (e.ctrlKey && e.key === 'Enter') void send();
                  }}
                />
                <div className="chat-composer-bar">
                  <div className="chat-composer-tools">
                    <Button
                      size="small"
                      disabled={running || actionBusy || (!guest && readOnly) || !!loadError}
                      onClick={() => (guest ? message.info('登录个人账号后可上传日志并排查') : openEvidence())}
                    >
                      补充证据
                    </Button>
                  </div>
                  {running && !loadingCase ? (
                    <Button size="small" danger disabled={!run.current || cancelling} onClick={stop}>
                      停止生成
                    </Button>
                  ) : (
                    <Button
                      size="small"
                      type="primary"
                      disabled={!question.trim() || actionBusy || readOnly || !!loadError || loadingCase}
                      onClick={() => void send()}
                    >
                      发送
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </main>
      </div>

      <Drawer
        title="本次证据与资料"
        width={430}
        open={evidencePanelOpen}
        onClose={() => setEvidencePanelOpen(false)}
        afterOpenChange={open => {
          const line = evidenceLine.current;
          const pre = line?.parentElement;
          if (open && line && pre) {
            pre.scrollTop = line.offsetTop - 24;
            line.focus({ preventScroll: true });
          }
        }}
      >
        <div className="page-stack">
          <div className="issue-drawer-site">
            <Space wrap size={6}>
              <Button size="small" disabled={guest || !!current || running} onClick={() => editSite(false)}>
                添加网站
              </Button>
              <Button size="small" disabled={guest || !siteId || !!current || running} onClick={() => editSite(true)}>
                修改背景
              </Button>
              <Button size="small" type="link" onClick={onKnowledge}>
                维护手册
              </Button>
            </Space>
            {current?.profile?.name && (
              <p className="muted section-gap">
                <strong>{current.profile.name}</strong> ·{' '}
                {[
                  current.profile.framework,
                  current.profile.deployment,
                  current.profile.database,
                  current.profile.versions,
                ]
                  .filter(Boolean)
                  .join(' · ') || '技术环境尚未填写'}
              </p>
            )}
          </div>

          <section className="diag-drawer-sec">
            <h4 className="diag-sec-title">本次证据（{current?.evidence?.length || 0}）</h4>
            {!current?.evidence?.length && (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="可以先咨询；排查具体故障时再提交日志" />
            )}
            <Collapse
              activeKey={evidenceKeys}
              onChange={keys => setEvidenceKeys(Array.isArray(keys) ? keys : [keys])}
              items={(current?.evidence || []).map(e => ({
                key: e.id,
                label: (
                  <>
                    {e.label}
                    <small className="muted"> · {e.kind === 'check_result' ? '操作后结果' : '初始/补充证据'}</small>
                  </>
                ),
                children: (
                  <>
                    <small className="muted mono">
                      {e.id} · {e.collected_at || '未填写采集时间'}
                    </small>
                    {e.summary && (
                      <EvidenceSummary
                        value={e.summary}
                        onLines={lines => {
                          if (lines.length) {
                            setEvidenceFocus({ id: e.id, start: Math.min(...lines), end: Math.max(...lines), lines });
                          }
                        }}
                      />
                    )}
                    <pre className="evidence-lines" aria-label={`${e.label}原文`}>
                      {e.text.split('\n').map((line, index) => {
                        const highlighted =
                          evidenceFocus?.id === e.id &&
                          (evidenceFocus.lines
                            ? evidenceFocus.lines.includes(index + 1)
                            : index + 1 >= evidenceFocus.start && index + 1 <= evidenceFocus.end);
                        const first = highlighted && index + 1 === evidenceFocus?.start;
                        return (
                          <span
                            key={index}
                            className={`evidence-line${highlighted ? ' highlighted' : ''}`}
                            ref={first ? evidenceLine : undefined}
                            tabIndex={first ? -1 : undefined}
                          >
                            {`L${index + 1}: ${line || ' '}`}
                          </span>
                        );
                      })}
                    </pre>
                  </>
                ),
              }))}
            />
          </section>

          <section className="diag-drawer-sec">
            <div className="issue-drawer-head">
              <h4 className="diag-sec-title">资料依据（{hits.length}）</h4>
              <Button
                type="text"
                size="small"
                aria-label="资料依据说明"
                onClick={() => message.info('手册是参考依据，不是本次故障的实时证据。')}
              >
                说明
              </Button>
            </div>
            {!hits.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="检索后在这里查看出处" />}
            <ul className="diag-footnote-list">
              {hits.map(h => (
                <li key={h.chunk_id}>
                  <button type="button" className="diag-footnote-btn" onClick={() => onSource(h)}>
                    <span className="mono">[{h.citation_id}]</span>
                    <span className="diag-footnote-title">{h.doc_title}</span>
                    <span className="diag-footnote-meta">
                      {report?.references.includes(h.citation_id || 0) ? '本次引用' : '检索候选'} ·{' '}
                      {h.source_kind === 'official' ? h.checked_at : h.version ? `v${h.version}` : '正文'}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>

          {!!current?.reports?.length && (
            <section className="diag-drawer-sec">
              <h4 className="diag-sec-title">历次判断与资料版本</h4>
              <Collapse
                size="small"
                items={current.reports.map(r => ({
                  key: String(r.revision),
                  label: `第 ${r.revision} 次分析`,
                  children: (
                    <div className="page-stack">
                      <p>{r.report.summary}</p>
                      <small className="muted">{verdicts[r.report.verification.verdict]}</small>
                      <ul className="diag-footnote-list">
                        {r.hits.map(h => (
                          <li key={h.chunk_id}>
                            <button type="button" className="diag-footnote-btn" onClick={() => onSource(h)}>
                              <span className="mono">[{h.citation_id}]</span>
                              <span className="diag-footnote-title">
                                {h.doc_title}
                                {h.version ? ` v${h.version}` : ''}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ),
                }))}
              />
            </section>
          )}
        </div>
      </Drawer>

      <SiteEditor
        open={siteOpen}
        site={sites.find(s => s.id === editingSite)}
        close={() => setSiteOpen(false)}
        saved={s => {
          setSiteId(s.id);
          setSiteOpen(false);
          refresh().catch(e => message.error(e.message));
        }}
      />

      <Modal
        open={evidenceOpen}
        title={evidenceKind === 'check_result' ? '补充复测结果' : '补充日志或检查证据'}
        onCancel={() => setEvidenceOpen(false)}
        footer={
          <Space aria-busy={actionBusy}>
            <Button onClick={() => setEvidenceOpen(false)}>取消</Button>
            <Button disabled={actionBusy || !evidenceText.trim()} onClick={preview}>
              脱敏预览
            </Button>
            <Button type="primary" disabled={actionBusy || !evidenceText.trim() || !evidenceLabel.trim()} onClick={submitEvidence}>
              提交并分析
            </Button>
          </Space>
        }
      >
        <label className="form-field">
          上传日志片段（TXT / LOG / JSON，UTF-8，最多 64KB / 12000 字符）
          <input
            aria-label="上传日志片段"
            type="file"
            accept=".txt,.log,.json"
            onChange={async e => {
              const f = e.target.files?.[0];
              if (!f) return;
              setActionBusy(true);
              try {
                const body = new FormData();
                body.append('file', f);
                const r = await api<EvidencePreview>('/api/maintenance/evidence/file-preview', { method: 'POST', body });
                setEvidenceText(r.text);
                setEvidenceLabel((r.filename || f.name).slice(0, 100));
                setPreviewed(true);
                setEvidencePreview(r);
              } catch (error) {
                message.error((error as Error).message);
              } finally {
                setActionBusy(false);
              }
            }}
          />
        </label>
        <Alert type="info" title="提交时自动遮蔽常见密码、令牌和邮箱；请留意日志中的公网 IP 等信息。" />
        <div className="form-field">
          <label htmlFor="evidence-label">这是什么证据</label>
          <Input id="evidence-label" value={evidenceLabel} maxLength={100} onChange={e => setEvidenceLabel(e.target.value)} />
        </div>
        <div className="form-field">
          <label htmlFor="evidence-time">采集时间 / 时区 / 请求范围（可选）</label>
          <Input
            id="evidence-time"
            value={collectedAt}
            maxLength={80}
            onChange={e => setCollectedAt(e.target.value)}
            placeholder="例如 2026-11-11 21:00 北京时间，重试了 3 次下单请求"
          />
        </div>
        <div className="form-field">
          <label htmlFor="evidence-endpoint">对应接口（只有 HTTP 状态行时请填写）</label>
          <Input
            id="evidence-endpoint"
            value={evidenceEndpoint}
            maxLength={200}
            onChange={e => setEvidenceEndpoint(e.target.value)}
            placeholder="/orders；日志中保留带时区时间戳"
          />
        </div>
        {evidenceStep !== undefined && <Tag>关联已确认方案的检查 {evidenceStep + 1}</Tag>}
        <Input.TextArea
          className="section-gap"
          aria-label="证据文本"
          value={evidenceText}
          maxLength={12000}
          rows={10}
          disabled={actionBusy}
          onChange={e => {
            setEvidenceText(e.target.value);
            setPreviewed(false);
            setEvidencePreview(null);
          }}
          placeholder="粘贴相关日志、报错、脱敏配置片段，或操作后重新请求的结果…"
        />
        {previewed && evidencePreview && (
          <>
            <RedactionNotice value={evidencePreview} />
            {evidencePreview.summary && <EvidenceSummary value={evidencePreview.summary} />}
          </>
        )}
      </Modal>

      <Modal
        open={!!recordAction}
        title={recordAction === 'resolve' ? '由你确认问题已解决' : '归档处理记录'}
        onCancel={() => setRecordAction(null)}
        onOk={saveCase}
        confirmLoading={actionBusy}
        okText={recordAction === 'resolve' ? '确认解决' : '归档记录'}
        okButtonProps={{ disabled: !confirmed || !solution.trim() }}
      >
        <p>
          {recordAction === 'resolve'
            ? '填写你实际复测的操作和结果。'
            : '记录实际做过的操作、结果或暂停原因。归档保留当前问题状态。'}
        </p>
        <Input.TextArea
          aria-label="处理记录"
          value={solution}
          maxLength={2000}
          rows={5}
          onChange={e => setSolution(e.target.value)}
          placeholder="我检查了什么、结果如何、哪些问题仍未确认…"
        />
        <Checkbox className="section-gap" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}>
          {recordAction === 'resolve' ? '我已复测并确认实际问题已解决' : '我已核对这份记录，同意保留为本网站的处理参考'}
        </Checkbox>
      </Modal>
    </>
  );
}
