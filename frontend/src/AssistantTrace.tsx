import {useEffect,useState} from 'react';
import {Button} from 'antd';
import type {AgentEvent,AssistantTraceData} from './types';

export function isTraceEvent(event:AgentEvent) {
  return ['phase','plan_round','plan_round_end','tool_plan','tool_start','tool'].includes(event.type);
}

export function traceData(events:AgentEvent[]):AssistantTraceData {
  const tools = new Map<string,AgentEvent>();
  for(const event of events) {
    if (event.type==='tool_start'||event.type==='tool') {
      tools.set(event.tool_call_id?`${event.round ?? ''}:${event.tool_call_id}`:`tool-${tools.size}`,event);
    }
  }
  return {steps:events.filter(event=>event.type!=='tool'&&event.type!=='tool_start'),tools:[...tools.values()]};
}

function tone(status?:string, stepType?:string, stage?:string) {
  if (status==='running') return 'running';
  if (status==='error'||status==='failed'||status==='timeout') return 'error';
  if (status==='stopped'||status==='cancelled') return 'stopped';
  if (status==='warning'||status==='unavailable') return 'warning';
  if (stage==='queued') return 'queued';
  if (stepType==='plan_round'||stepType==='plan_round_end') return 'plan';
  if (status==='ok') return 'ok';
  return status ? 'warning' : 'ok';
}

function foldSteps(events:AgentEvent[],busy:boolean,status:string) {
  const steps:AgentEvent[]=[];
  const running=new Map<string,number>();
  for(const event of events) {
    const key=event.type.startsWith('plan_round')?`round:${event.round}`:event.stage;
    const index=key?running.get(key):undefined;
    if(key&&index!==undefined&&event.status!=='running') {
      const start=steps[index];
      steps[index]={...start,...event,at:start.at||event.at,message:event.message||start.message,
        duration_ms:start.at&&event.at?Math.max(0,Date.parse(event.at)-Date.parse(start.at)):undefined};
      running.delete(key);
    } else {
      if(key&&event.status==='running')running.set(key,steps.length);
      steps.push(event);
    }
  }
  return steps.map((step,index)=>step.status==='running'&&(!busy||index<steps.length-1)
    ? {...step,status:index<steps.length-1||status==='已完成'?'ok':status==='已中止'?'stopped':'warning'} : step);
}

function toolSummary(item:AgentEvent) {
  if (item.type==='tool_start') return '正在读取证据';
  if (typeof item.summary==='string'&&item.summary) return item.summary;
  switch (item.status || item.result?.status) {
    case 'timeout': return '工具超时，证据暂不可用';
    case 'no_samples': return '当前范围内暂无样本';
    case 'unavailable': return '数据源暂不可用';
    case 'error': return '工具执行失败';
  }
  if (item.executed===false) return '工具已跳过';
  return '工具已返回';
}

export default function AssistantTrace({data,busy=false,onStop,status= data.status==='cancelled'?'已中止':data.status&&data.status!=='completed'?'未完成':'已完成'}:{
  data:AssistantTraceData; busy?:boolean; onStop?:()=>void; status?:string;
}) {
  const [expanded,setExpanded]=useState(busy);
  const [selected,setSelected]=useState<number>();
  const [failOpen,setFailOpen]=useState<Record<number,boolean>>({});
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    if(!busy)return;
    setExpanded(true);
    const timer=window.setInterval(()=>setNow(Date.now()),100);
    return()=>window.clearInterval(timer);
  },[busy]);
  const stamps=[...data.steps,...data.tools].flatMap(row=>row.at?[Date.parse(row.at)]:[]).filter(Number.isFinite);
  const first=stamps.length?Math.min(...stamps):now;
  const end=busy?now:stamps.length?Math.max(...stamps):first;
  const elapsed=Math.max(0,data.duration_ms??end-first);
  const rounds=data.rounds??Math.max(0,...data.steps.map(step=>step.round??0));
  const toolCount=data.tool_count??data.tools.filter(tool=>tool.executed!==false).length;
  const tool=data.tools[selected??-1];
  const toolElapsed=tool?.elapsed_ms??tool?.duration_ms;
  const result=typeof tool?.data==='string'?tool.data:typeof tool?.result?.data==='string'?tool.result.data:undefined;
  const badgeTone=busy?'running':status==='已完成'?'ok':status==='已中止'?'stopped':'warning';
  if (!busy && status==='已完成' && !toolCount && !rounds &&
      !data.steps.some(step=>step.status==='warning'||step.status==='error'||step.stage==='env_context')) return null;
  return <section className="assistant-trace ops-workflow-trace" aria-label="执行过程">
    <div className="ops-trace-header">
      <div className="ops-trace-head-left">
        <button type="button" className="ops-trace-toggle" aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)}>
          <span className="ops-trace-title-text">思考过程</span>
          <span className="ops-trace-chevron">{expanded?'收起':'展开'}</span>
        </button>
        <span className="ops-trace-meta mono">
          已思考 {(elapsed/1000).toFixed(1)} 秒{rounds?` · 第 ${rounds} 轮规划`:''} · 调用 {toolCount} 个工具
        </span>
      </div>
      <div className="ops-trace-head-right">
        <span className={`ops-trace-status-pill is-${badgeTone}`}>{busy?'分析中':status}</span>
        {busy&&onStop&&<Button size="small" danger className="ops-trace-stop-btn" onClick={onStop}>停止生成</Button>}
      </div>
    </div>
    {expanded&&<div className="ops-trace-body">
      <ol className="ops-trace-timeline">
        {foldSteps(data.steps,busy,status).map((step,index)=>{
          const state=tone(step.status,step.type,step.stage);
          const observation=step.detail?.observation;
          const duration=step.duration_ms??(state==='running'&&step.at?Math.max(0,now-Date.parse(step.at)):undefined);
          const hasSub=Boolean(step.summary || step.tools?.length || step.failures?.length || step.detail?.warnings?.length);
          return <li key={index} data-tone={state}>
            <span className={`ops-trace-dot-indicator ${state==='running'?'is-pulse':''}`} aria-hidden="true"/>
            <div className="ops-trace-step-body">
              <div className="ops-trace-step-head">
                <strong>{step.message||step.name}</strong>
              </div>
              {hasSub&&<div className="ops-trace-step-sub">
                {typeof step.summary==='string'&&<span>{step.summary}</span>}
                {!!step.tools?.length&&<span className="ops-trace-plan-tools">
                  {step.tools.map((item,idx)=><code key={item.name+idx} title={item.args_brief}>{item.label||item.name}</code>)}
                </span>}
                {!!step.failures?.length&&<button type="button" className="ops-trace-fail-link"
                  onClick={()=>setFailOpen(prev=>({...prev,[index]:!prev[index]}))}>
                  失败 {step.failures.length} 个
                </button>}
              </div>}
              {!!step.failures?.length&&failOpen[index]&&<div className="ops-trace-fail-box">
                {step.failures.map((entry,i)=><div key={i}><strong>{entry.name}</strong>：{entry.reason}（{entry.fallback}）</div>)}
              </div>}
              {!!step.detail?.warnings?.length&&<ul className="ops-trace-warnings">
                {step.detail.warnings.map(note=><li key={note}>{note}</li>)}
              </ul>}
              {typeof observation==='object'&&observation!==null&&'type' in observation&&<details className="ops-trace-observation">
                <summary>查看{String(observation.type)}</summary>
                <pre className="evidence-lines">{JSON.stringify(observation,null,2)}</pre>
              </details>}
            </div>
            {step.at&&<time className="ops-trace-time mono" dateTime={step.at}>
              {new Date(step.at).toLocaleTimeString('zh-CN',{hour12:false})}
              {duration!==undefined&&duration>=100?` · ${(duration/1000).toFixed(1)}s`:''}
            </time>}
          </li>;
        })}
      </ol>
      {!!data.tools.length&&<div className="ops-trace-results" aria-label="工具执行结果">
        <div className="ops-trace-chips">{data.tools.map((item,index)=>{
          const chipTone=tone(item.status||(item.type==='tool_start'?(busy?'running':status==='已中止'?'stopped':'warning'):String(item.result?.status||'')));
          const ms=item.elapsed_ms??item.duration_ms;
          const summary=item.type==='tool_start'&&!busy?(status==='已中止'?'读取已停止':'读取未完成'):toolSummary(item);
          return <button type="button" className="ops-trace-chip" aria-expanded={selected===index}
            data-tone={chipTone} key={index} onClick={()=>setSelected(selected===index?undefined:index)}>
            <span className="ops-trace-chip-summary">{summary}</span>
            <span className="ops-trace-chip-meta mono">{item.label||item.name}{ms!==undefined?` · ${Math.round(ms)}ms`:''}</span>
          </button>;
        })}</div>
        {tool&&<div className="ops-trace-result">
          <div className="ops-trace-result-head">
            <code>{tool.name}</code>
            {toolElapsed!==undefined&&<span className="mono">{Math.round(toolElapsed)} ms</span>}
          </div>
          <div className="ops-trace-result-section">
            <span className="ops-trace-result-label">入参</span>
            <pre>{JSON.stringify(tool.args||{},null,2)}</pre>
          </div>
          <div className="ops-trace-result-section">
            <span className="ops-trace-result-label">输出证据</span>
            {result?<pre>{result}</pre>:<p>{tool.type==='tool_start'?'正在等待工具证据…':'暂无证据正文'}</p>}
          </div>
        </div>}
      </div>}
    </div>}
  </section>;
}
