import { useEffect, useState } from 'react';
import { Alert, Button, Card, Descriptions, Progress, Space, Tag } from 'antd';
import { KeyOutlined, SettingOutlined } from '@ant-design/icons';
import { api, formatTime } from './api';
import { TenantCredentialsModal } from './ManagedCredentialsModal';
import { MANAGED_ACTIONS } from './managedTypes';
import PageHero from './PageHero';

type Quota = {used:number;limit:number};
type Configuration = {platform_model:string;model:string;source:'platform'|'tenant';budget_limit:number;
  usage:{chats:Quota;tokens:Quota;resets_at:string}};
const tools=['get_host_metrics','list_containers','tail_log','inspect_site_topology','query_nginx_slow_summary'];

export default function AIOpsConfig({readOnly}:{readOnly:boolean}) {
  const [open,setOpen]=useState(false),[config,setConfig]=useState<Configuration>(),[error,setError]=useState('');
  useEffect(()=>{
    if(open)return;
    const controller=new AbortController();
    void api<Configuration>('/api/managed/agent-config',{signal:controller.signal}).then(result=>{setConfig(result);setError('');})
      .catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[open]);
  const quotas=[['今日模型额度',config?.usage.tokens],['今日新对话',config?.usage.chats]] as const;
  return <div className="page-stack v21-page">
    <PageHero title="智能体配置" icon={<SettingOutlined/>} description="查看生效模型、租户凭据和节点动作权限。"
      actions={<Button icon={<KeyOutlined/>} type="primary" disabled={readOnly} onClick={()=>setOpen(true)}>租户凭据</Button>}/>
    {readOnly&&<Alert type="info" title="访客只能查看模型额度和节点能力"/>}
    {error&&<Alert type="error" title={error}/>}
    <div className="operations-two-col">
      <Card title="模型与预算" loading={!config&&!error}>
        <Descriptions column={1} items={[
          {key:'model',label:'当前模型',children:config?.model||'—'},
          {key:'source',label:'凭据来源',children:config?.source==='tenant'?'租户自带网关':'平台模型'},
          {key:'platform',label:'平台模型',children:config?.platform_model||'—'},
          {key:'budget',label:'平台账本上限',children:config?.budget_limit?`${config.budget_limit.toLocaleString()} token`:'—'},
        ]}/>
        {quotas.map(([label,quota])=>quota&&<div className="quota-row" key={label}>
          <div><span>{label}</span><strong>{quota.used.toLocaleString()} / {quota.limit.toLocaleString()}</strong></div>
          <Progress percent={Math.min(100,Math.round(quota.used/Math.max(1,quota.limit)*100))} showInfo={false}/>
        </div>)}
        {config?.usage.resets_at&&<p className="muted">日额度重置时间 {formatTime(config.usage.resets_at)}</p>}
      </Card>
      <Card title="节点能力边界">
        <h3>只读工具</h3><Space wrap>{tools.map(tool=><Tag key={tool}>{tool}</Tag>)}</Space>
        <h3>签名审批动作</h3><ul>{Object.values(MANAGED_ACTIONS).map(action=><li key={action}>{action}</li>)}<li>恢复审批关联快照</li></ul>
      </Card>
    </div>
    <TenantCredentialsModal open={open} onClose={()=>setOpen(false)} readOnly={readOnly}/>
  </div>;
}
