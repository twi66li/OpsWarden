import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, App, Button, Drawer, Empty, Input, Modal, Select, Space, Switch, Tag } from 'antd';
import { ArrowUpOutlined, HistoryOutlined, PlusOutlined, SafetyCertificateOutlined, ToolOutlined } from '@ant-design/icons';
import { api, followChat, formatTime, newRequestId, post, savedAuth, streamChat, streamSiteAssist, visitorChatKey } from './api';
import ConversationMenu from './ConversationMenu';
import TrendEvidenceCard from './TrendEvidenceCard';
import {managedStateLabel} from './managedTypes';
import AssistantIncident from './AssistantIncident';
import AssistantTrace,{isTraceEvent,traceData} from './AssistantTrace';
import AssistantMarkdown from './AssistantMarkdown';
import type { AssistantRequest } from './assistantContext';
import ChatApprovalCard from './ChatApprovalCard';
import ChatDiagnosisCard from './ChatDiagnosisCard';
import EvidenceSummary, { RedactionNotice } from './EvidenceSummary';
import { MANAGED_ACTIONS, type ManagedNode } from './managedTypes';
import { type PersonalModel } from './AssistantSettings';
import type { AgentEvent, AssistantTraceData, ChatApprovalTicket, ChatMessage, EvidencePreview, Hit, PersonalCase, SessionHistory, Site, Workflow } from './types';

function AssistantAvatar({size = 30}: {size?: number}) {
  const iconSize = Math.round(size * 0.56);
  return (
    <span className="plain-assistant-avatar" style={{width: size, height: size}} aria-hidden="true">
      <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2.5L4 6.8v5.4c0 5 3.4 8.2 8 9.3 4.6-1.1 8-4.3 8-9.3V6.8l-8-4.3z" />
        <path d="M8.5 12.2h2.2l1.3-2.6 1.8 4.4 1.2-1.8h1.5" />
      </svg>
    </span>
  );
}

const conversations = '/api/assistant/conversations';
const replaySite = 'visitor-demo-docker-replay';
type VisitorTurnHistory = {messages:ChatMessage[]; siteId?:string};
type VisitorNotebook = VisitorTurnHistory & {archive:VisitorTurnHistory[]};
function readVisitorChat(): VisitorNotebook {
  try {
    const value=JSON.parse(sessionStorage.getItem(visitorChatKey)||'null');
    if(Array.isArray(value))return {messages:value,archive:[]};
    if(Array.isArray(value?.messages))return {...value,archive:Array.isArray(value.archive)?value.archive:[]};
  } catch { /* 浏览器存储不可用。 */ }
  return {messages:[],archive:[]};
}

function saveVisitorChat(messages:ChatMessage[],siteId?:string, archive=readVisitorChat().archive) {
  try {
    sessionStorage.setItem(visitorChatKey,JSON.stringify({siteId,messages:messages.slice(-24),archive:archive.slice(0,8)}));
  } catch { /* 保留页面内已加载的对话。 */ }
}
type Thread = {site_name?:string;incident_name?:string;incident_id?:string;incident_status?:string;id: string; title: string; created_at?: string; read_only?: boolean};
type DiagnoseOut = {
  case: PersonalCase;
  workflow: Workflow;
  prompt: string;
  redaction: NonNullable<ChatMessage['meta']>['redaction'];
};

const LOG_SIGNAL = /(\b(ERROR|WARN|WARNING|CRITICAL|FATAL|Traceback|Exception|HTTP\/\d|50[0234]|40[013489]|429|timeout)\b|超时|异常|报错|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2})/i;
function looksLikeLog(text: string) {
  const trimmed = text.trim();
  return (trimmed.split('\n').length >= 3 || trimmed.length >= 140) && LOG_SIGNAL.test(trimmed);
}

export default function AssistantChat({id, open, model, configure, onSource, onIssues, request, contextSite, compact, fullScreen, active}: {
  id?: string;
  open: (id?: string) => void;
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
  const {message} = App.useApp();
  const guest = !!savedAuth()?.is_guest;
  const [threads, setThreads] = useState<Thread[]>([]);
  const [loadingSites,setLoadingSites] = useState(true);
  const [sites, setSites] = useState<Site[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>(()=>guest&&!id?readVisitorChat().messages:[]);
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
  const [ticketLoading, setTicketLoading] = useState(false);
  const [ticketAction, setTicketAction] = useState('restart_container');
  const [ticketTarget, setTicketTarget] = useState<string | undefined>();
  const [ticketReason, setTicketReason] = useState('');
  const [siteContainers, setSiteContainers] = useState<{name: string; status: string}[]>([]);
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
  const retry = useRef<{id: string; text: string; evidence?: string; snapshotId?: string; site?: string; direct: PersonalModel | null} | null>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const [boundSite, setBoundSite] = useState<string|undefined>(()=>guest?readVisitorChat().siteId:undefined);
  const [analyzeOnly, setAnalyzeOnly] = useState(guest);
  const [telemetry, setTelemetry] = useState(guest);
  const [attachment, setAttachment] = useState<string>();
  const [trace, setTrace] = useState<AgentEvent[]>([]);
  const [traceStatus, setTraceStatus] = useState('已完成');
  const selectedSite = boundSite || (guest ? (sites.find(site=>site.id===replaySite)?.id || sites[0]?.id) : undefined);
  const snapshotId = request?.siteId===selectedSite?request?.snapshotId:undefined;
  const title = threads.find(thread => thread.id === id)?.title;
  const [historyQuery,setHistoryQuery]=useState('');
  const history = threads.filter(t=>!t.read_only && [t.title,t.site_name,t.incident_name].join(' ').toLowerCase().includes(historyQuery.trim().toLowerCase()));
  useEffect(()=>{
    if(!historyOpen)return;
    const controller=new AbortController();
    api<Thread[]>(conversations,{signal:controller.signal}).then(setThreads).catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[guest,historyOpen]);
  const readOnly = historyReadOnly;

  useEffect(() => {
    const request = new AbortController();
    if(!guest)api<Thread[]>(conversations, {signal: request.signal}).then(setThreads).catch(e => {
      if (!request.signal.aborted) setError(e.message);
    });
    setLoadingSites(true);
    api<Site[]>('/api/support/sites', {signal: request.signal}).then(setSites)
      .catch(()=>{if(!request.signal.aborted)setError('站点列表加载失败，可刷新页面重试或继续普通知识问答。');})
      .finally(()=>{if(!request.signal.aborted)setLoadingSites(false);});
    return () => {request.abort(); controller.current?.abort();};
  }, [guest]);

  useEffect(() => {
    if (current.current === id) return;
    current.current = id;
    followLatest.current=true;
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setMessages(guest&&!id?readVisitorChat().messages:[]); setCases({}); setDraft(''); setDraftHits([]); setDraftApprovals([]); setQuestion(''); setError(''); setPending(''); setReadOnly(false); setTrace([]);setTraceStatus('已完成');
    setRunId(''); setDiagCaseId(''); setDiagPhase(''); setDiagRunId('');
    retry.current = null;
    setBusy(!!id);
    if (id) void read(id, request.signal, true)
      .catch(e => {if (!request.signal.aborted) setError(e.message);})
      .finally(() => {if (!request.signal.aborted) setBusy(false);});
  }, [id]);

  useEffect(() => {
    if (timeline.current&&followLatest.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [messages, pending, draft, draftApprovals.length, diagPhase, trace.length]);

  useEffect(()=>{
    if(contextSite)setBoundSite(contextSite);
  },[contextSite]);
  useEffect(()=>{
    if(request?.siteId)setBoundSite(request.siteId);
    if(request?.question)setQuestion(request.question);
    if(request?.evidence)setAttachment(request.evidence);
    if(request?.telemetry!==undefined)setTelemetry(guest || request.telemetry);
    else if(request?.siteId)setTelemetry(true);
  },[request,guest]);

  function addTrace(event: AgentEvent) {
    setTrace(previous=>[...previous.slice(-79),{...event,at:event.at||new Date().toISOString()}]);
  }

  function events(event: AgentEvent) {
    if (event.run_id) setRunId(event.run_id);
    if (isTraceEvent(event)) addTrace(event);
    if (event.type === 'answer_reset') setDraft('');
    if (event.type === 'retrieval') setDraftHits(event.hits||[]);
    if (event.type === 'token') setDraft(previous => previous + (event.delta || ''));
    if (event.type === 'error') {setTraceStatus('未完成');setError(event.message || '回复失败，请稍后重试');}
  }

  function diagEvents(event: AgentEvent) {
    if (event.run_id) setDiagRunId(event.run_id);
    if (event.type === 'phase') setDiagPhase(event.message || '正在分析证据…');
    if (event.type === 'tool_start') setDiagPhase('正在检索相关资料…');
    if (event.type === 'tool') setDiagPhase('已取得资料，正在整理结论…');
    if (event.type === 'error') setError(event.message || '诊断未完成，证据已保留');
  }

  async function refreshCase(caseId: string, signal?: AbortSignal) {
    const saved = await api<PersonalCase>('/api/support/cases/' + caseId, signal ? {signal} : undefined);
    if (signal?.aborted) return;
    setCases(prev => ({...prev, [caseId]: saved}));
  }

  async function read(threadId: string, signal: AbortSignal, resume = false) {
    const result = await api<SessionHistory>(conversations + '/' + threadId, {signal});
    if (signal.aborted) return;
    setMessages(result.messages);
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
        setDiagCaseId(''); setDiagRunId(''); setDiagPhase('');
      }
    }
  }

  async function ensureThread(seedTitle: string, signal: AbortSignal) {
    if (id) return id;
    const thread = await api<Thread>(conversations, {method: 'POST', body: JSON.stringify({title: seedTitle.slice(0, 70) || '新对话'}), signal});
    current.current = thread.id;
    setThreads(previous => [thread, ...previous]);
    open(thread.id);
    return thread.id;
  }

  async function send(preset?: string, previousEvidence?:{evidence:string;site?:string}) {
    const text = (preset ?? question).trim();
    if (!text || busy || !!diagCaseId || readOnly || (guest && loadingSites)) return;
    const wantsTrend = !previousEvidence && /趋势|突刺|内存泄漏/.test(text) && /探针|主机|站点|服务器/.test(text);
    const turnSite = previousEvidence?.site || selectedSite || (wantsTrend && sites.length===1 ? sites[0].id : undefined);
    if(wantsTrend && !turnSite){
      setQuestion(text);
      setError(loadingSites?'正在加载站点，请稍后发送。':sites.length?'请选择要查询的站点，然后发送。':'请先接入站点，或打开产品演示查看 Docker 实测回放。');
      return;
    }
    if(wantsTrend && turnSite!==selectedSite)setBoundSite(turnSite);
    const excerpt = previousEvidence?.evidence || attachment;
    const useSite = !!previousEvidence || guest || !!turnSite || !!attachment || !!snapshotId;
    const mode=previousEvidence?'interpret':wantsTrend || (telemetry&&!guest) || attachment || snapshotId || request?.telemetry ? 'diagnose' : 'auto';
    if (model?.key && (text.includes(model.key) || attachment?.includes(model.key))) {
      setError('消息包含当前模型凭据，请移除后再发送。');
      return;
    }
    const abort = new AbortController();
    controller.current = abort;
    const {signal} = abort;
    const turn = retry.current?.text === text && retry.current.evidence === attachment &&
      retry.current.snapshotId === snapshotId && retry.current.site === turnSite && retry.current.direct === model
      ? retry.current : {id: newRequestId(), text, evidence:attachment, snapshotId, site:turnSite, direct: model};
    retry.current = turn;
    followLatest.current=true;
    setBusy(true); setError(''); setDraft(''); setDraftHits([]); setDraftApprovals([]); setRunId(''); setPending(text); setQuestion('');
    setTrace([{type:'phase',at:new Date().toISOString(),message:'请求已提交'}]);setTraceStatus('运行中');
    try {
      const threadId = guest ? undefined : await ensureThread(text, signal);
      if (signal.aborted) return;
      if (useSite) {
        let answer = '';
        let hits: Hit[] | undefined;
        let summary: Partial<AssistantTraceData> = {};
        const turnEvents: AgentEvent[] = [];
        const turnApprovals: ChatApprovalTicket[] = [];
        await streamSiteAssist(turnSite, text, threadId, turn.id, event=>{
          if(isTraceEvent(event)){addTrace(event);turnEvents.push(event);}
          if(event.type==='answer_reset'){answer='';setDraft('');}
          if(event.type==='done'&&event.summary&&typeof event.summary==='object') summary=event.summary;
          if(event.type==='retrieval'){hits=event.hits;setDraftHits(hits||[]);}
          if(event.type==='approval_ticket'&&event.ticket){
            const ticket = event.ticket;
            if(!turnApprovals.some(item=>item.id===ticket.id)) turnApprovals.push(ticket);
            setDraftApprovals(prev=>prev.some(item=>item.id===ticket.id)?prev:[...prev,ticket]);
          }
          if(event.type==='token'){answer+=event.text || event.delta || '';setDraft(answer);}
          if(event.type==='error')throw new Error(event.message || '站点排查失败');
        },signal,{evidence:excerpt,incident_id:previousEvidence?undefined:snapshotId,mode,allow_actions:!previousEvidence&&!guest&&!analyzeOnly,
          ...(guest?{history:messages.filter(item=>item.meta?.managed_site_id===turnSite)
            .slice(-6).map(item=>({role:item.role,content:item.content.slice(0,2400)}))}:{})});
        if(signal.aborted)return;
        if(threadId)await read(threadId, signal);
        else {
          const meta={managed_site_id:turnSite};
          const next:ChatMessage[]=[...messages,{role:'user',content:text,meta},
            {role:'assistant',content:answer,meta:{...meta,hits,
              ...(turnEvents.length?{trace:{...traceData(turnEvents),...summary}}:{})}}];
          setMessages(next.slice(-24));
          saveVisitorChat(next,turnSite);
        }
        if(turnApprovals.length)window.dispatchEvent(new Event('opspilot:workspace-changed'));
        setTraceStatus(summary.status==='cancelled'?'已中止':summary.status&&summary.status!=='completed'?'未完成':'已完成');
        retry.current=null;setAttachment(undefined);
        return;
      }
      if (!threadId) return;
      let failed = false;
      await streamChat(threadId, text, event => {
        if (event.type === 'error') failed = true;
        events(event);
      }, signal, 'chat', turn.id);
      if (failed) {
        retry.current = null;
        setQuestion(text);
      }
      await read(threadId, signal);
      if(!failed)setTraceStatus('已完成');
      retry.current = null;
    } catch (e) {
      if (signal.aborted) return;
      setTraceStatus('未完成');setError((e as Error).message);
      setQuestion(text);
    } finally {
      if (!signal.aborted) {setBusy(false); setDraft(''); setDraftApprovals([]); setPending(''); setRunId('');}
    }
  }

  function activeCaseInThread() {
    for (let i = messages.length - 1; i >= 0; i--) {
      const cid = messages[i].meta?.case_id;
      const item = cid ? cases[cid] : undefined;
      if (item && !item.archived && item.status !== 'user_resolved') return item;
    }
    return undefined;
  }

  function openDiagnoseModal(caseId?: string, step?: number, prefillText = '') {
    const existing = caseId ? cases[caseId] : activeCaseInThread();
    setTargetCaseId(existing?.id);
    setStepIndex(step);
    setSiteId(existing?.site_id);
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
    if(!evPreview)return;
    setAttachment(evPreview.text.slice(0,8000));
    if(!question.trim()||question.trim()===evText.trim())setQuestion(evNote.trim()||'请分析附带的脱敏日志，给出证据和下一步检查。');
    setDiagModalOpen(false);
  }

  async function startDiagnosis(payload: {text: string; label: string; question?: string; caseId?: string; siteId?: string; step?: number; clearComposer?: boolean}) {
    const raw = payload.text.trim();
    if (!raw || busy || !!diagCaseId) return;
    setModalBusy(true);
    setError('');
    const request = new AbortController();
    controller.current = request;
    const {signal} = request;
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
    if (threadId === id && !id) {setQuestion(''); setError(''); retry.current = null;}
    open(threadId);
  }

  async function openTicketModal() {
    if (!selectedSite || guest || readOnly || analyzeOnly) return;
    setTicketAction('restart_container');
    setTicketTarget(undefined);
    setTicketReason('');
    setSiteContainers([]);
    setSiteOnline(true);
    setTicketModalOpen(true);
    setTicketLoading(true);
    try {
      const node = await api<ManagedNode>(`/api/managed/sites/${encodeURIComponent(selectedSite)}/agent`);
      const rows = (node.containers || []).map(item => ({ name: item.name, status: item.status }));
      setSiteOnline(!!node.online);
      setSiteContainers(rows);
      const preferred = rows.find(item => item.status !== 'running') || rows[0];
      if (preferred) setTicketTarget(preferred.name);
    } catch (err) {
      setSiteOnline(false);
      message.error((err as Error).message);
    } finally {
      setTicketLoading(false);
    }
  }

  async function submitManualTicket() {
    if (!selectedSite || ticketBusy) return;
    const needsTarget = ticketAction === 'restart_container' || ticketAction === 'rollback_container';
    if (needsTarget && !ticketTarget) {
      message.warning('请选择目标容器');
      return;
    }
    setTicketBusy(true);
    const abort = new AbortController();
    try {
      const actionText = MANAGED_ACTIONS[ticketAction] || ticketAction;
      const threadId = await ensureThread(`受控工单：${actionText}`, abort.signal);
      await post<ChatApprovalTicket>(`/api/managed/sites/${encodeURIComponent(selectedSite)}/chat-approval`, {
        action: ticketAction,
        target: needsTarget ? ticketTarget : null,
        reason: ticketReason.trim(),
        session_id: threadId,
      });
      setTicketModalOpen(false);
      followLatest.current = true;
      await read(threadId, abort.signal);
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
      message.success('已生成受控审批工单，请核对 Hash 后点击「同意并执行自愈」');
    } catch (err) {
      message.error((err as Error).message);
    } finally {
      setTicketBusy(false);
    }
  }

  function stop() {
    if(runId)void post('/api/agent/runs/'+runId+'/cancel').catch(e=>setError(e.message));
    controller.current?.abort();setTraceStatus('已中止');setBusy(false);setPending('');setDraft('');setDraftApprovals([]);
  }
  const working = busy || !!diagCaseId;
  const pasteLooksLikeLog = !readOnly && !analyzeOnly && !working && looksLikeLog(question);
  const lastAnswer = messages.map(item=>item.role).lastIndexOf('assistant');
  const traceCard = trace.length>0 && <AssistantTrace data={traceData(trace)} busy={busy} status={traceStatus} onStop={stop}/>;
  const lastIndexByCase = new Map<string, number>();
  messages.forEach((m, idx) => {
    if (m.meta?.case_id) lastIndexByCase.set(m.meta.case_id, idx);
  });

  function switchGuestChat(index?:number) {
    const book=readVisitorChat();
    const next=index===undefined?undefined:book.archive[index];
    const archive=book.archive.filter((_,i)=>i!==index);
    if(messages.length)archive.unshift({messages:messages.slice(-24),siteId:selectedSite});
    saveVisitorChat(next?.messages||[],next?.siteId,archive);
    setMessages(next?.messages||[]);setBoundSite(next?.siteId);
    setTrace([]);setAttachment(undefined);setQuestion('');setDraft('');setError('');setHistoryOpen(false);
    retry.current=null;
  }
  function newConversation() {
    if(guest)switchGuestChat();
    setAttachment(undefined);retry.current=null;choose();
  }
  const newChatButton=<Button size="small" icon={<PlusOutlined aria-hidden="true" />} onClick={newConversation}
    disabled={working}>新对话</Button>;
  const list = <><div className="support-list-heading"><strong>对话历史</strong>
    {newChatButton}</div>
    <div className="support-case-list">
      {guest&&<><small className="muted">当前标签页保留最近 8 段历史对话，退出访客后清除。</small>
        {messages.length>0&&<button className="session-item selected" onClick={()=>setHistoryOpen(false)}>当前 · {messages.find(m=>m.role==='user')?.content.slice(0,42)}</button>}
        {historyOpen&&readVisitorChat().archive.map((chat,i)=><button key={i} className="session-item" disabled={working}
          onClick={()=>switchGuestChat(i)}>{chat.messages.find(m=>m.role==='user')?.content.slice(0,42)||'访客对话'}</button>)}</>}
      {guest&&threads.some(t=>t.read_only)&&<><small className="muted">站点案例 · 模拟业务记录</small>
        {threads.filter(t=>t.read_only).map(t=><Link className="session-item" to={'/demo/cases/'+t.id}
          key={t.id} onClick={()=>setHistoryOpen(false)}>{t.title}</Link>)}</>}
      {!guest&&<Input.Search aria-label="搜索对话历史" placeholder="对话、站点或告警" value={historyQuery} onChange={e=>setHistoryQuery(e.target.value)}/>}
      {!guest && !history.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无对话" />}
      {history.map(thread => <div className="conversation-row" key={thread.id}>
        <button className={`session-item ${id === thread.id ? 'selected' : ''}`} disabled={working} onClick={() => choose(thread.id)}>
          {thread.title}
          {thread.site_name&&<small style={{display:'block'}}>{[thread.site_name,thread.incident_name,thread.incident_status&&managedStateLabel(thread.incident_status)].filter(Boolean).join(' · ')}</small>}
        </button>
        <ConversationMenu title={thread.title} path={conversations + '/' + thread.id} disabled={working}
          renamed={name => setThreads(previous => previous.map(item => item.id === thread.id ? {...item, title: name} : item))}
          deleted={() => {setThreads(previous => previous.filter(item => item.id !== thread.id)); if (id === thread.id) choose();}} />
      </div>)}
    </div></>;

  function bubble(role: string, content: string, key: string | number, at?: string, hits?: Hit[], approvals?: ChatApprovalTicket[]) {
    return <article className={`support-message ${role}`} key={key}>
      {role === 'assistant' && <AssistantAvatar size={28} />}
      <div className="support-bubble">
      {at && <time className="demo-message-time muted">{formatTime(at)}</time>}
      <div className="message-body">{role==='assistant'?<AssistantMarkdown content={content} hits={hits} onSource={onSource}/>:content}</div>
      {!!hits?.length && <details className="assistant-references" aria-label="参考片段">
        <summary>参考片段 · {hits.length} 条</summary>
        {hits.map(hit => <button className="assistant-reference" type="button" key={hit.chunk_id} onClick={() => onSource(hit)}>
          <strong>[{hit.citation_id}] {hit.doc_title}{hit.page_start ? ` · 第 ${hit.page_start} 页` : ''}</strong>
          <small>{hit.text.slice(0,120)}</small>
        </button>)}
      </details>}
      {!!approvals?.length && (
        <div className="ops-chat-approval-stack">
          {approvals.map(ticket => (
            <ChatApprovalCard key={ticket.id} initial={ticket} readOnly={guest || readOnly || analyzeOnly} />
          ))}
        </div>
      )}
    </div></article>;
  }

  const modalCase = targetCaseId ? cases[targetCaseId] : undefined;

  return <div className={`support-shell plain-assistant ${compact||guest?'compact-assistant':''}`}>
    {!guest&&!fullScreen&&<aside className="support-conversations">{list}</aside>}
    <Drawer className="assistant-history-drawer" placement="left" title="对话历史" size={300}
      open={historyOpen} onClose={() => setHistoryOpen(false)}>{list}</Drawer>
    <div className="support-chat">
      <div className="support-chat-top">
        <Space className="support-heading-actions"><Button className="assistant-mobile-history" type="text"
          icon={<HistoryOutlined />} aria-label="对话历史" title="对话历史" onClick={() => setHistoryOpen(true)}>历史</Button>
          <h3 title={title}>{title || '新对话'}</h3></Space>
        <Space size={6}>{(guest||fullScreen||compact)&&newChatButton}
          <Button size="small" type="text" onClick={configure}>{model ? '自带模型' : '模型设置'}</Button></Space>
      </div>
      {readOnly ? <div className="assistant-site-tools assistant-replay-mode">
        <Tag color="cyan">只读对话</Tag>
        <Button size="small" onClick={() => choose()}>返回对话</Button>
      </div> : <div className="assistant-site-tools">
        {guest&&<Link to="/demo/replay">实测数据与审批回放</Link>}
        <Select aria-label="助手绑定站点" placeholder={loadingSites?'正在加载站点…':'绑定站点'} loading={loadingSites} value={selectedSite} allowClear={!guest}
          options={sites.map(site=>({value:site.id,label:site.name}))} disabled={working} onChange={site=>{
            setBoundSite(site);setAttachment(undefined);
            if(guest)saveVisitorChat(messages,site);
          }}/>
        {!guest&&<label><Switch size="small" aria-label="站点实时排查" checked={telemetry} disabled={working} onChange={setTelemetry}/> 实时排查</label>}
        <label><Switch size="small" aria-label="只分析" checked={analyzeOnly} disabled={guest||working} onChange={setAnalyzeOnly}/> 只分析</label>
        {snapshotId&&<Tag>使用故障证据快照</Tag>}
      </div>}
      <div className="support-chat-scroll" ref={timeline} role="log" aria-label="聊天记录" aria-live="polite"
        onScroll={event=>{const node=event.currentTarget;followLatest.current=node.scrollHeight-node.clientHeight-node.scrollTop<80;}}>
        {!readOnly&&active&&request?.incidentId&&<AssistantIncident id={request.incidentId} readOnly={guest||analyzeOnly}/>}
        {!readOnly && !messages.length && !pending && !working && !request?.incidentId && (
          <div className="plain-assistant-greeting">
            <div className="ops-chat-emblem"><AssistantAvatar size={46} /></div>
            <h2>{guest ? '站点排查回放' : '有什么运维问题，交给我来排查'}</h2>
            <p className="plain-assistant-intro">
              {guest
                ? '选择实测回放可核对历史样本、审批和复测。点「历史」可回到本标签页之前的对话。'
                : '支持绑定站点实时拉取指标/日志与近 2 小时趋势、检索知识库手册，或直接粘贴报错日志触发脱敏诊断。'}
            </p>
            <div className="ops-chat-starters">
              {[
                { title: '近 2 小时水位与探针趋势', prompt: '查询最近两小时的主机与探针趋势，评估是否存在内存泄漏或突刺风险。' },
                { title: '慢接口与上游耗时拆解', prompt: '帮我分析当前站点最慢的接口以及主要耗时在网关还是上游应用。' },
                { title: 'Nginx 502 / 容器 OOM 排查指引', prompt: '结合知识库手册，总结 Nginx 502 与容器 OOMKilled 的标准排查与止血步骤。' },
              ].map(item => (
                <button
                  key={item.title}
                  type="button"
                  className="ops-chat-starter"
                  onClick={() => void send(item.prompt)}
                >
                  <strong>{item.title}</strong>
                  <span>{item.prompt}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((item, i) => {
          const cid = item.meta?.case_id;
          if (cid) {
            if (lastIndexByCase.get(cid) !== i) return null;
            const record = cases[cid];
            if (!record) return bubble('assistant', '诊断记录加载中…', i);
            const isRunning = diagCaseId === cid;
            return (
              <div className="support-report-flow" key={i}>
                <ChatDiagnosisCard
                  record={record}
                  redaction={item.meta?.redaction}
                  running={isRunning}
                  phase={isRunning ? diagPhase : undefined}
                  disabled={guest || working}
                  onStop={isRunning && diagRunId ? () => void post('/api/agent/runs/' + diagRunId + '/cancel').catch(e => setError(e.message)) : undefined}
                  onAddEvidence={step => openDiagnoseModal(cid, step)}
                  onChanged={next => {
                    if (next) setCases(prev => ({...prev, [cid]: next}));
                    else void refreshCase(cid);
                  }}
                  onSource={onSource}
                  onDetail={onIssues}
                />
              </div>
            );
          }
          const observed=item.meta?.observations;
          const savedTrace=item.meta?.trace;
          const showCurrent=!savedTrace&&!busy&&traceStatus==='已完成'&&i===lastAnswer&&traceCard;
          const trend=(savedTrace?.tools || (i===lastAnswer?trace:[])).find(event=>event.trend)?.trend;
          const linkedIncident=item.meta?.incident_id||item.meta?.approval_tickets?.[0]?.incident_id;
          const retryRead = !working&&savedTrace?.retry_evidence ? ()=>void send(
            '请只根据已有采样和证据重新解读，指出仍需核对之处。',{evidence:savedTrace.retry_evidence!,site:item.meta?.managed_site_id}) : undefined;
          return <div key={i}>{item.role==='assistant'&&trend&&<TrendEvidenceCard record={trend} retry={retryRead}/>}
            {!trend&&retryRead&&<Button size="small" onClick={retryRead}>仅重新解读已采集证据</Button>}
            {linkedIncident&&<Space wrap><Link to={'/managed?incident='+linkedIncident}>查看关联告警、审批与复测</Link>
              {!!item.meta?.incident_snapshot&&<Link to={'/observability/logs?incident='+linkedIncident}>打开原始日志快照</Link>}</Space>}
            {savedTrace?<AssistantTrace data={savedTrace}/>:showCurrent||!!observed?.length&&<details className="assistant-trace">
            <summary><Tag>已完成</Tag>执行过程 · {observed.at(-1)}</summary>
            <ol>{observed.map((step,index)=><li key={index}>{step}</li>)}</ol>
          </details>}{bubble(item.role,item.content,i,readOnly?item.created_at:undefined,item.meta?.hits,item.meta?.approval_tickets)}</div>;
        })}
        {pending && bubble('user', pending, 'pending')}
        {busy&&traceCard}
        {busy && bubble('assistant', draft || '正在回复…', 'reply',undefined,draftHits,draftApprovals)}
        {!busy&&(traceStatus==='已中止'||traceStatus==='未完成'&&lastAnswer<0)&&traceCard}
      </div>
      <div className="support-composer">
        {!readOnly&&attachment&&<Tag closable={!working} onClose={()=>setAttachment(undefined)}>已附加现场证据 · {attachment.split('\n').length} 行</Tag>}
        {error && <div className="assistant-inline-error" role="alert">{error}<Button type="text" size="small" onClick={() => setError('')}>关闭</Button></div>}
        {pasteLooksLikeLog && (
          <div className="assistant-log-banner" role="region" aria-label="日志诊断提示">
            <span>检测到日志或报错片段，可直接脱敏诊断</span>
            <Button
              size="small"
              type="primary"
              onClick={() => void startDiagnosis({
                text: question,
                label: activeCaseInThread()?.plan ? '复测结果' : '粘贴的日志片段',
                caseId: activeCaseInThread()?.id,
                clearComposer: true,
              })}
            >
              作为证据诊断
            </Button>
          </div>
        )}
        {!readOnly && <div className="support-composer-box">
          <textarea aria-label="给维护助手发消息" placeholder="发消息提问，或直接粘贴报错日志触发诊断" value={question}
            rows={fullScreen?1:2} maxLength={guest||telemetry||attachment?2000:8000} disabled={working} onChange={e => setQuestion(e.target.value)} onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {e.preventDefault(); void send();}
            }} />
          <div className="support-composer-tools">
            <Space size={6} wrap>
              <Button
                size="small"
                icon={<ToolOutlined aria-hidden="true" />}
                onClick={() => openDiagnoseModal(undefined, undefined, looksLikeLog(question) ? question : '')}
                disabled={(!guest&&analyzeOnly) || working}
              >
                {guest?'日志预览':'诊断'}
              </Button>
              {!guest && !analyzeOnly && !!selectedSite && (
                <Button
                  size="small"
                  icon={<SafetyCertificateOutlined aria-hidden="true" />}
                  onClick={() => void openTicketModal()}
                  disabled={working}
                >
                  提工单
                </Button>
              )}
            </Space>
            {!busy&&<Button aria-label="发送" title="发送" type="primary" icon={<ArrowUpOutlined />} disabled={working || !question.trim() || (guest && loadingSites)} onClick={() => void send()} />}
          </div>
        </div>}
      </div>
    </div>

    <Modal
      open={diagModalOpen}
      title={guest?'日志脱敏预览':modalCase?.plan ? '补充复测结果' : '提交日志或证据开始诊断'}
      onCancel={() => setDiagModalOpen(false)}
      footer={
        <Space>
          <Button onClick={() => setDiagModalOpen(false)}>取消</Button>
          <Button loading={modalBusy} disabled={!evText.trim()} onClick={previewRedaction}>脱敏预览</Button>
          {guest?<Button type="primary" disabled={!evPreview||modalBusy} onClick={attachPreview}>附加到提问</Button>:<Button
            type="primary"
            loading={modalBusy}
            disabled={!evText.trim() || !evLabel.trim()}
            onClick={() => void startDiagnosis({
              text: evText,
              label: evLabel,
              question: evNote,
              caseId: targetCaseId,
              siteId,
              step: stepIndex,
              clearComposer: evText.trim() === question.trim(),
            })}
          >
            提交并诊断
          </Button>}
        </Space>
      }
    >
      <Alert
        type="info"
        title="提交时自动遮蔽常见密码、令牌和邮箱；请留意日志中的公网 IP 等信息。"
      />
      {!guest && !targetCaseId && !!sites.length && (
        <div className="form-field section-gap">
          <label>关联网站（选填）</label>
          <Select
            aria-label="诊断关联网站"
            allowClear
            style={{width: '100%'}}
            placeholder="选择网站以结合技术背景与私人手册"
            value={siteId}
            onChange={setSiteId}
            options={sites.map(s => ({value: s.id, label: s.name}))}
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
              const r = await api<EvidencePreview>('/api/maintenance/evidence/file-preview', {method: 'POST', body});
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
        onChange={e => {setEvText(e.target.value); setEvPreview(null);}}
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
          <Button disabled={ticketBusy} onClick={() => setTicketModalOpen(false)}>取消</Button>
          <Button
            type="primary"
            loading={ticketBusy}
            disabled={!siteOnline || ((ticketAction === 'restart_container' || ticketAction === 'rollback_container') && !ticketTarget)}
            onClick={() => void submitManualTicket()}
          >
            生成审批工单
          </Button>
        </Space>
      }
    >
      <Alert
        type="info"
        title="仅限白名单操作（shell=False）。提交后将锁定实时现场 Hash 并在对话中挂起审批卡，人工点击「同意并执行自愈」后由 Node Agent 真实执行并复测。"
      />
      {!siteOnline && (
        <Alert
          className="section-gap"
          type="warning"
          title="当前站点的 Node Agent 离线，暂无法获取现场状态 Hash 与下发指令。"
        />
      )}
      <div className="form-field section-gap">
        <label>白名单操作动作</label>
        <Select
          aria-label="白名单操作动作"
          style={{ width: '100%' }}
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
            style={{ width: '100%' }}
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
  </div>;
}
