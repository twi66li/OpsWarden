import { Button, Card, Empty, Progress, Space, Tag } from 'antd';
import { ArrowRightOutlined, CheckCircleOutlined, CloudServerOutlined, HeartOutlined, WarningOutlined } from '@ant-design/icons';
import type { ReactNode } from 'react';
import { formatTime } from './api';
import type { ManagedHttpStats, ManagedIncident, ManagedNode } from './managedTypes';
import type { ProbePoint } from './types';

export type FleetSite = {id:string; name:string; history:ProbePoint[]; node?:ManagedNode; http?:ManagedHttpStats};

function state(point:ProbePoint) {
  return point.state==='normal'?'normal':point.state==='abnormal'||point.timed_out?'abnormal':'unknown';
}

export default function SiteFleet({sites, incidents, onDetail, priority}: {
  sites:FleetSite[]; incidents:ManagedIncident[]; onDetail:(siteId:string)=>void; priority?:ReactNode;
}) {
  const active = new Set(incidents.filter(item=>['open','awaiting_approval'].includes(item.status)).map(item=>item.site_id));
  const rows = sites.map(site=>{
    const history=site.history.slice(-32), latest=history.at(-1);
    const usable=history.map(state).filter(value=>value!=='unknown');
    const uptime=usable.length?usable.filter(value=>value==='normal').length/usable.length*100:null;
    const abnormal=active.has(site.id) || !!(site.node?.provisioned&&!site.node.online) || (!!latest&&state(latest)==='abnormal');
    const factors=[uptime, site.node?.provisioned?(site.node.online?100:0):null, abnormal?0:100].filter((value):value is number=>value!==null);
    const score=uptime===null&&!site.node?.provisioned&&!abnormal?null:Math.round(factors.reduce((sum,value)=>sum+value,0)/factors.length);
    return {...site,history,uptime,abnormal,score,healthy:!abnormal&&!!latest&&state(latest)==='normal'};
  });
  const agentCount=rows.filter(site=>site.node?.provisioned).length;
  const online=rows.filter(site=>site.node?.online).length;
  const known=rows.flatMap(site=>site.score===null?[]:[site.score]);
  const percent=(value:number|null)=>value===null?'—':`${value.toFixed(1)}%`;

  return <>
    <section className="fleet-kpis" aria-label="站点关键指标">
      {[
        ['健康站点',rows.filter(row=>row.healthy).length,<CheckCircleOutlined/>],
        ['异常站点',rows.filter(row=>row.abnormal).length,<WarningOutlined/>],
        ['Agent 在线率',agentCount?percent(online/agentCount*100):'—',<CloudServerOutlined/>],
        ['综合运行健康度',known.length?Math.round(known.reduce((sum,value)=>sum+value,0)/known.length):'—',<HeartOutlined/>],
      ].map(([label,value,icon],index)=><Card key={index} className={`fleet-kpi fleet-kpi-${index}`}><span className="fleet-kpi-icon">{icon}</span><span>{label}</span><strong>{value}</strong></Card>)}
    </section>
    {priority}
    {!!rows.length&&<Card title="站点 SLA 脉冲" extra={<Tag>近 32 个样本</Tag>}>
      <div className="sla-list" aria-label="站点 SLA 脉冲条">
        {rows.map(row=><div className="sla-row" key={row.id}>
          <button type="button" onClick={()=>onDetail(row.id)}>{row.name}</button>
          <div className="sla-pulses" aria-label={`${row.name}探针样本`}>
            {row.history.length?row.history.map((point,index)=><span key={index} className={`sla-pulse is-${state(point)}`}
              title={`${formatTime(point.collected_at)} · ${point.http_status ?? point.state}`}/>):<span className="muted">待采样</span>}
          </div>
          <Space wrap size={6}><strong>{percent(row.uptime)}</strong><Tag>目标 99.9%</Tag></Space>
        </div>)}
      </div>
    </Card>}
    <section className="fleet-sites" aria-label="站点健康态势">
      {rows.map(row=>{
        const containers=row.node?.containers, slow=row.http?.slow_routes?.[0];
        return <Card key={row.id} title={row.name} extra={<Tag color={row.abnormal?'red':row.healthy?'green':'default'}>
          {row.abnormal?'异常':row.healthy?'正常':'待采样'}</Tag>}>
          <div className="fleet-site-score"><div><span>可用率</span><strong>{percent(row.uptime)}</strong></div><div><span>健康分</span><strong>{row.score??'—'}</strong></div></div>
          <div className="fleet-gauges">{Object.entries({CPU:row.node?.metrics?.cpu_pct,内存:row.node?.metrics?.mem_pct,磁盘:row.node?.metrics?.disk_pct}).map(([label,value])=>
            <div key={label}><span>{label}</span>{value===undefined||!row.node?.online?<span>—</span>:<Progress size="small" percent={value} showInfo={false}/>}<span>{row.node?.online&&value!==undefined?percent(value):''}</span></div>)}</div>
          <div className="fleet-site-foot"><span>运行容器 {containers?.length ? `${containers.filter(item=>item.status==='running').length}/${containers.length}`:'—'}</span>
            <span>最慢 P95 {slow?`${slow.p95_seconds.toFixed(3)} 秒`:'—'}</span></div>
          <Button type="link" icon={<ArrowRightOutlined/>} onClick={()=>onDetail(row.id)}>下钻 {row.name}</Button>
        </Card>;
      })}
    </section>
    {!rows.length&&<Empty description="暂无站点"/>}
  </>;
}
