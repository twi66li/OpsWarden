import { useEffect, useState } from 'react';
import { Alert, Button, Card, Drawer, Empty, Input, Select, Space, Tag } from 'antd';
import { FieldTimeOutlined, RobotOutlined } from '@ant-design/icons';
import { Link, useSearchParams } from 'react-router-dom';
import { api, formatTime, savedAuth } from './api';
import { useAssistant } from './assistantContext';
import PageHero from './PageHero';
import type { Site } from './types';

const lanes = [
  ['site_change','站点变更'], ['probe','外部探针'], ['container','容器与 Agent'], ['webhook','Webhook 告警'], ['remediation','自愈审批'],
] as const;
type EventItem = {id:string;site_id:string;site_name:string;category:string;title:string;at:string;status:string;detail:Record<string,string>;incident_id?:string};
type Window = {items:EventItem[];from:string;until:string};
const results:Record<string,string>={normal:'恢复或正常',abnormal:'异常',unknown:'未知',recorded:'已记录'};

export default function EventCenter() {
  const [params,setParams]=useSearchParams();
  const site=params.get('site')||undefined;
  const incident=params.get('incident');
  const [sites,setSites]=useState<Site[]>([]),[hours,setHours]=useState(savedAuth()?.is_guest?720:24);
  const [outcome,setOutcome]=useState<string>(),[query,setQuery]=useState(''),[focus,setFocus]=useState<string>();
  const [data,setData]=useState<Window>(),[selected,setSelected]=useState<EventItem>(),[error,setError]=useState('');
  const {open}=useAssistant();
  useEffect(()=>{const run=new AbortController();void api<Site[]>('/api/support/sites',{signal:run.signal}).then(setSites).catch(()=>{});return ()=>run.abort();},[]);
  useEffect(()=>{
    const run=new AbortController();const filters=new URLSearchParams({hours:String(hours)});
    if(site)filters.set('site_id',site);if(outcome)filters.set('outcome',outcome);if(query)filters.set('q',query);
    setError('');setData(undefined);setSelected(undefined);
    const endpoint=incident?`/api/managed/incidents/${encodeURIComponent(incident)}/snapshot`:'/api/managed/events?'+filters;
    void api<Window>(endpoint,{signal:run.signal}).then(setData).catch(e=>{if(!run.signal.aborted)setError(e.message);});
    return ()=>run.abort();
  },[site,hours,outcome,query,incident]);
  const start=Date.parse(data?.from||''),end=Date.parse(data?.until||'');
  const items=(data?.items||[]).filter(row=>!incident||
    ((!outcome||row.status===outcome)&&(!query||`${row.title} ${row.site_name} ${JSON.stringify(row.detail)}`.toLowerCase().includes(query.toLowerCase()))));
  function ask(item:EventItem) {
    const notes=items.filter(row=>row.site_id===item.site_id).slice(-30).map(row=>`${row.at} ${row.title} ${row.status}`).join('\n');
    setSelected(undefined);open({siteId:item.site_id,incidentId:incident||item.incident_id,snapshotId:incident||undefined,telemetry:true,
      question:`请分析 ${item.site_name} 在所选时间窗内的事件关联和下一步排查方向。`,evidence:incident?undefined:notes});
  }
  return <div className="page-stack v21-page">
    <PageHero title="事件中心" description="按时间比对站点变更、异常和修复记录。" icon={<FieldTimeOutlined/>}/>
    {incident&&<Alert type="info" title="故障证据快照" action={<Link to={`/managed?incident=${encodeURIComponent(incident)}`}>返回告警</Link>}/>}
    <Card size="small"><div className="operations-filters">
      <Select aria-label="筛选事件站点" value={site} disabled={!!incident} allowClear placeholder="全部站点" onChange={value=>setParams(value?{site:value}:{})}
        options={sites.map(row=>({value:row.id,label:row.name}))}/>
      {!incident&&<Select aria-label="事件时间窗口" value={hours} onChange={setHours} options={[[1,'最近 1 小时'],[24,'最近 24 小时'],[168,'最近 7 天'],[720,'最近 30 天']].map(([value,label])=>({value:Number(value),label}))}/>}
      <Select aria-label="事件结果" allowClear placeholder="全部结果" value={outcome} onChange={setOutcome} options={Object.entries(results).map(([value,label])=>({value,label}))}/>
      <Input.Search aria-label="搜索事件" maxLength={100} allowClear placeholder="搜索事件" onSearch={setQuery}/>
    </div></Card>
    {error&&<Alert type="error" title={error}/>}
    <Card loading={!data&&!error} title="站点事件时间线" extra={<Tag>{items.length} 条事件</Tag>}>
      {!items.length&&<Empty description="所选时间窗暂无事件"/>}
      {data&&!!items.length&&<div className="lane-axis"><span>{formatTime(data.from)}</span><span>{formatTime(data.until)}</span></div>}
      <div className="event-lanes">
        {lanes.map(([key,label])=>{
          const rows=items.filter(item=>item.category===key);
          return <div className={`event-lane ${focus&&focus!==key?'is-muted':''}`} key={key}>
            <button aria-pressed={focus===key} type="button" className="lane-label" onClick={()=>setFocus(focus===key?undefined:key)}>
              {label} <span>{rows.length}</span>
            </button>
            <div className="lane-track">
              {rows.map((item,index)=>{
                const position=3+94*Math.min(1,Math.max(0,(Date.parse(item.at)-start)/(end-start || 1)));
                return <button key={item.id} type="button" className={`lane-point is-${item.status}`} aria-label={`${item.title} · ${item.site_name} · ${formatTime(item.at)}`}
                  title={`${item.title} · ${item.site_name}`} style={{left:`${position}%`,top:8+(index%4)*13}} onClick={()=>setSelected(item)}/>;
              })}
            </div>
          </div>;
        })}
      </div>
      {focus&&<div className="focused-events">{items.filter(item=>item.category===focus).slice().reverse().map(item=><Button type="text" key={item.id} onClick={()=>setSelected(item)}>{item.title} · {item.site_name} · {formatTime(item.at)}</Button>)}</div>}
    </Card>
    <Drawer title="事件详情" open={!!selected} onClose={()=>setSelected(undefined)} size="large">
      {selected&&<Space direction="vertical" size="middle" style={{width:'100%'}}>
        <h2>{selected.title}</h2><span>{selected.site_name} · {formatTime(selected.at)}</span>
        <Tag>{results[selected.status]||selected.status}</Tag>
        {!!Object.keys(selected.detail).length&&<pre className="evidence-lines">{JSON.stringify(selected.detail,null,2)}</pre>}
        <Space wrap><Button icon={<RobotOutlined/>} onClick={()=>ask(selected)}>交给助手分析</Button>
          {selected.incident_id&&<Link to={`/managed?incident=${selected.incident_id}`}>查看告警与审批</Link>}</Space>
      </Space>}
    </Drawer>
  </div>;
}
