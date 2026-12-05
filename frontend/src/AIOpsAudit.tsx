import { useEffect, useState } from 'react';
import { Alert, Button, Card, Descriptions, Drawer, Empty, Segmented, Select, Space, Table, Tag } from 'antd';
import { AuditOutlined } from '@ant-design/icons';
import { Link, useSearchParams } from 'react-router-dom';
import { api, formatTime } from './api';
import { MANAGED_ACTIONS, managedStateColor, managedStateLabel } from './managedTypes';
import PageHero from './PageHero';
import type { Site } from './types';

type Kind='run'|'approval';
type Record = {id:string;kind:Kind;mode:string;status:string;at:string;site_id?:string;site_name?:string;incident_id?:string;
  approver?:string;target?:string;expected_state_hash?:string;tokens?:number;tools?:number;demo?:boolean;trace?:{kind?:string;phase?:string;name?:string;at?:string}[]};
const runStatus: {[key:string]:string}={queued:'排队中',running:'运行中',completed:'已完成',answered:'已回答',failed:'失败',
  cancelled:'已中止',cancel_requested:'正在停止',interrupted:'已中断',budget_refused:'预算拒绝',awaiting_approval:'待审批'};
const phases: {[key:string]:string}={precheck:'现场重检',execution:'执行',retest:'复测',rollback:'回滚',stale:'拦截过期工单',
  phase:'处理阶段',tool:'工具调用',model_call:'模型调用',agent_end:'运行结束',error:'执行异常'};
const stateLabel=(kind:Kind,state:string)=>kind==='run'?(runStatus[state]||state):managedStateLabel(state);

export default function AIOpsAudit() {
  const [url,setUrl]=useSearchParams();
  const kind=url.get('kind')==='approval'?'approval':'run';
  const [sites,setSites]=useState<Site[]>([]),[site,setSite]=useState<string>(),[status,setStatus]=useState<string>();
  const [page,setPage]=useState(1),[rows,setRows]=useState<Record[]>([]),[total,setTotal]=useState(0),[loading,setLoading]=useState(true);
  const [selected,setSelected]=useState<string>(),[detail,setDetail]=useState<Record>(),[error,setError]=useState(''),[detailError,setDetailError]=useState('');
  useEffect(()=>{const controller=new AbortController();void api<Site[]>('/api/support/sites',{signal:controller.signal}).then(setSites).catch(()=>{});return ()=>controller.abort();},[]);
  useEffect(()=>{
    const controller=new AbortController(),params=new URLSearchParams({kind,page:String(page),page_size:'20'});
    if(site)params.set('site_id',site);if(status)params.set('status',status);
    setLoading(true);setError('');
    void api<{items:Record[];total:number}>('/api/managed/audit?'+params,{signal:controller.signal})
      .then(result=>{setRows(result.items);setTotal(result.total);}).catch(e=>{if(!controller.signal.aborted)setError(e.message);})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>controller.abort();
  },[kind,page,site,status]);
  useEffect(()=>{
    setDetail(undefined);setDetailError('');if(!selected)return;
    const controller=new AbortController();
    void api<Record>(`/api/managed/audit/${kind}/${selected}`,{signal:controller.signal}).then(setDetail)
      .catch(e=>{if(!controller.signal.aborted)setDetailError(e.message);});
    return ()=>controller.abort();
  },[kind,selected]);
  const statusOptions=(kind==='run'?Object.keys(runStatus):['pending','queued','running','succeeded','stale','rolled_back','failed','rejected','uncertain']);
  return <div className="page-stack v21-page">
    <PageHero title="智能体审计" icon={<AuditOutlined/>} description="查阅运行、审批和故障处置轨迹。"/>
    <Card size="small"><div className="operations-filters">
      <Segmented<Kind> value={kind} options={[{label:'智能体运行',value:'run'},{label:'自愈审批',value:'approval'}]}
        onChange={value=>{setSelected(undefined);setStatus(undefined);setPage(1);setUrl({kind:value});}}/>
      <Select aria-label="审计站点" allowClear placeholder="全部站点" value={site} onChange={value=>{setSite(value);setPage(1);}}
        options={sites.map(item=>({value:item.id,label:item.name}))}/>
      <Select aria-label="审计状态" allowClear placeholder="全部状态" value={status} onChange={value=>{setStatus(value);setPage(1);}}
        options={statusOptions.map(value=>({value,label:stateLabel(kind,value)}))}/>
    </div></Card>
    {error&&<Alert type="error" title={error}/>}
    <Card>
      <Table<Record> size="small" rowKey="id" loading={loading} dataSource={rows} scroll={{x:650}}
        locale={{emptyText:'暂无记录'}} pagination={{current:page,pageSize:20,total,onChange:setPage,showSizeChanger:false}}
        columns={[
          {title:'时间',dataIndex:'at',render:(value:string)=><span className="mono">{formatTime(value)}</span>},
          {title:kind==='run'?'模式':'动作',dataIndex:'mode',render:value=>MANAGED_ACTIONS[value]||({site_assist:'站点实时排查',chat:'助手对话',diagnose:'故障诊断'} as {[key:string]:string})[value]||value},
          {title:'状态',render:(_,row)=><Space size={4} wrap><Tag color={managedStateColor(row.status)}>{stateLabel(row.kind,row.status)}</Tag>
            {row.demo&&<Tag color="cyan">演示</Tag>}</Space>},
          ...(kind==='run'?[{title:'工具 / Token',render:(_:unknown,row:Record)=><span className="mono">{row.tools??0} 次 · {row.tokens?.toLocaleString()??'—'} tok</span>}]
            :[{title:'站点 / 审批人',render:(_:unknown,row:Record)=>`${row.site_name||'—'} / ${row.approver||'—'}`}]),
          {title:'详情',render:(_,row)=><Button type="link" size="small" onClick={()=>setSelected(row.id)}>查看轨迹</Button>},
        ]}/>
    </Card>
    <Drawer title="审计轨迹" size="large" open={!!selected} onClose={()=>setSelected(undefined)} loading={!!selected&&!detail&&!detailError}>
      {detailError&&<Alert type="error" title={detailError}/>}
      {detail&&<div className="page-stack">
        {detail.demo&&<Tag color="cyan">演示轨迹 · 只读</Tag>}
        <Descriptions column={1} items={[
          {key:'time',label:'时间',children:formatTime(detail.at)},
          {key:'state',label:'状态',children:stateLabel(detail.kind,detail.status)},
          ...(detail.kind==='approval'?[{key:'target',label:'执行目标',children:detail.target||detail.site_name||'—'},
            {key:'approver',label:'审批人',children:detail.approver||'—'},
            {key:'hash',label:'现场 Hash',children:<code className="assistant-state-hash">{detail.expected_state_hash}</code>}]:[]),
        ]}/>
        {detail.incident_id&&<Link to={`/managed?incident=${detail.incident_id}`}>查看关联告警</Link>}
        {detail.trace?.length?<ol className="audit-trace">{detail.trace.map((step,index)=><li key={index}>
          <Space wrap><strong>{phases[step.phase||step.kind||'']||step.phase||step.kind}</strong>{step.name&&<Tag>{step.name}</Tag>}
            {step.at&&<span className="muted">{formatTime(step.at)}</span>}</Space>
          <pre className="evidence-lines">{JSON.stringify(step,null,2)}</pre>
        </li>)}</ol>:<Empty description="暂无执行轨迹"/>}
      </div>}
    </Drawer>
  </div>;
}
