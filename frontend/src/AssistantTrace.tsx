import {useEffect,useState} from 'react';
import {Button,Tag} from 'antd';
import type {AgentEvent,AssistantTraceData} from './types';

export function isTraceEvent(event:AgentEvent) {
  return ['phase','plan_round','tool_plan','tool_start','tool'].includes(event.type);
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

function tone(status?:string) {
  if (status==='ok') return 'ok';
  if (status==='running') return 'running';
  return status ? 'warning' : 'neutral';
}

export default function AssistantTrace({data,busy=false,onStop,status='已完成'}:{
  data:AssistantTraceData; busy?:boolean; onStop?:()=>void; status?:string;
}) {
  const [expanded,setExpanded]=useState(busy);
  const [selected,setSelected]=useState<number>();
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    if(!busy)return;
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
  const result=typeof tool?.data==='string'?tool.data:typeof tool?.result?.data==='string'?tool.result.data:undefined;
  return <section className="assistant-trace ops-workflow-trace" aria-label="执行过程">
    <div className="ops-trace-header">
      <Button type="text" size="small" aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)}>
        思考过程 <span className="muted">{expanded?'收起':'展开'}</span>
      </Button>
      <Tag color={busy?'processing':status==='已完成'?'success':'warning'}>{busy?'思考中':status}</Tag>
      <span className="muted mono">{(elapsed/1000).toFixed(1)}s{rounds? ` · 第 ${rounds} 轮规划`:''} · {toolCount} 次工具调用</span>
      {busy&&onStop&&<Button size="small" onClick={onStop}>停止生成</Button>}
    </div>
    {expanded&&<>
      <ol className="ops-trace-timeline">
        {data.steps.map((step,index)=><li key={index} data-tone={tone(step.status)}>
          <div>
            <span>{step.message||step.name}</span>
            {!!step.tools?.length&&<span className="muted"> · {step.tools.map(item=>
              <span key={item.name+item.args_brief} title={item.args_brief}>{item.label||item.name} </span>)}</span>}
            {!!step.failures?.length&&<details className="ops-trace-failures">
              <summary>失败 {step.failures.length} 个</summary>
              {step.failures.map((entry,i)=><p key={i}><strong>{entry.name}</strong> · {entry.reason}。{entry.fallback}</p>)}
            </details>}
            {!!step.detail?.warnings?.length&&<ul>{step.detail.warnings.map(note=><li key={note}>{note}</li>)}</ul>}
          </div>
          {step.at&&<time dateTime={step.at}>{new Date(step.at).toLocaleTimeString('zh-CN',{hour12:false})}</time>}
        </li>)}
      </ol>
      {!!data.tools.length&&<div className="ops-trace-results" aria-label="工具执行结果">
        <div className="ops-trace-chips">{data.tools.map((item,index)=>
          <button type="button" className="ops-trace-chip" aria-expanded={selected===index}
            data-tone={tone(item.status||(item.type==='tool_start'?'running':String(item.result?.status||'')))}
            key={index} onClick={()=>setSelected(selected===index?undefined:index)}>
            <span>{item.label||item.name}</span>
            {item.label&&<code>{item.name}</code>}
            {(item.elapsed_ms??item.duration_ms)!==undefined&&<span>{Math.round((item.elapsed_ms??item.duration_ms)!)}ms</span>}
          </button>)}</div>
        {tool&&<div className="ops-trace-result">
          <p>{tool.summary||'工具入参'}</p>
          <pre>{JSON.stringify(tool.args||{},null,2)}</pre>
          {result?<pre>{result}</pre>:<p>{tool.type==='tool_start'?'正在等待工具证据':'暂无证据正文'}</p>}
        </div>}
      </div>}
    </>}
  </section>;
}
