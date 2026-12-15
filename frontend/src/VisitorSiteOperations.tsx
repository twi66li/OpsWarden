import { useEffect, useState } from 'react';
import { Alert, Descriptions, InputNumber, Space, Spin, Table, Tag } from 'antd';
import { Link } from 'react-router-dom';
import { api, formatTime } from './api';
import StatusTag from './StatusTag';

type Section = 'history'|'rules'|'skills'|'runs'|'schedules'|'backups'|'metrics'|'collect';
type Sample = { title:string; at:string; status:string; detail:string };
type Demo = {
  rule: { title:string; path:string; metric:string; threshold:number; value:number; samples:number; incident_id:string };
  logs:string[]; last_sample_at:string; retention_days:number;
  metrics:{at:string;cpu:number;memory:number;disk:number}[];
  backups:Sample[]; runs:Sample[];
};
const titles:Record<Section,string> = {
  history:'采集与白名单',collect:'采集与白名单',rules:'站点告警规则',metrics:'主机监控样本',
  backups:'站点备份记录',runs:'运维运行历史',skills:'只读技能记录',schedules:'定时巡检示例',
};

export default function VisitorSiteOperations({siteId,section}:{siteId:string;section:Section}) {
  const [data,setData]=useState<Demo>(),[error,setError]=useState('');
  const [trialThreshold,setTrialThreshold]=useState<number|null>(null);
  useEffect(()=>{
    const controller=new AbortController();
    setData(undefined);setError('');setTrialThreshold(null);
    void api<Demo>(`/api/managed/sites/${encodeURIComponent(siteId)}/demo-operations`,{signal:controller.signal})
      .then(setData).catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[siteId]);
  const rule=data?.rule;
  const metric=rule?.metric || '';
  const unitMatch=/[（(]([^）)]+)[）)]/.exec(metric);
  const unit=unitMatch?` ${unitMatch[1]}`:'';
  return <section className="site-ops-section" aria-label={titles[section]}>
    <div className="site-ops-sec-head">
      <h3>{titles[section]}</h3>
      <StatusTag status="info" label="演示数据 · 只读"/>
    </div>
    {!data&&!error&&<Spin size="small"/>}
    {error&&<Alert type="info" title={error}/>}
    {data&&section==='rules'&&rule&&<Descriptions size="small" column={1} items={[
      {key:'name',label:'关联规则',children:rule.title},
      {key:'path',label:'监控路由',children:<code className="mono">{rule.path}</code>},
      {key:'threshold',label:'触发条件',children:`${metric} ≥ ${rule.threshold}${unit}`},
      {key:'sample',label:'实测峰值',children:`${rule.value}${unit} · 共 ${rule.samples} 条业务样本`},
      {key:'trial',label:'阈值试算',children:<Space wrap><InputNumber aria-label="试算触发阈值" min={1}
        value={trialThreshold??rule.threshold} onChange={setTrialThreshold}/><span>{unit.trim()}</span>
        <StatusTag
          status={rule.value>=(trialThreshold??rule.threshold)?'warn':'ok'}
          label={rule.value>=(trialThreshold??rule.threshold)?'会触发':'未触发'}
        /></Space>},
      {key:'incident',label:'告警记录',children:<Link to={`/managed?incident=${encodeURIComponent(rule.incident_id)}`}>查看关联告警</Link>},
    ]}/>}
    {data&&(section==='history'||section==='collect')&&<Descriptions size="small" column={1} items={[
      {key:'sources',label:'白名单日志源',children:<Space wrap>{data.logs.map(source=><Link key={source}
        to={`/observability/logs?site=${encodeURIComponent(siteId)}&source=${encodeURIComponent(source)}`}><Tag className="mono">{source}</Tag></Link>)}</Space>},
      {key:'sample',label:'最后采集样本',children:<span className="mono">{formatTime(data.last_sample_at)}</span>},
      {key:'retention',label:'采集保留期',children:`${data.retention_days} 天`},
    ]}/>}
    {data&&section==='metrics'&&<Table className="case-table" size="small" rowKey="at" dataSource={data.metrics} pagination={false} scroll={{x:470}} columns={[
      {title:'采集时间',dataIndex:'at',render:(v:string)=><span className="mono">{formatTime(v)}</span>},
      ...([['cpu','CPU'],['memory','内存'],['disk','磁盘']] as const).map(([key,title])=>({title,dataIndex:key,render:(value:number)=><span className="mono">{`${value}%`}</span>})),
    ]}/>}
    {data&&section==='schedules'&&<Descriptions size="small" column={1} items={[
      {key:'plan',label:'示例计划',children:'每日 00:00 生成最近一日的巡检报告'},
      {key:'zone',label:'时区',children:'Asia/Shanghai'},
      {key:'scope',label:'巡检范围',children:'HTTP 探针延迟、未恢复告警和采样缺口'},
    ]}/>}
    {data&&['backups','runs','skills'].includes(section)&&<Table<Sample> className="case-table" size="small" rowKey={row=>row.title+row.at}
      dataSource={section==='backups'?data.backups:section==='skills'?data.runs.slice(0,1):data.runs}
      pagination={false} scroll={{x:620}} columns={[
        {title:'时间',dataIndex:'at',render:(v:string)=><span className="mono">{formatTime(v)}</span>},
        {title:'任务',dataIndex:'title'},
        {title:'状态',dataIndex:'status',render:value=><StatusTag status={value==='待复核'?'warn':'ok'} label={value}/>},
        {title:'明细',dataIndex:'detail'},
      ]}/>}
  </section>;
}
