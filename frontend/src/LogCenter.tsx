import { useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Card, Empty, Input, Segmented, Select, Space, Switch, Tag } from 'antd';
import { CopyOutlined, ReloadOutlined, RobotOutlined } from '@ant-design/icons';
import { Link, useSearchParams } from 'react-router-dom';
import { api, copyText, formatTime } from './api';
import { useAssistant } from './assistantContext';
import PageHero from './PageHero';
import type { FleetSite } from './SiteFleet';
import type { IncidentSnapshot } from './managedTypes';

const filters=['ALL','ERROR','WARN','5xx','4xx'] as const;
type Level=typeof filters[number];
function levelMatches(line:string,level:Level) {
  if(level==='ALL')return true;
  if(level==='ERROR')return /\b(error|critical|emerg|alert|fatal)\b/i.test(line);
  if(level==='WARN')return /\bwarn(ing)?\b/i.test(line);
  return new RegExp(`HTTP\/\\d(?:\\.\\d)?[" ]+${level[0]}\\d{2}\\b`).test(line);
}
function lineTone(line:string) {
  if (/\b(error|critical|emerg|alert|fatal)\b/i.test(line) || /HTTP\/\d(?:\.\d)?[" ]+5\d{2}\b/.test(line)) return 'err';
  if (/\bwarn(ing)?\b/i.test(line) || /HTTP\/\d(?:\.\d)?[" ]+4\d{2}\b/.test(line)) return 'warn';
  return 'normal';
}

export default function LogCenter({readOnly}:{readOnly:boolean}) {
  const {message}=App.useApp(), {open,setSite}=useAssistant();
  const [params,setParams]=useSearchParams();
  const incident=params.get('incident');
  const [sites,setSites]=useState<FleetSite[]>([]), [source,setSource]=useState(()=>incident
    ? params.get('source') || 'nginx_error' : params.get('source')==='nginx_access'?'nginx_access':readOnly?'application':'nginx_error');
  const [size,setSize]=useState(50),[polling,setPolling]=useState(false),[refresh,setRefresh]=useState(0);
  const [keyword,setKeyword]=useState(''),[level,setLevel]=useState<Level>('ALL');
  const [lines,setLines]=useState<string[]>([]),[loading,setLoading]=useState(false),[error,setError]=useState('');
  const [snapshot,setSnapshot]=useState<IncidentSnapshot>();
  const snapshotLog=snapshot?.logs.find(row=>row.source===source);
  const requestedSite=snapshot?.site_id??params.get('site');
  const site=requestedSite===null ? (!incident?sites[0]:undefined) : sites.find(row=>row.id===requestedSite);
  const [sitesLoaded,setSitesLoaded]=useState(false);
  useEffect(()=>{setSite(site?.id);},[setSite,site?.id]);
  useEffect(()=>{
    const request=new AbortController();
    const load=()=>void api<FleetSite[]>('/api/managed/overview',{signal:request.signal}).then(value=>{
      setSites(value);setSitesLoaded(true);
    })
      .catch(e=>{if(!request.signal.aborted)setError(e.message);});
    load();const timer=window.setInterval(load,10000);
    return ()=>{request.abort();window.clearInterval(timer);};
  },[]);
  const canRead=readOnly||!!site?.node?.online;
  useEffect(()=>{
    setSnapshot(undefined);
    if(!incident)return;
    const controller=new AbortController();
    setError('');setLoading(true);
    void api<IncidentSnapshot>(`/api/managed/incidents/${encodeURIComponent(incident)}/snapshot`,{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted)setSnapshot(value);})
      .catch(error=>{if(!controller.signal.aborted)setError(error.message);})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>controller.abort();
  },[incident]);
  useEffect(()=>{
    if(incident)return;
    setLines([]);setError('');setLoading(false);
    if(!site||!canRead)return;
    const controller=new AbortController();let pending=false;
    const load=async()=>{
      if(pending)return;
      pending=true;setLoading(true);
      try{
        const data=await api<{text:string}>(`/api/managed/sites/${site.id}/${readOnly?'demo-logs':'logs'}?source_id=${source}&lines=${size}`,{signal:controller.signal});
        if(!controller.signal.aborted){setLines(data.text?data.text.split(/\r?\n/):[]);setError('');}
      }catch(e){if(!controller.signal.aborted)setError((e as Error).message);}
      finally{pending=false;if(!controller.signal.aborted)setLoading(false);}
    };
    void load();const timer=polling?window.setInterval(load,10000):undefined;
    return ()=>{controller.abort();window.clearInterval(timer);};
  },[site?.id,canRead,readOnly,source,size,polling,refresh,incident]);
  const filtered=useMemo(()=>(incident?snapshotLog?.lines.map(line=>line.text)||[]:lines)
    .flatMap((text,index)=>levelMatches(text,level)&&text.toLowerCase().includes(keyword.toLowerCase())?[{text,index}]:[]),
    [lines,level,keyword,incident,snapshotLog]);
  const excerpt=filtered.map(row=>`${row.index+1} ${row.text}`).join('\n');
  function highlight(text:string) {
    const parts = text.split(/(\[REDACTED[^\]]*\])/g);
    return parts.map((segment, idx) => {
      if (/^\[REDACTED[^\]]*\]$/.test(segment)) {
        return <span key={`r-${idx}`} className="ops-log-redacted">{segment}</span>;
      }
      if (!keyword) return segment;
      const literal=keyword.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      return segment.split(new RegExp(`(${literal})`,'gi')).map((part,index)=>index%2?<mark key={`${idx}-${index}`}>{part}</mark>:part);
    });
  }
  return <div className="page-stack v21-page">
    <PageHero title="日志查询" description="原位按需拉取脱敏网关日志，支持级别过滤、密钥脱敏高亮并一键交给 AI 助手诊断。"
      actions={site&&!incident?<Link to={'/websites/'+site.id}>返回站点</Link>:undefined}/>
    {incident&&<Alert type="info" title="故障证据快照" description={snapshot?
      `${formatTime(snapshot.from)} 至 ${formatTime(snapshot.until)}`:undefined}
      action={<Link to={`/managed?incident=${encodeURIComponent(incident)}`}>返回告警</Link>}/>}
    <Card size="small"><div className="operations-filters">
      <Select aria-label="日志站点" value={site?.id} placeholder="选择站点" disabled={!!incident} onChange={id=>setParams({site:id})}
        options={sites.map(row=>({value:row.id,label:`${row.name} · ${row.node?.online?'在线':'离线'}`}))}/>
      <Select aria-label="日志源" value={source} onChange={setSource} options={incident&&snapshot?.logs.length
        ? snapshot.logs.map(row=>({value:row.source,label:row.source==='nginx_access'?'Nginx 访问日志':row.source==='nginx_error'?'Nginx 错误日志':row.source}))
        : readOnly?[{value:'application',label:'业务日志'},{value:'nginx_access',label:'Nginx 访问日志'}]:[{value:'nginx_error',label:'Nginx 错误日志'},{value:'nginx_access',label:'Nginx 访问日志'}]}/>
      {!incident&&<><Select aria-label="日志行数" value={size} onChange={setSize} options={[50,100,200].map(value=>({value,label:`${value} 行`}))}/>
      <Button icon={<ReloadOutlined/>} loading={loading} disabled={!canRead} onClick={()=>setRefresh(value=>value+1)}>刷新</Button>
      {!readOnly&&canRead&&<label className="ops-inline-switch"><Switch size="small" aria-label="自动刷新日志" checked={polling} onChange={setPolling}/> 每 10 秒刷新</label>}</>}
    </div></Card>
    {readOnly&&<div className="ops-guest-inline"><i className="ops-guest-inline-dot" aria-hidden="true"/><span>访客模式可查看脱敏演示日志样本。</span></div>}
    {!incident&&!readOnly&&site&&!canRead&&<Alert type="warning" title="站点 Agent 离线，实时日志不可用"/>}
    {snapshotLog?.reason&&<Alert type="info" title={snapshotLog.reason}/>}
    {!incident&&sitesLoaded&&requestedSite!==null&&!site&&<Alert type="warning" title="该站点不可用，请重新选择站点"/>}
    {error&&<Alert type="error" title={error}/>}
    <Card title="脱敏日志终端" extra={<Space size={8}>
      <Tag className="mono">{filtered.length} 行 · 已脱敏</Tag>
      {!!excerpt&&<>
        <Button size="small" icon={<CopyOutlined/>} onClick={()=>void copyText(excerpt).then(()=>message.success('已复制日志')).catch(e=>message.error(e.message))}>复制</Button>
        <Button size="small" type="primary" icon={<RobotOutlined/>} onClick={()=>open({siteId:snapshot?.site_id||site?.id,telemetry:true,
          incidentId:incident||undefined,snapshotId:incident||undefined,
          question:'请根据所选日志判断目前可确认的异常和下一步只读检查。',evidence:incident?undefined:excerpt.slice(-7500)})}>交给助手诊断</Button>
      </>}
    </Space>}>
      <div className="operations-filters">
        <Input aria-label="搜索日志" placeholder="查找关键字或状态码" maxLength={100} allowClear value={keyword} onChange={e=>setKeyword(e.target.value)}/>
        <Segmented value={level} options={[...filters]} onChange={setLevel}/>
      </div>
      {filtered.length?<div className="log-stream ops-log-terminal" aria-label="筛选后的日志">{filtered.map(row=><div key={row.index} className={`ops-log-line is-${lineTone(row.text)}`}>
        <span className="mono">L{row.index+1}</span><code>{highlight(row.text)}</code></div>)}</div>:<Empty description={loading?'正在拉取日志':'暂无符合条件的日志'}/>}
    </Card>
  </div>;
}
