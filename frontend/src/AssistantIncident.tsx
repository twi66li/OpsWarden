import { useEffect, useState } from 'react';
import { App, Button, Card, Space, Tag, Typography } from 'antd';
import { Link } from 'react-router-dom';
import { api, post } from './api';
import { useControl } from './controlState';
import { RunbookButton } from './IncidentWorkflow';
import { MANAGED_ACTIONS, managedStateColor, managedStateLabel, type ManagedIncident, type ManagedTicket } from './managedTypes';

export default function AssistantIncident({id, readOnly}: {id: string; readOnly: boolean}) {
  const {modal, message} = App.useApp();
  const readonlyGuard=useControl().global_readonly;
  const [incident, setIncident] = useState<ManagedIncident>();
  const [error, setError] = useState('');
  useEffect(()=>{
    const controller=new AbortController();
    const refresh=()=>api<ManagedIncident>(`/api/managed/incidents/${id}`, {signal:controller.signal})
      .then(result=>{if(!controller.signal.aborted){setIncident(result);setError('');}})
      .catch(error=>{if(!controller.signal.aborted)setError(error.message);});
    setIncident(undefined);void refresh();
    const timer=window.setInterval(refresh,5000);
    return ()=>{controller.abort();window.clearInterval(timer);};
  },[id]);
  const ticket=incident?.ticket;
  async function decide(approved:boolean) {
    if(!ticket)return;
    try {
      const result=await post<ManagedTicket>(`/api/managed/approvals/${ticket.id}/decision`, {approved});
      setIncident(previous=>previous?{...previous,ticket:result}:previous);
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
    } catch(error) {message.error((error as Error).message);}
  }
  if(error)return <p role="alert">{error}</p>;
  if(!incident)return null;
  const locked=readOnly||!!incident.demo;
  return <Card size="small" title={incident.site_name} extra={<Link to={`/managed?incident=${id}`}>告警详情</Link>}>
    <p>{incident.report?.summary || incident.classification}</p>
    {ticket&&<>
      <Space wrap><Tag color={managedStateColor(ticket.status)}>{managedStateLabel(ticket.status)}</Tag>{MANAGED_ACTIONS[ticket.action] || ticket.action}</Space>
      <div className="assistant-state-hash"><Typography.Text code>{ticket.expected_state_hash}</Typography.Text></div>
      {ticket.status==='pending'&&<Space wrap>
        {readonlyGuard&&<Tag color="gold">全局只读急停</Tag>}
        <Button type="primary" disabled={locked||readonlyGuard} onClick={()=>modal.confirm({title:'批准此修复动作？',okText:'确认批准',onOk:()=>decide(true)})}>批准修复</Button>
        <Button disabled={locked} onClick={()=>void decide(false)}>拒绝</Button>
      </Space>}
      {!!ticket.result?.trace?.length&&<details><summary>查看复测与回滚轨迹</summary><pre className="evidence-lines">{JSON.stringify(ticket.result.trace,null,2)}</pre></details>}
    </>}
    {incident.status==='resolved'&&<RunbookButton id={id} readOnly={locked} sop/>}
  </Card>;
}
