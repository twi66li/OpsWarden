import { useEffect, useState } from 'react';
import { Alert, App, Button, Empty, Input, Select, Space } from 'antd';
import { Link } from 'react-router-dom';
import { api, formatTime, post } from './api';
import StatusTag, { SeverityTag } from './StatusTag';

type Check={status:string;detail:string;at?:string};
type Preview={site_name:string;title:string;severity:string;status:string;format:string;endpoint:string;action:string;case_id?:string};
const overall:Record<string,string>={heartbeat:'节点连接',host_samples:'主机采样',probe_samples:'定时探针采样',probe:'即时 HTTP 检查',nginx_access:'Nginx 访问日志',
  nginx_error:'Nginx 错误日志',smtp:'SMTP 通知'};
const statusLabels:Record<string,string>={ok:'通过',failed:'失败',unavailable:'暂不可用',unconfigured:'未配置',configured:'已配置'};
const actions:Record<string,string>={create:'将新建问题',merge:'将归并到已有问题',recover:'将恢复已有问题',no_active_case:'无活跃问题可恢复'};
const sample=JSON.stringify({title:'网关返回 502',name:'gateway-502',status:'firing',severity:'P1',endpoint:'/health'},null,2);

export function SiteCheckup({siteId,readOnly}:{siteId:string;readOnly:boolean}) {
  const {message}=App.useApp(),root=`/api/managed/sites/${siteId}`;
  const [checks,setChecks]=useState<Record<string,Check>>({});
  const [busy,setBusy]=useState('');
  const [payload,setPayload]=useState('');
  const [preview,setPreview]=useState<Preview>();
  async function checkSite() {
    setBusy('checks');
    try{setChecks(await post(root+'/checkup'));}
    catch(error){message.error((error as Error).message);}
    finally{setBusy('');}
  }
  async function sendTest() {
    setBusy('mail');
    try{
      const result=await post<Check>(root+'/test-notification');
      setChecks(previous=>({...previous,smtp:result}));
    }catch(error){setChecks(previous=>({...previous,smtp:{status:'failed',detail:(error as Error).message}}));}
    finally{setBusy('');}
  }
  async function previewAlert() {
    setBusy('webhook');setPreview(undefined);
    try{
      let body;
      try{body=JSON.parse(payload);}catch{throw new Error('请输入合法的 JSON');}
      setPreview(await post(root+'/webhook-preview',body));
    }catch(error){message.error((error as Error).message);}
    finally{setBusy('');}
  }
  if (readOnly) {
    const demoChecks: Record<string, Check> = {
      heartbeat: { status: 'ok', detail: '演示节点采样正常，已同步容器与主机水位' },
      host_samples: { status: 'ok', detail: '近两小时主机指标序列完整，支持 2×2 折线图观测' },
      probe_samples: { status: 'ok', detail: '近 32 次 HTTP 探针序列已采集，SLA 脉冲就绪' },
      probe: { status: 'ok', detail: '入口健康检查已配置，支持异常聚合与复测' },
      nginx_access: { status: 'ok', detail: '白名单 nginx_access 脱敏演示日志可查，已提取 P95 慢请求' },
      nginx_error: { status: 'ok', detail: '白名单 nginx_error 脱敏演示日志可查' },
      smtp: { status: 'configured', detail: '支持告警邮件与审批通知（访客模式下禁发测试邮件）' },
    };
    return (
      <div className="page-stack">
        <section className="site-ops-section" aria-label="站点接入自检报告">
          <div className="site-ops-sec-head">
            <h3>站点接入自检报告</h3>
            <StatusTag status="info" label="演示数据 · 只读" />
          </div>
          <div className="site-ops-check-list">
            {Object.entries(overall).map(([key, label]) => (
              <div className="site-ops-check-row" key={key}>
                <strong>{label}</strong>
                <StatusTag
                  status={demoChecks[key]?.status === 'ok' ? 'ok' : 'info'}
                  label={statusLabels[demoChecks[key]?.status] || '已就绪'}
                />
                <span>{demoChecks[key]?.detail}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    );
  }
  return <div className="page-stack">
    <section className="site-ops-section" aria-label="站点接入检查">
      <div className="site-ops-sec-head">
        <h3>站点接入检查</h3>
        <Button loading={busy==='checks'} disabled={!!busy} onClick={()=>void checkSite()}>开始检查</Button>
      </div>
      <div className="site-ops-check-list">
        {Object.entries(overall).map(([key,label])=><div className="site-ops-check-row" key={key}>
          <strong>{label}</strong>
          <StatusTag
            status={checks[key]?.status==='ok'?'ok':checks[key]?.status==='failed'?'err':'closed'}
            label={statusLabels[checks[key]?.status]||'待检查'}
          />
          {checks[key]?.detail&&<span>{checks[key].detail}</span>}
          {checks[key]?.at&&<small className="site-ops-meta-text mono">{formatTime(checks[key].at!)}</small>}
        </div>)}
      </div>
      <div className="site-ops-toolbar">
        <Button disabled={!!busy} loading={busy==='mail'} onClick={()=>void sendTest()}>
          发送测试邮件
        </Button>
      </div>
    </section>
    <section className="site-ops-section" aria-label="Webhook 样例预览">
      <div className="site-ops-sec-head"><h3>Webhook 样例预览</h3></div>
      <div className="page-stack">
        <Input.TextArea aria-label="样例告警 JSON" value={payload} rows={6} maxLength={50000}
          placeholder="粘贴 Alertmanager、Uptime Kuma 或通用 JSON" onChange={event=>{setPayload(event.target.value);setPreview(undefined);}}/>
        <Space wrap><Button onClick={()=>{setPayload(sample);setPreview(undefined);}}>填入 502 样例</Button>
          <Button type="primary" disabled={!payload.trim()||!!busy} loading={busy==='webhook'} onClick={()=>void previewAlert()}>预览归并</Button></Space>
        {preview&&<Alert type="info" title={preview.title} description={<Space wrap>
          <SeverityTag value={preview.severity}/><span>{preview.site_name}</span><span>{preview.format}</span>
          <span>{preview.endpoint||'站点级'}</span><span>{preview.status==='resolved'?'恢复':'触发'}</span>
          <strong>{actions[preview.action]}</strong>
          {preview.case_id&&<Link to={`/issues/${preview.case_id}`}>查看关联问题</Link>}
        </Space>}/>}
      </div>
    </section>
  </div>;
}

type Period='off'|'daily'|'weekly';
type Fault={id:string;kind:string;severity:string;at:string};
type Report={
  id:string;period:'daily'|'weekly';scope?:'incident';from:string;until:string;p95_ms:number|null;previous_p95_ms:number|null;demo?:boolean;
  samples:number;expected_samples:number;unknown:number;agent_missing:number;new_count:number;open_count:number;
  new_incidents:Fault[];open_incidents:Fault[];
};
const reportNames:Record<Period,string>={off:'关闭定期生成',daily:'日报',weekly:'周报'};
const reportTitle=(report:Report)=>report.scope==='incident'?'故障窗口摘要':reportNames[report.period];
const kinds:Record<string,string>={application:'应用异常',unreachable:'站点与 Agent 失联',agent_offline:'Agent 离线'};

export function SiteReports({siteId,readOnly}:{siteId:string;readOnly:boolean}) {
  const {message}=App.useApp(),root=`/api/managed/sites/${siteId}/reports`;
  const [reports,setReports]=useState<Report[]>([]),[schedule,setSchedule]=useState<Period>('off');
  const [selected,setSelected]=useState<string>(),[busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    void api<{items:Report[];schedule:Period}>(root,{signal:controller.signal}).then(value=>{
      setReports(value.items);setSchedule(value.schedule);
    }).catch(error=>{if(!controller.signal.aborted)setError(error.message);});
    return ()=>controller.abort();
  },[root]);
  const report=reports.find(row=>row.id===selected)||reports[0];
  async function later(period:Period) {
    setBusy(true);
    try{setSchedule((await api<{schedule:Period}>(root+'/schedule',{method:'PUT',body:JSON.stringify({period})})).schedule);}
    catch(error){message.error((error as Error).message);}
    finally{setBusy(false);}
  }
  async function generate(period:'daily'|'weekly') {
    setBusy(true);
    try{
      const next=await post<Report>(root+'/'+period);
      setReports(previous=>[next,...previous.filter(row=>row.id!==next.id)]);
      setSelected(next.id);
    }catch(error){message.error((error as Error).message);}
    finally{setBusy(false);}
  }
  return <div className="page-stack">
    <section className="site-ops-section" aria-label="巡检报告">
      <div className="site-ops-sec-head"><h3>巡检报告</h3></div>
      {error&&<Alert type="error" title={error}/>}
      <Space wrap className="site-ops-toolbar">
        <Select aria-label="定期巡检报告" value={schedule} disabled={readOnly||busy} onChange={value=>void later(value)}
          options={(Object.entries(reportNames) as [Period,string][]).map(([value,label])=>({value,label}))}/>
        <Button disabled={readOnly||busy} onClick={()=>void generate('daily')}>生成日报</Button>
        <Button disabled={readOnly||busy} onClick={()=>void generate('weekly')}>生成周报</Button>
      </Space>
      <p className="muted">{report?.scope==='incident'?'仅汇总故障窗口内留存的探针样本，采样间隔不固定。':'按北京时间生成上一完整周期，日报每日零点，周报每周一零点。手工报告取最近一天或七天。'}</p>
      {!!reports.length&&<Select aria-label="选择巡检报告" value={report?.id} onChange={setSelected}
        options={reports.map(row=>({value:row.id,label:`${reportTitle(row)} · ${formatTime(row.until)}`}))}
        className="site-ops-report-select"/>}
    </section>
    {!report?<Empty description="暂无巡检报告"/>:<section className="site-ops-section" aria-label={reportTitle(report)}>
      <div className="site-ops-sec-head">
        <h3>{reportTitle(report)}</h3>
        {report.demo&&<StatusTag status="info" label="演示数据 · 只读"/>}
      </div>
      <div className="page-stack">
        <span className="site-ops-meta-text mono">{formatTime(report.from)} 至 {formatTime(report.until)}</span>
        <p className="site-ops-report-kpis">
          <span>新发 {report.new_count}</span>
          <span>期末未恢复 {report.open_count}</span>
          <span>实收探针 {report.samples}</span>
        </p>
        <p>HTTP 探针 P95 {report.p95_ms==null?'样本不足':`${report.p95_ms} ms`}{report.scope!=='incident'&&<> · 上一同长度时窗 {report.previous_p95_ms==null?'样本不足':`${report.previous_p95_ms} ms`}</>}</p>
        {report.scope!=='incident'&&<p className="muted">每 5 分钟留存一条采样。预计 {report.expected_samples} 条，探针结果未知 {report.unknown} 条，Agent 未在线 {report.agent_missing} 条。</p>}
        {!report.samples&&<Alert type="info" title="所选周期暂无探针采样，无法判断可用性或延迟"/>}
        {([['新增故障',report.new_incidents],['期末未恢复',report.open_incidents]] as const).map(([title,items])=><section key={title}>
          <h4 className="site-ops-sub-title">{title}</h4>
          {items.length?<ul className="site-ops-fault-list">{items.map(row=><li key={row.id}><Link to={`/managed?incident=${row.id}`}>
            {row.severity} · {kinds[row.kind]||row.kind} · {formatTime(row.at)}
          </Link></li>)}</ul>:<span className="muted">暂无记录</span>}
        </section>)}
      </div>
    </section>}
  </div>;
}
