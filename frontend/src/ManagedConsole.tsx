import { useEffect, useState } from 'react';
import { Alert, App, Button, Card, Col, Descriptions, Empty, Form, Input, Modal, Row, Select, Space, Statistic, Table, Tabs, Tag, Typography } from 'antd';
import { Link, useSearchParams } from 'react-router-dom';
import { api, post, savedAuth } from './api';

type Site = { id: string; name: string; url?: string };
type Node = { online: boolean; provisioned: boolean; metrics?: Record<string, number>; last_heartbeat_at?: string };
type Topology = { data?: { routes: {path:string;upstream:string}[]; containers: {name:string;status:string}[] } };
type Ticket = { id: string; action: string; params: {target?:string}; expected_state_hash: string; status: string; result: { trace?: Record<string, unknown>[] } };
type Incident = {
  id: string; site_id: string; site_name: string; classification: string; severity: string; status: string;
  case_id?: string; email_sent: boolean; report?: {summary:string}; ticket?: Ticket;
  evidence?: {id:string;label:string;text:string}[];
};
type Answer = {question:string;text:string};
type Credentials = Record<'model'|'smtp', {configured:boolean}>;

const actions: Record<string,string> = {restart_container:'重启容器',reload_nginx_safe:'恢复网关配置并重载',
  rollback_container:'回退容器镜像',cleanup_temp_logs:'隔离过期归档日志'};
const states: Record<string,string> = {open:'排查中',awaiting_approval:'待审批',needs_review:'待人工核查',
  pending:'待审批',queued:'已批准，等待执行',running:'执行中',resolved:'已恢复',succeeded:'复测通过',
  stale:'现场已变化',failed:'处置失败',rolled_back:'已回滚',uncertain:'结果待核实',expired:'已过期',rejected:'已拒绝'};
const endpoint = '/api/managed';

export default function ManagedConsole() {
  const {message, modal} = App.useApp();
  const [params,setParams] = useSearchParams();
  const view = params.has('incident') ? 'incidents' : params.get('view') || 'sites';
  const incidentId = params.get('incident');
  const [sites,setSites] = useState<Site[]>([]);
  const [siteId,setSiteId] = useState<string>();
  const [node,setNode] = useState<Node>();
  const [topology,setTopology] = useState<Topology['data']>();
  const [alerts,setAlerts] = useState<Incident[]>([]);
  const [incident,setIncident] = useState<Incident>();
  const [registration,setRegistration] = useState(false);
  const [config,setConfig] = useState('');
  const [credentials,setCredentials] = useState<Credentials>();
  const [settings,setSettings] = useState(false);
  const [error,setError] = useState('');
  const [question,setQuestion] = useState('');
  const [answers,setAnswers] = useState<Answer[]>([]);
  const [phase,setPhase] = useState('');
  const [asking,setAsking] = useState(false);
  const [evidence,setEvidence] = useState<Record<string,unknown>>();

  async function loadSites(signal?:AbortSignal) {
    const rows = await api<Site[]>('/api/support/sites',{signal});
    setSites(rows);
    setSiteId(previous=>rows.some(row=>row.id===previous)?previous:rows[0]?.id);
  }
  useEffect(()=>{
    const controller=new AbortController();
    void loadSites(controller.signal).catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[]);
  useEffect(()=>{
    setNode(undefined);setTopology(undefined);setAnswers([]);setEvidence(undefined);
    const controller=new AbortController();
    const refresh=async ()=>{
      try {
        if(siteId){
          const [agent,map]=await Promise.all([
            api<Node>(`${endpoint}/sites/${siteId}/agent`,{signal:controller.signal}),
            api<Topology>(`${endpoint}/sites/${siteId}/topology`,{signal:controller.signal}),
          ]);
          if(!controller.signal.aborted){setNode(agent);setTopology(map.data);}
        }
        const updates=await api<Incident[]>(`${endpoint}/incidents`,{signal:controller.signal});
        if(!controller.signal.aborted)setAlerts(updates);
      } catch(e) {if(!controller.signal.aborted)setError((e as Error).message);}
    };
    void refresh();
    const timer=window.setInterval(()=>void refresh(),5000);
    return ()=>{controller.abort();window.clearInterval(timer);};
  },[siteId]);
  useEffect(()=>{
    setIncident(undefined);
    if(!incidentId)return;
    const controller=new AbortController();
    const refresh=()=>api<Incident>(`${endpoint}/incidents/${incidentId}`,{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted)setIncident(value);})
      .catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    void refresh();
    const timer=window.setInterval(()=>void refresh(),3500);
    return ()=>{controller.abort();window.clearInterval(timer);};
  },[incidentId]);

  async function provision(){
    try{
      const issued=await post<Record<string,string>>(`${endpoint}/sites/${siteId}/agent-token`);
      setConfig(JSON.stringify({...issued,whitelist:{allowed_containers:[],log_sources:{nginx_error:'/var/log/nginx/error.log',nginx_access:'/var/log/nginx/access.log'}}},null,2));
    }catch(e){message.error((e as Error).message);}
  }
  async function decide(ticket:Ticket,approved:boolean){
    try{
      const changed=await post<Ticket>(`${endpoint}/approvals/${ticket.id}/decision`,{approved});
      setIncident(previous=>previous?{...previous,ticket:changed}:previous);
      message.success('审批决定已保存');
    }catch(e){message.error((e as Error).message);}
  }
  async function ask(){
    if(!siteId||!question.trim()||asking)return;
    const request=question.trim();
    setQuestion('');setAsking(true);setPhase('正在读取站点证据');
    setAnswers(previous=>[...previous,{question:request,text:''}]);
    try {
      const response=await fetch(`${endpoint}/sites/${siteId}/assist`,{
        method:'POST',headers:{Authorization:`Bearer ${savedAuth()?.access_token}`,'Content-Type':'application/json'},
        body:JSON.stringify({question:request}),
      });
      if(!response.ok||!response.body)throw new Error('无法开始协同排查');
      const reader=response.body.getReader(),decoder=new TextDecoder();
      let buffer='';
      while(true){
        const {done,value}=await reader.read();
        if(done)break;
        buffer+=decoder.decode(value,{stream:true});
        const frames=buffer.split('\n\n');
        buffer=frames.pop()||'';
        for(const frame of frames){
          if(!frame.startsWith('data: '))continue;
          const event=JSON.parse(frame.slice(6));
          if(event.type==='phase')setPhase(event.message);
          if(event.type==='evidence')setEvidence(event.data);
          if(event.type==='token')setAnswers(previous=>previous.map((turn,index)=>index===previous.length-1?{...turn,text:turn.text+event.text}:turn));
        }
      }
    }catch(e){message.error((e as Error).message);}
    finally{setAsking(false);setPhase('');}
  }
  async function openSettings(){
    try{setCredentials(await api<Credentials>(endpoint+'/credentials'));setSettings(true);}
    catch(e){message.error((e as Error).message);}
  }
  async function saveCredentials(key:'model'|'smtp', values:Record<string,unknown>, reset:()=>void){
    try {
      const data=await api<{configured:boolean}>(`${endpoint}/credentials/${key}`,{method:'PUT',body:JSON.stringify(values)});
      setCredentials(previous=>previous?{...previous,[key]:data}:previous);reset();message.success('凭据已加密保存');
    }catch(e){message.error((e as Error).message);}
  }
  const [modelForm]=Form.useForm(),[smtpForm]=Form.useForm();
  const site=sites.find(item=>item.id===siteId);
  const status=(value:string)=>states[value]||value;

  return <div className="page-stack">
    <Space wrap style={{justifyContent:'space-between',width:'100%'}}>
      <Typography.Title level={2} style={{margin:0}}>站点运维</Typography.Title>
      <Button onClick={()=>void openSettings()}>租户凭据</Button>
    </Space>
    {error&&<Alert type="error" title={error} closable onClose={()=>setError('')}/>}
    <Tabs activeKey={view} onChange={key=>setParams({view:key})} items={[
      {key:'sites',label:'站点监控',children:<div className="page-stack">
        <Card title="纳管站点" extra={<Button type="primary" onClick={()=>setRegistration(true)}>登记站点</Button>}>
          {sites.length?<Space wrap><Select aria-label="纳管站点" value={siteId} onChange={setSiteId} listHeight={256}
            options={sites.map(item=>({value:item.id,label:item.name}))} style={{minWidth:180}}/>
            <Tag color={node?.online?'green':'default'}>{node?.online?'Agent 在线':node?.provisioned?'Agent 离线':'等待接入'}</Tag>
            <Button disabled={!site} onClick={()=>node?.provisioned?modal.confirm({title:'轮换 Agent 凭据',content:'需更新站点上的 agent.yaml。',onOk:provision}):void provision()}>
              {node?.provisioned?'轮换接入凭据':'生成 Agent 配置'}</Button>
            {site?.url&&<Typography.Text type="secondary">{site.url}</Typography.Text>}
          </Space>:<Empty description="登记首个站点后即可配置 Agent"/>}
        </Card>
        {node?.metrics&&<Row gutter={[12,12]}>{[['cpu_pct','CPU'],['mem_pct','内存'],['disk_pct','磁盘']].map(([key,label])=>(
          <Col key={key} xs={24} sm={8}><Card><Statistic title={label} value={node.metrics?.[key]??'—'} suffix="%" precision={1}/></Card></Col>))}</Row>}
        {topology&&<Card title="站点拓扑">
          {topology.routes.map(route=><div key={route.path}><code>{route.path}</code> → <code>{route.upstream}</code></div>)}
          <Space wrap>{topology.containers.map(container=><Tag key={container.name}>{container.name} · {container.status}</Tag>)}</Space>
        </Card>}
      </div>},
      {key:'incidents',label:'告警与审批',children:incidentId?<div className="page-stack">
        <Button style={{width:'fit-content'}} onClick={()=>setParams({view:'incidents'})}>返回告警列表</Button>
        {incident&&<Card title={incident.site_name} extra={<Tag color="orange">{incident.severity}</Tag>}>
          <Descriptions column={1} items={[
            {key:'classification',label:'告警定性',children:incident.classification},
            {key:'status',label:'状态',children:status(incident.status)},
            {key:'summary',label:'诊断',children:incident.report?.summary||'暂无诊断报告'},
            {key:'mail',label:'邮件',children:incident.email_sent?'已发送':'暂无发送记录'},
          ]}/>
          {incident.case_id&&<Link to={'/issues/'+incident.case_id}>查看诊断报告与引用</Link>}
        </Card>}
        {incident?.ticket&&<Card title="修复审批" extra={<Tag>{status(incident.ticket.status)}</Tag>}>
          <p>{actions[incident.ticket.action]||incident.ticket.action}</p>
          {incident.ticket.params.target&&<p>目标容器 <Typography.Text code>{incident.ticket.params.target}</Typography.Text></p>}
          <Typography.Text code copyable>{incident.ticket.expected_state_hash}</Typography.Text>
          {incident.ticket.status==='pending'&&<Space style={{display:'flex',marginTop:12}}>
            <Button type="primary" onClick={()=>modal.confirm({title:'批准此修复动作？',content:'执行前系统会重新核对故障和现场版本。',okText:'确认批准',onOk:()=>decide(incident.ticket!,true)})}>批准修复</Button>
            <Button onClick={()=>void decide(incident.ticket!,false)}>拒绝</Button></Space>}
          {incident.ticket.result.trace&&<pre className="evidence-lines">{JSON.stringify(incident.ticket.result.trace,null,2)}</pre>}
        </Card>}
        {incident?.evidence?.map(item=><Card key={item.id} title={item.label}><pre className="evidence-lines">{item.text}</pre></Card>)}
      </div>:<Card title="告警记录"><Table rowKey="id" dataSource={alerts} pagination={{pageSize:10}} scroll={{x:560}}
        columns={[
          {title:'站点',dataIndex:'site_name'},
          {title:'定性',dataIndex:'classification',render:(text:string,row:Incident)=><Link to={`/managed?incident=${row.id}`}>{text}</Link>},
          {title:'级别',dataIndex:'severity'},
          {title:'状态',dataIndex:'status',render:status},
        ]}/></Card>},
      {key:'assist',label:'协同排障',children:<Card title="站点性能排查" extra={<Select aria-label="排查站点" disabled={asking} value={siteId} onChange={setSiteId}
        options={sites.map(item=>({value:item.id,label:item.name}))} style={{minWidth:150}}/>}>
        <div className="page-stack" aria-live="polite">
          {answers.map((turn,i)=><div key={i}><Typography.Text strong>{turn.question}</Typography.Text><p>{turn.text}</p></div>)}
          {phase&&<Typography.Text type="secondary" role="status">{phase}</Typography.Text>}
          {evidence&&<details><summary>查看指标、拓扑与请求样本</summary><pre className="evidence-lines">{JSON.stringify(evidence,null,2)}</pre></details>}
          <Input.TextArea aria-label="站点排查问题" rows={3} value={question} maxLength={2000} disabled={asking} onChange={event=>setQuestion(event.target.value)}/>
          <Button type="primary" style={{width:'fit-content'}} onClick={()=>void ask()} loading={asking} disabled={!siteId||!question.trim()}>开始排查</Button>
        </div>
      </Card>},
    ]}/>
    <Modal open={registration} destroyOnHidden title="登记站点" footer={null} onCancel={()=>setRegistration(false)}>
      <Form layout="vertical" onFinish={async values=>{try{const created=await post<Site>('/api/support/sites',values);await loadSites();setSiteId(created.id);setRegistration(false);}catch(e){message.error((e as Error).message);}}}>
        <Form.Item label="站点名称" name="name" rules={[{required:true}]}><Input/></Form.Item>
        <Form.Item label="健康检查 URL" name="url" rules={[{required:true}]}><Input placeholder="https://example.com/health"/></Form.Item>
        <Button htmlType="submit" type="primary">保存站点</Button>
      </Form>
    </Modal>
    <Modal open={!!config} title="Agent 接入配置" onCancel={()=>setConfig('')} footer={<Button onClick={()=>setConfig('')}>完成</Button>}>
      <p>保存为 agent.yaml。接入凭据仅在生成时显示，请核对本机容器和日志白名单。</p>
      <Input.TextArea aria-label="Agent 配置" readOnly rows={10} value={config}/>
    </Modal>
    <Modal open={settings} destroyOnHidden title="租户凭据" footer={null} onCancel={()=>setSettings(false)}>
      <Tabs items={[
        {key:'model',label:'模型',children:<Form form={modelForm} layout="vertical" onFinish={values=>saveCredentials('model',values,modelForm.resetFields)}>
          <p>{credentials?.model.configured?'已配置模型网关':'尚未配置模型网关'}</p>
          <Form.Item label="Base URL" name="endpoint" rules={[{required:true}]}><Input/></Form.Item>
          <Form.Item label="模型 ID" name="model" rules={[{required:true}]}><Input/></Form.Item>
          <Form.Item label="API Key" name="api_key" rules={[{required:true}]}><Input.Password autoComplete="off"/></Form.Item>
          <Button htmlType="submit" type="primary">保存模型凭据</Button>
        </Form>},
        {key:'smtp',label:'邮件',children:<Form form={smtpForm} layout="vertical" initialValues={{port:'587',mode:'starttls'}}
          onFinish={values=>saveCredentials('smtp',{...values,port:Number(values.port)},smtpForm.resetFields)}>
          <p>{credentials?.smtp.configured?'已配置 SMTP':'尚未配置 SMTP'}</p>
          <Form.Item label="SMTP 主机" name="host" rules={[{required:true}]}><Input/></Form.Item>
          <Form.Item label="端口" name="port" rules={[{required:true}]}><Input inputMode="numeric"/></Form.Item>
          <Form.Item label="加密方式" name="mode"><Select options={['starttls','tls','plain'].map(value=>({value,label:value.toUpperCase()}))}/></Form.Item>
          <Form.Item label="账号" name="username"><Input/></Form.Item>
          <Form.Item label="密码" name="password"><Input.Password autoComplete="off"/></Form.Item>
          <Form.Item label="发件地址" name="sender" rules={[{type:'email',required:true}]}><Input/></Form.Item>
          <Form.Item label="收件地址" name="recipient" rules={[{type:'email',required:true}]}><Input/></Form.Item>
          <Button htmlType="submit" type="primary">保存 SMTP 凭据</Button>
        </Form>},
      ]}/>
    </Modal>
  </div>;
}
