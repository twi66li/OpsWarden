import { useEffect, useState } from 'react';
import { Alert, App, Button, Card, Descriptions, Form, Input, InputNumber, Progress, Select, Space, Tag } from 'antd';
import { KeyOutlined, SettingOutlined } from '@ant-design/icons';
import { api, formatTime, post } from './api';
import { TenantCredentialsModal } from './ManagedCredentialsModal';
import { MANAGED_ACTIONS } from './managedTypes';
import PageHero from './PageHero';

type Quota = {used:number;limit:number};
type Configuration = {platform_model:string;model:string;source:'platform'|'tenant';budget_limit:number;
  usage:{chats:Quota;tokens:Quota;resets_at:string}};
const tools=['get_host_metrics','list_containers','tail_log','inspect_site_topology','query_nginx_slow_summary','query_metric_trend'];
const modelRoles=[{value:'primary',label:'Primary · 主推理'},{value:'fallback',label:'Fallback · 备用'},
  {value:'fast',label:'Fast · 手册摘要'}];
type ModelConfig={roles:Record<string,{configured:boolean;model:string|null}>;embedding:string;rerank:string|null};
type ModelCheck={connected:boolean;tool_calling:boolean;latency_ms:number;error?:string};
type TenantSettings={daily_token_limit:number;max_diagnosis_rounds:number};
type Ledger={used:number;actual?:number;unknown?:number;in_flight?:number;recent:{model?:string;status?:string;
  tokens?:number;cached_tokens?:number;run_id:string}[]};
type FormModel={endpoint:string;model:string;api_key:string};

function ModelGovernance({readOnly}:{readOnly:boolean}) {
  const {message}=App.useApp();
  const [roles,setRoles]=useState<ModelConfig>(),[ledger,setLedger]=useState<Ledger>();
  const [role,setRole]=useState('primary'),[result,setResult]=useState<ModelCheck>();
  const [busy,setBusy]=useState(false);
  const [form]=Form.useForm<FormModel>(),[limits]=Form.useForm<TenantSettings>();
  async function load(signal?:AbortSignal) {
    const [models,budget,settings]=await Promise.all([
      api<ModelConfig>('/api/managed/models',{signal}),api<Ledger>('/api/managed/token-ledger',{signal}),
      api<TenantSettings>('/api/managed/settings',{signal}),
    ]);
    if(signal?.aborted)return;
    setRoles(models);setLedger(budget);limits.setFieldsValue(settings);
  }
  useEffect(()=>{
    const controller=new AbortController();
    void load(controller.signal).catch(e=>{if(!controller.signal.aborted)message.error(e.message);});
    return()=>controller.abort();
  },[readOnly,limits,message]);
  async function save(values:FormModel) {
    setBusy(true);
    try {
      await api('/api/managed/credentials/model',{method:'PUT',body:JSON.stringify({...values,role})});
      form.resetFields();setResult(undefined);await load();message.success('模型配置已保存');
    } catch(e){message.error((e as Error).message);}
    finally{setBusy(false);}
  }
  async function selfCheck() {
    setBusy(true);setResult(undefined);
    try {
      const entered=form.getFieldsValue();
      const values=Object.values(entered).some(Boolean)?await form.validateFields():undefined;
      setResult(await post<ModelCheck>('/api/managed/credentials/model/self-check?role='+role,values?{...values,role}:undefined));
      setLedger(await api<Ledger>('/api/managed/token-ledger'));
    }catch(e){if(e instanceof Error)message.error(e.message);}
    finally{setBusy(false);}
  }
  async function saveLimits(values:TenantSettings) {
    try {
      await api('/api/managed/settings',{method:'PUT',body:JSON.stringify(values)});
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
      message.success('推理限额已更新');
    } catch(e){message.error((e as Error).message);}
  }
  return <div className="operations-two-col">
    <Card title="模型角色">
      <Descriptions column={1} items={[
        ...modelRoles.map(row=>({key:row.value,label:row.label,children:roles?.roles[row.value]?.model||'未配置'})),
        {key:'embedding',label:'Embedding',children:roles?.embedding||'—'},
        {key:'rerank',label:'Rerank',children:roles?.rerank||'未启用'},
      ]}/>
      {!readOnly&&<Form form={form} layout="vertical" onFinish={values=>void save(values)}>
        <Form.Item label="模型角色"><Select aria-label="模型角色" options={modelRoles} value={role}
          onChange={value=>{setRole(value);form.resetFields();setResult(undefined);}}/></Form.Item>
        <Form.Item name="endpoint" label="OpenAI 兼容网关" rules={[{required:true}]}><Input placeholder="https://gateway.example.com/v1"/></Form.Item>
        <Form.Item name="model" label="模型名" rules={[{required:true}]}><Input/></Form.Item>
        <Form.Item name="api_key" label="API Key" rules={[{required:true}]}><Input.Password autoComplete="off"/></Form.Item>
        <Space wrap><Button type="primary" htmlType="submit" loading={busy}>保存模型</Button>
          <Button disabled={busy} onClick={()=>void selfCheck()}>连通与工具调用自检</Button></Space>
      </Form>}
      {result&&<Alert className="section-gap" type={result.connected&&result.tool_calling?'success':'warning'}
        title={result.connected?'网关已连通 · '+(result.tool_calling?'支持工具调用':'未返回预期工具调用'):'连通检查失败'}
        description={`${result.latency_ms} ms${result.error?' · '+result.error:''}`}/>}
    </Card>
    <Card title="今日 Token 账本">
      <Descriptions column={1} items={[
        {key:'used',label:'已计入额度',children:ledger?.used.toLocaleString()??'—'},
        {key:'usage',label:'实报 / 缺用量预留 / 在途',children:ledger?.actual!==undefined?
          `${ledger.actual.toLocaleString()} / ${ledger.unknown?.toLocaleString()} / ${ledger.in_flight?.toLocaleString()}`:'—'},
      ]}/>
      {!readOnly&&<Form form={limits} layout="vertical" onFinish={values=>void saveLimits(values)}>
        <Form.Item name="daily_token_limit" label="租户每日 Token 上限（0 为沿用平台额度）" rules={[{required:true}]}>
          <InputNumber min={0} max={100000000} precision={0} style={{width:'100%'}}/></Form.Item>
        <Form.Item name="max_diagnosis_rounds" label="最大模型规划轮数（单次最多调用 8 次只读工具）" rules={[{required:true}]}>
          <InputNumber min={1} max={8} precision={0} style={{width:'100%'}}/></Form.Item>
        <Button htmlType="submit">保存推理限额</Button>
      </Form>}
      {!!ledger?.recent.length&&<details className="section-gap">
        <summary>最近模型调用与缓存用量</summary>
        {ledger.recent.map((row,index)=><p key={row.run_id+'-'+index}>
          {row.model||'模型'} · {row.tokens?.toLocaleString()??'用量未知'} token · 缓存 {row.cached_tokens?.toLocaleString()??'未知'}
        </p>)}
      </details>}
    </Card>
  </div>;
}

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
    <PageHero title="模型与系统设置" description="查看生效模型、租户凭据与节点动作权限边界。"
      actions={!readOnly?<Button icon={<KeyOutlined/>} type="primary" onClick={()=>setOpen(true)}>租户凭据</Button>:undefined}/>
    {readOnly&&<div className="ops-guest-inline"><i className="ops-guest-inline-dot" aria-hidden="true"/><span>访客模式可查看模型额度和节点能力边界，修改配置需使用普通账号登录。</span></div>}
    {error&&<Alert type="error" title={error}/>}
    <ModelGovernance readOnly={readOnly}/>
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
