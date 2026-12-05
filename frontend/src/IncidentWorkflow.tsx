import { useEffect, useState } from 'react';
import { Alert, App, Button, Card, Empty, Input, Modal, Space, Tag } from 'antd';
import { Link } from 'react-router-dom';
import { api, formatTime, post } from './api';
import { useAssistant } from './assistantContext';
import type { IncidentSnapshot, ManagedIncident } from './managedTypes';

const phases:Record<string,string>={initial:'首次告警',analysis:'研判更新',recovery:'恢复通知',outcome:'处置结果'};
const states:Record<string,string>={pending:'待发送',sending:'发送中',sent:'SMTP 已接收',retry:'等待重试',
  failed:'发送失败',skipped:'未配置',unknown:'送达待核实'};
const retryable=['failed','skipped','unknown'];
const sources:Record<string,string>={nginx_access:'Nginx 访问日志',nginx_error:'Nginx 错误日志'};

export function RunbookButton({id,readOnly,sop=false}:{id:string;readOnly:boolean;sop?:boolean}) {
  const {message}=App.useApp();
  const [draft,setDraft]=useState<{title:string;markdown:string}>();
  const [busy,setBusy]=useState('');
  const [published,setPublished]=useState(false);
  const root=`/api/managed/incidents/${id}/runbook`;
  async function editDraft() {
    setBusy('draft');
    try{setDraft(await api(root));}
    catch(error){message.error((error as Error).message);}
    finally{setBusy('');}
  }
  async function publish() {
    if(!draft)return;
    setBusy('publish');
    try{
      await post(root,draft);
      setDraft(undefined);setPublished(true);message.success('手册版本已提交入库并绑定本站点');
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
    } catch(error){message.error((error as Error).message);}
    finally{setBusy('');}
  }
  return <>
    <Button disabled={readOnly} loading={busy==='draft'} onClick={()=>void editDraft()}>{sop?'生成 SOP 并入库':'生成 Runbook 草稿'}</Button>
    {published&&<Link to="/knowledge?tab=private">查看入库进度</Link>}
    <Modal title="编辑 Runbook 草稿" open={!!draft} onCancel={()=>setDraft(undefined)} onOk={()=>void publish()}
      okText="确认发布" confirmLoading={busy==='publish'} okButtonProps={{disabled:readOnly||!draft?.title.trim()||!draft?.markdown.trim()}}>
      {draft&&<div className="page-stack"><label>手册标题<Input aria-label="手册标题" value={draft.title} maxLength={200}
        onChange={event=>setDraft({...draft,title:event.target.value})}/></label>
        <label>Markdown 正文<Input.TextArea aria-label="手册正文" rows={10} maxLength={16000}
          value={draft.markdown} onChange={event=>setDraft({...draft,markdown:event.target.value})}/></label></div>}
    </Modal>
  </>;
}

export default function IncidentWorkflow({incident,readOnly}:{incident:ManagedIncident;readOnly:boolean}) {
  const {message,modal}=App.useApp(),{open}=useAssistant();
  const [snapshot,setSnapshot]=useState<IncidentSnapshot>();
  const [snapshotError,setSnapshotError]=useState('');
  const [busy,setBusy]=useState('');
  const root=`/api/managed/incidents/${incident.id}`;
  const link=`site=${encodeURIComponent(incident.site_id)}&incident=${encodeURIComponent(incident.id)}`;
  useEffect(()=>{
    if(!incident.snapshot_available)return;
    const controller=new AbortController();
    void api<IncidentSnapshot>(root+'/snapshot',{signal:controller.signal}).then(setSnapshot).catch(error=>{
      if(!controller.signal.aborted)setSnapshotError(error.message);
    });
    return ()=>controller.abort();
  },[root,incident.snapshot_available]);

  async function resend(phase:string) {
    setBusy(phase);
    try{await post(root+`/notifications/${phase}/retry`);message.success('已加入通知队列');}
    catch(error){message.error((error as Error).message);}
    finally{setBusy('');}
  }
  return <div className="page-stack">
    <Card title="故障证据快照">
      {snapshotError&&<Alert type="error" title={snapshotError}/>}
      {!snapshot?<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无已固化证据"/>:<div className="page-stack">
        <Space wrap><span>{formatTime(snapshot.from)} 至 {formatTime(snapshot.until)}</span>
          <Tag>{snapshot.probes.length? `${snapshot.probes.length} 条探针样本`:'缺少探针样本'}</Tag></Space>
        {snapshot.rule&&<Alert type="warning" title={(snapshot.rule.path||'主机')+' · 规则命中'}
          description={'实测 '+(snapshot.rule.value??'—')+' · '+snapshot.rule.samples+' 条样本'}/>}
        {snapshot.logs.map(log=><div key={log.source}>
          <Link to={`/observability/logs?${link}&source=${encodeURIComponent(log.source)}`}>{sources[log.source] ?? log.source}</Link>
          {' · '}{log.lines.length} 行{log.reason&&` · ${log.reason}`}
        </div>)}
        <Space wrap><Link to={`/events?${link}`}>查看同窗事件</Link>
          <Button onClick={()=>open({siteId:incident.site_id,incidentId:incident.id,snapshotId:incident.id,
            question:'请根据本次故障快照说明可确认的异常、证据缺口和下一步检查。'})}>用快照提问</Button></Space>
      </div>}
    </Card>
    <Card title="告警通知记录">
      {!incident.notices?.length?<Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={incident.email_sent?'旧记录已发送邮件':'暂无通知记录'}/>:<div className="page-stack">
        {incident.notices.map(row=><Space wrap key={row.phase}>
          <strong>{phases[row.phase.replace(/^webhook_/, '')]||row.phase}{row.phase.startsWith('webhook_')?' · Webhook':''}</strong>
          <Tag color={row.status==='sent'?'green':row.status==='failed'?'red':'default'}>{
            row.phase.startsWith('webhook_') && row.status==='sent'?'Webhook 已接收':states[row.status]||row.status}</Tag>
          <span className="muted">{formatTime(row.updated_at)} · {row.attempts} 次{row.error&&` · ${row.error}`}</span>
          {!readOnly&&retryable.includes(row.status)&&<Button size="small" loading={busy===row.phase} onClick={()=>{
            if(row.status==='unknown'){modal.confirm({title:'重新发送这条通知？',content:'请先核对接收箱。重复发送可能产生两封邮件。',
              onOk:()=>resend(row.phase)});}else void resend(row.phase);
          }}>重试通知</Button>}
        </Space>)}
      </div>}
    </Card>
    {incident.status==='resolved'&&<Card title="复盘手册" extra={<RunbookButton id={incident.id} readOnly={readOnly}/>}>
      <Link to="/knowledge?tab=private">查看私人手册</Link>
    </Card>}
  </div>;
}
