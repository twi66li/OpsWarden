import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Drawer, Empty, Input, Modal, Select, Space, Switch, Tag } from 'antd';
import { ArrowUpOutlined, HistoryOutlined, PlusOutlined, ToolOutlined } from '@ant-design/icons';
import { api, followChat, formatTime, newRequestId, post, savedAuth, streamChat, streamSiteAssist } from './api';
import ConversationMenu from './ConversationMenu';
import AssistantIncident from './AssistantIncident';
import type { AssistantRequest } from './assistantContext';
import ChatDiagnosisCard from './ChatDiagnosisCard';
import EvidenceSummary, { RedactionNotice } from './EvidenceSummary';
import { type PersonalModel } from './AssistantSettings';
import type { AgentEvent, ChatMessage, EvidencePreview, Hit, PersonalCase, SessionHistory, Site, Workflow } from './types';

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
type Thread = {id: string; title: string; created_at?: string; read_only?: boolean};
type TraceStep = {at:string; label:string; tool?:boolean; status?:string; duration?:number; evidence?:string};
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

export default function AssistantChat({id, open, model, configure, onSource, onIssues, request, contextSite, compact, active}: {
  id?: string;
  open: (id?: string) => void;
  model: PersonalModel | null;
  configure: () => void;
  onSource: (hit: Hit) => void;
  onIssues: (caseId: string) => void;
  request?: AssistantRequest;
  contextSite?: string;
  compact?: boolean;
  active?: boolean;
}) {
  const {message} = App.useApp();
  const guest = !!savedAuth()?.is_guest;
  const [threads, setThreads] = useState<Thread[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [cases, setCases] = useState<Record<string, PersonalCase>>({});
  const [question, setQuestion] = useState('');
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [runId, setRunId] = useState('');
  const [diagCaseId, setDiagCaseId] = useState('');
  const [diagPhase, setDiagPhase] = useState('');
  const [diagRunId, setDiagRunId] = useState('');
  const [diagModalOpen, setDiagModalOpen] = useState(false);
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
  const retry = useRef<{id: string; text: string; evidence?: string; snapshotId?: string; direct: PersonalModel | null} | null>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const [boundSite, setBoundSite] = useState<string>();
  const [analyzeOnly, setAnalyzeOnly] = useState(guest);
  const [telemetry, setTelemetry] = useState(guest);
  const [attachment, setAttachment] = useState<string>();
  const [trace, setTrace] = useState<TraceStep[]>([]);
  const [traceStatus, setTraceStatus] = useState('已完成');
  const [liveEvidence, setLiveEvidence] = useState<unknown>(null);
  const selectedSite = boundSite || (guest ? sites[0]?.id : undefined);
  const snapshotId = request?.siteId===selectedSite?request?.snapshotId:undefined;
  const title = threads.find(thread => thread.id === id)?.title;

  useEffect(() => {
    const request = new AbortController();
    api<Thread[]>(conversations, {signal: request.signal}).then(setThreads).catch(e => {
      if (!request.signal.aborted) setError(e.message);
    });
    {
      api<Site[]>('/api/support/sites', {signal: request.signal}).then(setSites).catch(() => {});
    }
    return () => {request.abort(); controller.current?.abort();};
  }, [guest]);

  useEffect(() => {
    if (current.current === id) return;
    current.current = id;
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setMessages([]); setCases({}); setDraft(''); setQuestion(''); setError(''); setPending(''); setReadOnly(false); setTrace([]);setLiveEvidence(null);
    setRunId(''); setDiagCaseId(''); setDiagPhase(''); setDiagRunId('');
    retry.current = null;
    setBusy(!!id);
    if (id) void read(id, request.signal, true)
      .catch(e => {if (!request.signal.aborted) setError(e.message);})
      .finally(() => {if (!request.signal.aborted) setBusy(false);});
  }, [id]);

  useEffect(() => {
    if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [messages, pending, draft, diagPhase]);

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

  function addTrace(event: AgentEvent & {data?:unknown}) {
    const label=event.type==='phase'?event.message:[event.name,event.summary].filter(Boolean).join(' · ');
    if(!label)return;
    const evidence=typeof event.data==='string'?event.data:
      typeof event.result?.data==='string'?event.result.data:undefined;
    setTrace(previous=>[...previous.slice(-23),{at:event.at||new Date().toISOString(),label,
      tool:event.type==='tool',status:event.status||String(event.result?.status||''),
      duration:event.elapsed_ms??event.duration_ms,evidence}]);
  }

  function events(event: AgentEvent) {
    if (event.run_id) setRunId(event.run_id);
    if (event.type === 'phase' || event.type === 'tool') addTrace(event);
    if (event.type === 'answer_reset') setDraft('');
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

  async function send(preset?: string) {
    const text = (preset ?? question).trim();
    if (!text || busy || !!diagCaseId || readOnly) return;
    const useSite = guest || telemetry || !!attachment || !!snapshotId;
    if (useSite && !selectedSite) {setError('请先选择站点');return;}
    if (model?.key && (text.includes(model.key) || attachment?.includes(model.key))) {
      setError('消息包含当前模型凭据，请移除后再发送。');
      return;
    }
    const request = new AbortController();
    controller.current = request;
    const {signal} = request;
    const turn = retry.current?.text === text && retry.current.evidence === attachment &&
      retry.current.snapshotId === snapshotId && retry.current.direct === model
      ? retry.current : {id: newRequestId(), text, evidence:attachment, snapshotId, direct: model};
    retry.current = turn;
    setBusy(true); setError(''); setDraft(''); setRunId(''); setPending(text); setQuestion('');
    setTrace([{at:new Date().toISOString(),label:'请求已提交'}]);setTraceStatus('运行中');setLiveEvidence(null);
    try {
      const threadId = guest ? undefined : await ensureThread(text, signal);
      if (signal.aborted) return;
      if (useSite && selectedSite) {
        let answer = '';
        let hits: Hit[] | undefined;
        await streamSiteAssist(selectedSite, text, threadId, turn.id, event=>{
          if(event.type==='phase'||event.type==='tool')addTrace(event);
          if(event.type==='evidence')setLiveEvidence(event.data);
          if(event.type==='retrieval')hits=event.hits;
          if(event.type==='token'){answer+=event.text || '';setDraft(answer);}
          if(event.type==='error')throw new Error(event.message || '站点排查失败');
        },signal,attachment,snapshotId);
        if(signal.aborted)return;
        if(threadId)await read(threadId, signal);
        else setMessages(previous=>[...previous,{role:'user',content:text},{role:'assistant',content:answer,meta:{hits}}]);
        setTraceStatus('已完成');retry.current=null;setAttachment(undefined);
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
      if (!signal.aborted) {setBusy(false); setDraft(''); setPending(''); setRunId('');}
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
    if (guest) {
      message.info('登录个人账号后可提交日志进行证据化诊断');
      return;
    }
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

  function stop() {
    if(runId)void post('/api/agent/runs/'+runId+'/cancel').catch(e=>setError(e.message));
    controller.current?.abort();setTraceStatus('已中止');setBusy(false);setPending('');setDraft('');
  }
  const working = busy || !!diagCaseId;
  const pasteLooksLikeLog = !analyzeOnly && !working && looksLikeLog(question);
  const lastAnswer = messages.map(item=>item.role).lastIndexOf('assistant');
  const traceDuration = trace.length ? Math.max(0,Date.parse(trace.at(-1)!.at)-Date.parse(trace[0].at)) : 0;
  const traceCard = trace.length>0 && <div className="assistant-trace">
    <details><summary><Tag color={traceStatus==='运行中'?'processing':traceStatus==='已完成'?'success':'warning'}>{traceStatus}</Tag>
      执行过程 · {(traceDuration/1000).toFixed(1)}s · {trace.filter(step=>step.tool).length} 次工具调用</summary>
      <ol className="ops-trace-steps">{trace.map((step,index)=><li key={index}>
        <time dateTime={step.at}>{new Date(step.at).toLocaleTimeString('zh-CN',{hour12:false})}</time>
        <div>{step.tool?<details className="ops-trace-tool"><summary>{step.label}
          {step.duration!==undefined&&` · ${Math.round(step.duration)}ms`}</summary>
          {step.evidence?<pre className="evidence-lines">{step.evidence}</pre>:<span>本次没有返回证据正文</span>}</details>:step.label}
          {step.status==='unavailable'&&<Tag color="warning">证据不可用</Tag>}</div>
      </li>)}</ol>
    </details>
    {busy&&<Button size="small" onClick={stop}>停止生成</Button>}
  </div>;
  const lastIndexByCase = new Map<string, number>();
  messages.forEach((m, idx) => {
    if (m.meta?.case_id) lastIndexByCase.set(m.meta.case_id, idx);
  });

  const list = <><div className="support-list-heading"><strong>对话</strong>
    {<Button size="small" icon={<PlusOutlined aria-hidden="true" />} onClick={() => {if(guest&&!id){setMessages([]);setTrace([]);}choose();}} disabled={working}>新对话</Button>}</div>
    <div className="support-case-list">
      {!threads.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无对话" />}
      {threads.map((thread, index) => <div key={thread.id}>
        {thread.read_only && !threads[index - 1]?.read_only && <div className="assistant-demo-heading muted">演示会话</div>}
        <div className="conversation-row">
        <button className={`session-item ${id === thread.id ? 'selected' : ''}`} disabled={working} onClick={() => choose(thread.id)}>
          {thread.title}{thread.read_only && <small>{thread.created_at?.slice(0, 10)}</small>}
        </button>
        {!guest && !thread.read_only && <ConversationMenu title={thread.title} path={conversations + '/' + thread.id} disabled={working}
          renamed={name => setThreads(previous => previous.map(item => item.id === thread.id ? {...item, title: name} : item))}
          deleted={() => {setThreads(previous => previous.filter(item => item.id !== thread.id)); if (id === thread.id) choose();}} />}
        </div>
      </div>)}
    </div></>;

  function bubble(role: string, content: string, key: string | number, at?: string, hits?: Hit[]) {
    return <article className={`support-message ${role}`} key={key}>
      {role === 'assistant' && <AssistantAvatar size={28} />}
      <div className="support-bubble">
      {at && <time className="demo-message-time muted">{formatTime(at)}</time>}
      <div className="message-body">{content}</div>
      {!!hits?.length && <section className="section-gap" aria-label="参考片段">
        <p className="muted">参考片段</p>
        {hits.map(hit => <button className="evidence-card" type="button" key={hit.chunk_id} onClick={() => onSource(hit)}>
          <strong>[{hit.citation_id}] {hit.doc_title}{hit.page_start ? ` · 第 ${hit.page_start} 页` : ''}</strong>
          <small>{hit.text.length > 160 ? hit.text.slice(0, 160) + '…' : hit.text}</small>
        </button>)}
      </section>}
    </div></article>;
  }

  const modalCase = targetCaseId ? cases[targetCaseId] : undefined;

  return <div className={`support-shell plain-assistant ${compact?'compact-assistant':''}`}>
    <aside className="support-conversations">{list}</aside>
    <Drawer className="assistant-history-drawer" placement="left" title="对话历史" size={300}
      open={historyOpen} onClose={() => setHistoryOpen(false)}>{list}</Drawer>
    <div className="support-chat">
      <div className="support-chat-top">
        <Space className="support-heading-actions"><Button className="assistant-mobile-history" type="text" icon={<HistoryOutlined />} aria-label="对话历史" onClick={() => setHistoryOpen(true)} />
          <h3 title={title}>{title || '新对话'}</h3></Space>
        {!guest && <Button type="text" onClick={configure}>{model ? '自带模型' : '模型设置'}</Button>}
      </div>
      <div className="assistant-site-tools">
        <Select aria-label="助手绑定站点" placeholder="绑定站点" value={selectedSite} allowClear={!guest}
          options={sites.map(site=>({value:site.id,label:site.name}))} disabled={working} onChange={site=>{setBoundSite(site);setAttachment(undefined);}}/>
        {!guest&&<label><Switch size="small" aria-label="站点实时排查" checked={telemetry} disabled={working} onChange={setTelemetry}/> 实时排查</label>}
        <label><Switch size="small" aria-label="只分析" checked={analyzeOnly} disabled={guest||working} onChange={setAnalyzeOnly}/> 只分析</label>
        {snapshotId&&<Tag>使用故障证据快照</Tag>}
      </div>
      <div className="support-chat-scroll" ref={timeline} role="log" aria-label="聊天记录" aria-live="polite">
        {!messages.length && !pending && !working && (
          <div className="plain-assistant-greeting">
            <div className="ops-chat-emblem"><AssistantAvatar size={46} /></div>
            <h2>{guest ? '选择一个演示会话，或直接体验只分析提问' : '有什么运维问题，交给我来排查'}</h2>
            <p className="plain-assistant-intro">
              {guest
                ? '你可以点击左侧演示会话回放真实排障，或点击下方快捷问题体验实时分析。'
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
          const showCurrent=!busy&&i===lastAnswer&&traceCard;
          return <div key={i}>{showCurrent||!!observed?.length&&<details className="assistant-trace">
            <summary><Tag>已完成</Tag>执行过程 · {observed.at(-1)}</summary>
            <ol>{observed.map((step,index)=><li key={index}>{step}</li>)}</ol>
          </details>}{bubble(item.role,item.content,i,readOnly?item.created_at:undefined,item.meta?.hits)}</div>;
        })}
        {pending && bubble('user', pending, 'pending')}
        {busy&&traceCard}
        {busy && bubble('assistant', draft || '正在回复…', 'reply')}
        {!busy&&traceStatus==='已中止'&&lastAnswer<0&&traceCard}
        {liveEvidence!=null&&<details className="assistant-trace"><summary>已采集站点实时证据</summary><pre className="evidence-lines">{JSON.stringify(liveEvidence,null,2)}</pre></details>}
        {active&&request?.incidentId&&<AssistantIncident id={request.incidentId} readOnly={guest||analyzeOnly}/>}
      </div>
      <div className="support-composer">
        {attachment&&<Tag closable={!working} onClose={()=>setAttachment(undefined)}>已附加现场证据 · {attachment.split('\n').length} 行</Tag>}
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
        <div className="support-composer-box">
          <textarea aria-label="给维护助手发消息" placeholder={readOnly?'演示会话 · 新建对话后可提问':'发消息提问，或直接粘贴报错日志触发诊断'} value={question}
            rows={2} maxLength={guest||telemetry||attachment?2000:8000} disabled={working || readOnly} onChange={e => setQuestion(e.target.value)} onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {e.preventDefault(); void send();}
            }} />
          <div className="support-composer-tools">
            <Button
              size="small"
              icon={<ToolOutlined aria-hidden="true" />}
              onClick={() => openDiagnoseModal(undefined, undefined, looksLikeLog(question) ? question : '')}
              disabled={analyzeOnly || working || readOnly}
            >
              诊断
            </Button>
            {!busy&&<Button aria-label="发送" title="发送" type="primary" icon={<ArrowUpOutlined />} disabled={working || readOnly || !question.trim()} onClick={() => void send()} />}
          </div>
        </div>
      </div>
    </div>

    <Modal
      open={diagModalOpen}
      title={modalCase?.plan ? '补充复测结果' : '提交日志或证据开始诊断'}
      onCancel={() => setDiagModalOpen(false)}
      footer={
        <Space>
          <Button onClick={() => setDiagModalOpen(false)}>取消</Button>
          <Button loading={modalBusy} disabled={!evText.trim()} onClick={previewRedaction}>脱敏预览</Button>
          <Button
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
          </Button>
        </Space>
      }
    >
      <Alert
        type="info"
        title="提交时自动遮蔽常见密码、令牌和邮箱；请留意日志中的公网 IP 等信息。"
      />
      {!targetCaseId && !!sites.length && (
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
  </div>;
}
