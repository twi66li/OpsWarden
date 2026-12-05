import { Link } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { Alert, App, Button, Card, Form, Input, InputNumber, Progress, Space, Tag } from 'antd';
import { CheckCircleOutlined, KeyOutlined, SafetyCertificateOutlined, SearchOutlined } from '@ant-design/icons';
import { api, formatTime, post } from './api';
import { TenantCredentialsModal } from './ManagedCredentialsModal';
import { MANAGED_ACTIONS } from './managedTypes';
import PageHero from './PageHero';

type Quota = {used:number;limit:number};
type Configuration = {platform_model:string;model:string;source:'platform'|'tenant';budget_limit:number;
  usage:{chats:Quota;tokens:Quota;resets_at:string}};
const tools=['get_host_metrics','list_containers','tail_log','inspect_site_topology','query_nginx_slow_summary','query_metric_trend'];
const roleTabs=[
  {value:'primary',label:'主推理模型',hint:'用于站点排障、多轮工具规划与根因总结'},
  {value:'fallback',label:'备用降级 (Fallback)',hint:'主模型 429 限流或超时时自动降级切换'},
  {value:'fast',label:'轻量快速模型',hint:'用于手册摘要与低延迟辅助解析'},
  {value:'rag',label:'Embedding / Rerank',hint:'知识库向量化与重排模型（平台托管只读）'},
] as const;
type RoleTab = typeof roleTabs[number]['value'];
type ModelConfig={roles:Record<string,{configured:boolean;model:string|null}>;embedding:string;rerank:string|null};
type ModelCheck={connected:boolean;tool_calling:boolean;latency_ms:number;error?:string};
type TenantSettings={daily_token_limit:number;max_diagnosis_rounds:number};
type Ledger={used:number;actual?:number;unknown?:number;in_flight?:number;recent:{model?:string;status?:string;
  tokens?:number;cached_tokens?:number;run_id:string}[]};
type FormModel={endpoint:string;model:string;api_key:string};

export default function AIOpsConfig({readOnly}:{readOnly:boolean}) {
  const {message}=App.useApp();
  const [open,setOpen]=useState(false);
  const [config,setConfig]=useState<Configuration>();
  const [roles,setRoles]=useState<ModelConfig>();
  const [ledger,setLedger]=useState<Ledger>();
  const [role,setRole]=useState<RoleTab>('primary');
  const [result,setResult]=useState<ModelCheck>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [form]=Form.useForm<FormModel>();
  const [limits]=Form.useForm<TenantSettings>();

  async function loadAll(signal?:AbortSignal) {
    const [models,budget,settings,agentCfg]=await Promise.all([
      api<ModelConfig>('/api/managed/models',{signal}),
      api<Ledger>('/api/managed/token-ledger',{signal}),
      api<TenantSettings>('/api/managed/settings',{signal}),
      api<Configuration>('/api/managed/agent-config',{signal}),
    ]);
    if(signal?.aborted)return;
    setRoles(models);setLedger(budget);setConfig(agentCfg);limits.setFieldsValue(settings);setError('');
  }

  useEffect(()=>{
    if(open)return;
    const controller=new AbortController();
    void loadAll(controller.signal).catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[open,readOnly]);

  async function save(values:FormModel) {
    if(role==='rag')return;
    setBusy(true);
    try {
      await api('/api/managed/credentials/model',{method:'PUT',body:JSON.stringify({...values,role})});
      form.resetFields();setResult(undefined);await loadAll();message.success('模型配置已加密保存');
    } catch(e){message.error((e as Error).message);}
    finally{setBusy(false);}
  }

  async function selfCheck() {
    if(role==='rag')return;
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

  const activeTab=roleTabs.find(t=>t.value===role)||roleTabs[0];
  const activeRoleState=role!=='rag'?roles?.roles[role]:undefined;
  const tokenQuota=config?.usage.tokens;
  const tokenPct=tokenQuota?Math.min(100,Math.round((tokenQuota.used/Math.max(1,tokenQuota.limit))*100)):0;

  return <div className="page-stack v21-page">
    <PageHero title="模型与系统设置" description="按角色配置主推理、Fallback 与快速模型（AES-256-GCM 加密），管理预算熔断与权限边界。"
      actions={<Space wrap><Link to="/evaluation">效果评测</Link>{!readOnly?<Button icon={<KeyOutlined/>} type="primary" onClick={()=>setOpen(true)}>租户凭据</Button>:null}</Space>}/>
    {readOnly&&<div className="ops-guest-inline"><i className="ops-guest-inline-dot" aria-hidden="true"/><span>访客模式可查看生效模型、预算额度与节点能力边界，修改配置需使用普通账号登录。</span></div>}
    {error&&<Alert type="error" title={error}/>}

    {/* 1. 原型对齐：全宽多模型分层配置中心 */}
    <Card className="ops-model-hub">
      <div className="ops-model-hub-head">
        <div>
          <h2>多模型分层配置中心</h2>
          <p>{activeTab.hint}</p>
        </div>
        <div className="ops-role-pills" role="tablist" aria-label="模型角色切换">
          {roleTabs.map(tab=>{
            const configured=tab.value==='rag'?true:Boolean(roles?.roles[tab.value]?.configured);
            return <button key={tab.value} type="button" role="tab" aria-selected={role===tab.value}
              className={`ops-role-pill ${role===tab.value?'is-active':''}`}
              onClick={()=>{setRole(tab.value);form.resetFields();setResult(undefined);}}>
              <span>{tab.label}</span>
              {configured&&tab.value!=='rag'&&<i className="ops-role-dot" aria-hidden="true"/>}
            </button>;
          })}
        </div>
      </div>

      {role==='rag' ? (
        <div className="ops-rag-model-grid">
          <div className="ops-model-info-tile">
            <span>Embedding 向量模型</span>
            <strong className="mono">{roles?.embedding||'—'}</strong>
            <small>用于文档父子切片与 Milvus 语义检索</small>
          </div>
          <div className="ops-model-info-tile">
            <span>Rerank 精排模型</span>
            <strong className="mono">{roles?.rerank||'未启用（纯 RRF 融合）'}</strong>
            <small>开启后对向量 + BM25 候选进行交叉重排</small>
          </div>
          <div className="ops-model-fallback-bar is-warn">
            <span>⚠️ 修改 Embedding 模型或向量维度会影响现有 Milvus 知识库集合，需由服务端统一切换并重建索引。</span>
          </div>
        </div>
      ) : (
        <>
          <div className="ops-model-summary-strip">
            <div className="ops-model-kv">
              <span>当前生效模型</span>
              <strong className="mono">{activeRoleState?.model || (role==='primary' ? config?.model || config?.platform_model || '未配置' : '未单独配置')}</strong>
            </div>
            <div className="ops-model-kv">
              <span>凭据来源</span>
              <strong>{activeRoleState?.configured ? '租户自带网关（AES-256-GCM 加密）' : role==='primary' ? (config?.source==='tenant'?'租户自带网关':'平台托管模型') : '未启用（按需沿用主推理）'}</strong>
            </div>
            {role==='primary'&&<div className="ops-model-kv">
              <span>备用降级 Fallback</span>
              <strong className="mono">{roles?.roles.fallback?.model || '未配置'}</strong>
            </div>}
          </div>

          {!readOnly && (
            <Form form={form} layout="vertical" onFinish={values=>void save(values)} className="ops-model-form">
              <div className="ops-form-grid-2">
                <Form.Item name="endpoint" label="OpenAI 兼容网关" rules={[{required:true,message:'请输入网关地址'}]}>
                  <Input className="mono" placeholder="https://gateway.example.com/v1"/>
                </Form.Item>
                <Form.Item name="model" label="模型名" rules={[{required:true,message:'请输入模型名'}]}>
                  <Input className="mono" placeholder="例如 deepseek-chat / gpt-4o-mini"/>
                </Form.Item>
                <Form.Item name="api_key" label="API Key" rules={[{required:true,message:'请输入 API Key'}]} className="ops-form-span-2">
                  <Input.Password className="mono" autoComplete="off" placeholder="输入后经服务端 AES-256-GCM 信封加密落库，界面永不回显明文"/>
                </Form.Item>
              </div>
              <div className="ops-model-form-foot">
                <div className="ops-model-status-hint">
                  {result ? (
                    <span className={`ops-check-badge ${result.connected&&result.tool_calling?'is-ok':'is-warn'}`}>
                      <CheckCircleOutlined/> {result.connected ? `网关已连通 · ${result.tool_calling?'支持工具调用':'未返回预期工具调用'}` : '连通检查失败'}
                      <em className="mono"> ({result.latency_ms} ms{result.error?` · ${result.error}`:''})</em>
                    </span>
                  ) : (
                    <span className="muted">保存前可直接测试网关连通性与流式 Function Calling 兼容性</span>
                  )}
                </div>
                <Space wrap>
                  <Button icon={<SearchOutlined/>} className="ops-dark-action-btn" disabled={busy} onClick={()=>void selfCheck()}>
                    连通与工具调用自检
                  </Button>
                  <Button type="primary" htmlType="submit" loading={busy}>保存模型</Button>
                </Space>
              </div>
            </Form>
          )}
          {result&&readOnly&&<Alert className="section-gap" type={result.connected&&result.tool_calling?'success':'warning'}
            title={result.connected?'网关已连通 · '+(result.tool_calling?'支持工具调用':'未返回预期工具调用'):'连通检查失败'}
            description={`${result.latency_ms} ms${result.error?' · '+result.error:''}`}/>}
        </>
      )}
    </Card>

    {/* 2. 原型对齐：下方左右并排「Token 预算熔断」与「Token 成本账本」 */}
    <div className="operations-two-col">
      <Card title="Token 预算熔断与规划护栏" extra={config?.usage.resets_at?<span className="muted mono">重置 {formatTime(config.usage.resets_at)}</span>:undefined}>
        {tokenQuota&&<div className="ops-budget-meter">
          <div className="ops-budget-meter-head">
            <span>今日模型额度</span>
            <strong className="mono">{tokenQuota.used.toLocaleString()} <small>/ {tokenQuota.limit.toLocaleString()}</small></strong>
          </div>
          <Progress percent={tokenPct} showInfo={false} size="small"/>
          <div className="ops-budget-meter-sub">
            <span>今日新对话：{config?.usage?.chats?.used?.toLocaleString() ?? '0'} / {config?.usage?.chats?.limit?.toLocaleString() ?? '—'}</span>
            {config?.budget_limit?<span>平台账本上限：{config.budget_limit.toLocaleString()}</span>:null}
          </div>
        </div>}
        {!readOnly&&<Form form={limits} layout="vertical" onFinish={values=>void saveLimits(values)} className="ops-limits-form">
          <div className="ops-form-grid-2">
            <Form.Item name="daily_token_limit" label="租户每日 Token 上限（0 沿用平台）" rules={[{required:true}]}>
              <InputNumber min={0} max={100000000} precision={0} style={{width:'100%'}} className="mono"/>
            </Form.Item>
            <Form.Item name="max_diagnosis_rounds" label="最大模型规划轮数（1～8 轮）" rules={[{required:true}]}>
              <InputNumber min={1} max={8} precision={0} style={{width:'100%'}} className="mono"/>
            </Form.Item>
          </div>
          <div className="ops-limits-foot">
            <span className="muted">单次排查最多调用 8 次只读工具，超限自动熔断防失控。</span>
            <Button htmlType="submit">保存推理限额</Button>
          </div>
        </Form>}
      </Card>

      <Card title="Token 成本账本 (token_ledger)" extra={<span className="mono ops-ledger-total">{typeof ledger?.used==='number'?ledger.used.toLocaleString():'—'} tok</span>}>
        <div className="ops-ledger-summary">
          <div><span>实报</span><strong className="mono">{typeof ledger?.actual==='number'?ledger.actual.toLocaleString():'—'}</strong></div>
          <div><span>缺用量预留</span><strong className="mono">{typeof ledger?.unknown==='number'?ledger.unknown.toLocaleString():'—'}</strong></div>
          <div><span>在途锁定</span><strong className="mono">{typeof ledger?.in_flight==='number'?ledger.in_flight.toLocaleString():'—'}</strong></div>
        </div>
        {ledger?.recent?.length ? (
          <div className="ops-ledger-list">
            {ledger.recent.slice(0,6).map((row,index)=><div className="ops-ledger-row mono" key={(row.run_id||'run')+'-'+index}>
              <span className="ops-ledger-model">{row.model||'模型'}{row.run_id?` · #${String(row.run_id).slice(0,8)}`:''}</span>
              <span className="ops-ledger-val">
                {typeof row.tokens==='number'?row.tokens.toLocaleString():'用量未知'} tok
                {typeof row.cached_tokens==='number'&&<em> · 缓存 {row.cached_tokens.toLocaleString()}</em>}
              </span>
            </div>)}
          </div>
        ) : (
          <p className="muted section-gap">暂无近期模型调用账本记录。</p>
        )}
      </Card>
    </div>

    {/* 3. 紧凑节点能力边界卡 */}
    <Card size="small" title={<Space size={6}><SafetyCertificateOutlined/><span>节点能力与安全边界</span></Space>}>
      <div className="ops-boundary-grid">
        <div>
          <span className="ops-boundary-label">白名单只读工具（免审批）</span>
          <div className="ops-boundary-tags">{tools.map(tool=><Tag key={tool} className="mono">{tool}</Tag>)}</div>
        </div>
        <div>
          <span className="ops-boundary-label">HMAC 签名审批动作（写前防漂移 + 自动快照）</span>
          <div className="ops-boundary-tags">
            {Object.values(MANAGED_ACTIONS).map(action=><Tag key={action} color="cyan">{action}</Tag>)}
            <Tag color="cyan">恢复审批关联快照</Tag>
          </div>
        </div>
      </div>
    </Card>

    <TenantCredentialsModal open={open} onClose={()=>setOpen(false)} readOnly={readOnly}/>
  </div>;
}
