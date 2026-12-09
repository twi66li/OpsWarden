import {useState} from 'react';
import {Button,Select,Tag} from 'antd';
import {formatTime} from './api';
import type {TrendEvidence} from './types';

const labels:Record<string,string>={mem_pct:'内存',cpu_pct:'CPU',elapsed_ms:'探针延迟',disk_pct:'磁盘'};
export default function TrendEvidenceCard({record,retry}:{record:TrendEvidence;retry?:()=>void}){
  const [key,setKey]=useState('mem_pct'),[chosen,setChosen]=useState<string>();
  const metrics=record.series || {}, names=Object.keys(metrics);
  const active=metrics[key]?key:names[0], metric=metrics[active];
  const points=metric?.points||[], unit=active==='elapsed_ms'?' ms':'%';
  const unitValue=(n:number)=>n+unit;
  const index=Math.max(0,points.findIndex(([at])=>at===(chosen||metric?.peak_at)));
  const sample=points[index], probePoints=metrics.elapsed_ms?.points||[];
  const nearby=sample?probePoints.reduce<[string,number]|undefined>((best,row)=>
    !best||Math.abs(Date.parse(row[0])-Date.parse(sample[0]))<Math.abs(Date.parse(best[0])-Date.parse(sample[0]))?row:best,undefined):undefined;
  const start=Date.parse(record.from||''),end=Date.parse(record.until||'');
  const low=Math.min(...points.map(p=>p[1])),high=Math.max(...points.map(p=>p[1]));
  const x=(at:string)=>6+288*(Date.parse(at)-start)/Math.max(1,end-start);
  const y=(n:number)=>high===low?36:65-(n-low)*58/(high-low);
  const limited=metric && end>start && (Date.parse(metric.last_at)-Date.parse(metric.first_at))<.85*(end-start);
  return <section className="trend-evidence" aria-label="回答所用观测">
    <strong>{record.site||'绑定站点'}</strong> · {record.source}
    {record.offline&&<Tag color="orange">节点离线</Tag>}
    {record.from&&record.until&&<div>{formatTime(record.from)} 至 {formatTime(record.until)}</div>}
    {metric?<><div>内存 {metrics.mem_pct?.samples||0} 条 · HTTP 探针 {metrics.elapsed_ms?.samples||0} 条
      {limited&&<Tag color="orange">仅覆盖部分时段</Tag>}{!!metric.gap_starts?.length&&<Tag color="orange">采样有中断</Tag>}</div>
      <details><summary>查看指标曲线与峰值</summary>
        <Select aria-label="查看指标" value={active} onChange={v=>{setKey(v);setChosen(undefined);}}
          options={names.map(value=>({value,label:labels[value]||value}))}/>
        <p>{labels[active]} {unitValue(metric.first)} → {unitValue(metric.last)} · 峰值 {unitValue(metric.peak)}
          {metric.peak_at&&<Button type="link" onClick={()=>setChosen(metric.peak_at)}>查看峰值</Button>}</p>
        {!!points.length&&<><svg viewBox="0 0 300 72" style={{display:'block',width:'100%',maxWidth:520}} role="img"
          aria-label={(labels[active]||active)+'观测趋势，横轴为采集时间'}>
          <path fill="none" stroke="currentColor" strokeWidth="1.6" d={points.map(([at,v],i)=>
            (i===0||metric.gap_starts?.includes(at)?'M':'L')+x(at)+' '+y(v)).join(' ')}/>
          <circle cx={x(sample[0])} cy={y(sample[1])} r="3" fill="currentColor"/></svg>
          <input style={{width:'100%',maxWidth:520}} type="range" aria-label="选择采样时刻" min={0} max={points.length-1}
            value={index} onChange={e=>setChosen(points[Number(e.target.value)][0])}/>
          <div>{formatTime(sample[0])} · {labels[active]} {unitValue(sample[1])}</div>
          {active!=='elapsed_ms'&&<small>{nearby&&Math.abs(Date.parse(nearby[0])-Date.parse(sample[0]))<=300000?
            '邻近探针 '+formatTime(nearby[0])+' · '+nearby[1]+' ms':'该采样前后五分钟无可对照探针'}</small>}</>}
        <p>实收 {metric.samples} 条 · {formatTime(metric.first_at)} 至 {formatTime(metric.last_at)}
          {!!metric.gap_starts?.length&&' · 中间有 '+metric.gap_starts.length+' 段采样中断'}</p>
        {active==='mem_pct'&&<p>这是主机总体占用率。定位内存泄漏还需同一进程的 RSS 或堆内存趋势。</p>}
      </details></>:<p>{record.reason||'该窗口没有采样，请检查心跳与定时探针。'}</p>}
    {retry&&<Button size="small" onClick={retry}>仅重新解读已有采样</Button>}
  </section>;
}
