import {useEffect,useState} from 'react';
import {Alert,Button,Card,Space,Spin,Table,Timeline} from 'antd';
import {Link} from 'react-router-dom';
import {api,formatTime} from './api';

type Metric = {samples:number;first:number;last:number;peak:number;largest_step:number|null};
type Point = {at:string;cpu_pct?:number;mem_pct?:number;disk_pct?:number;elapsed_ms?:number};
type RecordedException = {status:string;action:string;opened:string;path:string;trace:{
  phase:string;probe?:{status:number};samples?:{status:number}[];containers_healthy?:boolean;restored?:boolean}[]};
type RecordData = {
  exceptions?:RecordedException[];
  source:string;trend:{from:string;until:string;series:Record<string,Metric>};
  observations:{host:Point[];probes:Point[]};
  incident:{opened:string;approved:string;executed:string;retested:string;resolved:string;path:string;
    samples:number;log_samples:number;error_percent:number;
    requests:{at:string;status:number;elapsed_ms:number;upstream_ms:number}[];before:number;action:string;target:string;after:number[];containers_healthy:boolean};
};
const metrics:Record<string,string>={cpu_pct:'CPU（%）',mem_pct:'内存（%）',disk_pct:'磁盘（%）',elapsed_ms:'探针延迟（ms）'};

export default function DockerReplay({guest}:{guest:boolean}) {
  const [choice,setChoice]=useState<'review'|'approved'|'paused'>('review');
  const [record,setRecord]=useState<RecordData>(),[error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    api<RecordData>('/api/managed/demo-replay',{signal:controller.signal}).then(setRecord)
      .catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[]);
  if(error)return <Alert type="error" title={error}/>;
  if(!record)return <Spin/>;
  const {incident:r,trend,observations}=record;
  const steps=[
    [r.opened,'发现异常',r.path+' 的 '+r.samples+' 次请求全部返回 '+r.before+'，快照保留 '+r.log_samples+' 条访问日志。'],
    [r.approved,'人工批准','维护者批准 '+r.action+'，授权目标为 '+r.target+'。'],
    [r.executed,'执行处置','节点核对现场状态和授权范围后，重启目标容器。'],
    [r.retested,'外部复测','连续两次 HTTP 状态为 '+r.after.join('、')+'；容器核验'+(r.containers_healthy?'正常。':'异常。')],
    [r.resolved,'告警恢复','监控关闭该告警，维护者仍可继续复盘根因。'],
  ];
  const points=[...observations.host,...observations.probes].sort((a,b)=>a.at.localeCompare(b.at));
  return <div className="page-stack"><Card title="订单接口 503 · 受控修复回放">
    <p>{record.source}实际运行记录 · {formatTime(r.opened)}。这里回看已完成的操作。</p>
    <p>待批准动作：{r.action} · 目标 {r.target}。重启期间该容器会短暂中断服务；复测目标是 {r.path}。</p>
    <Space wrap>{choice==='approved'?<Button onClick={()=>setChoice('review')}>重新体验</Button>:<>
      <Button type="primary" onClick={()=>setChoice('approved')}>模拟批准并查看结果</Button>
      <Button disabled={choice==='paused'} onClick={()=>setChoice('paused')}>暂不批准</Button></>}</Space>
    {choice==='paused'&&<Alert type="info" title="模拟已暂停，未下发任何动作。可以继续核对证据。"/>}
    <Timeline items={(choice==='approved'?steps:steps.slice(0,1)).map(([at,title,body])=>({content:<><strong>{title}</strong> · {formatTime(at)}<p>{body}</p></>}))}/>
    <details><summary>查看 {r.log_samples} 条订单请求证据</summary>
      <ol>{r.requests.map((row,index)=><li key={index}><time>{formatTime(row.at)}</time>
        {' · GET '+r.path+' · HTTP '+row.status+' · 总耗时 '+row.elapsed_ms+' ms · 上游 '+row.upstream_ms+' ms'}</li>)}</ol>
    </details>
  </Card>{!!record.exceptions?.length&&<Card title="处置中止与复测失败">
    {record.exceptions.map(item=><details key={item.status}><summary>{item.status==='stale'?'现场已变化，方案失效':'容器正常，业务复测失败并回滚'} · {formatTime(item.opened)}</summary>
      <p>{item.action} · {item.path}</p><ol>{item.trace.map(step=><li key={step.phase}>{({
        precheck:'执行前复查 HTTP '+step.probe?.status,
        stale:'现场已变化，原审批失效，未执行。需要重新核对故障。',
        execution:'节点已执行授权动作。',
        retest:'业务探针 '+step.samples?.map(p=>p.status).join('、')+'；容器'+(step.containers_healthy?'正常':'异常')+'。',
        rollback:step.restored?'已恢复变更前的配置快照，业务恢复情况仍需重新核对。':'回滚结果待核对。',
      } as Record<string,string>)[step.phase]}</li>)}</ol></details>)}
  </Card>}<Card title="同一靶站的两小时观测">
    <p>{formatTime(trend.from)} 至 {formatTime(trend.until)}。主机指标来自 Docker 节点，探针来自定时 HTTP 检查。</p>
    <Table size="small" pagination={false} rowKey="name" scroll={{x:440}}
      dataSource={Object.entries(trend.series).map(([key,m])=>({...m,name:metrics[key]||key}))}
      columns={[{title:'指标',dataIndex:'name'},{title:'样本',dataIndex:'samples'},{title:'起点',dataIndex:'first'},
        {title:'终点',dataIndex:'last'},{title:'峰值',dataIndex:'peak'}]}/>
    <details><summary>查看采样明细（{points.length} 条）</summary><Table size="small" rowKey={p=>p.at+(p.mem_pct!==undefined?'host':'probe')}
      pagination={{pageSize:8,showSizeChanger:false}} dataSource={points} columns={[
        {title:'采集时间',render:(_,p)=>formatTime(p.at)},
        {title:'观测值',render:(_,p)=>Object.entries(metrics).filter(([key])=>p[key as keyof Point]!==undefined)
          .map(([key,label])=>label+' '+p[key as keyof Point]).join(' · ')}]}/></details>
    {guest&&<p><Link to="/aiops/chat?site=visitor-demo-docker-replay">用助手分析这次采样</Link></p>}
  </Card></div>;
}
