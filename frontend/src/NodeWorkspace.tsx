import {useEffect,useState} from 'react';
import {Alert,Button,Card,Empty,Select,Space,Tabs,Tag} from 'antd';
import {CloudServerOutlined} from '@ant-design/icons';
import {Link,useSearchParams} from 'react-router-dom';
import {api,formatTime} from './api';
import PageHero from './PageHero';
import {SiteCheckup,SiteReports} from './SiteOperations';
import SiteOperationsCenter from './SiteOperationsCenter';
import SiteHistoryPanel from './SiteHistoryPanel';
import {SiteTopologyGraph,SlowRoutesBarList} from './SiteTopologyView';
import AgentOnboardingWizard,{GuardrailPanel} from './AgentOnboardingWizard';
import {useAssistant} from './assistantContext';
import {type ManagedNode,type ManagedIncident,type ManagedTopology} from './managedTypes';

const titles={nodes:'Agent 节点管理',rules:'告警规则',collect:'采集与白名单',backups:'备份管理'};
type Site={id:string;name:string;url?:string};

export default function NodeWorkspace({page,readOnly}:{page:keyof typeof titles;readOnly:boolean}) {
  const [search,setSearch]=useSearchParams(),[sites,setSites]=useState<Site[]>([]);
  const [node,setNode]=useState<ManagedNode>(),[topology,setTopology]=useState<ManagedTopology['data']>();
  const [incidents,setIncidents]=useState<ManagedIncident[]>([]),[error,setError]=useState(''),[wizard,setWizard]=useState(false);
  const {open,setSite}=useAssistant();
  const site=sites.find(row=>row.id===search.get('site'))||sites[0];
  const id=site?.id;
  useEffect(()=>{
    const controller=new AbortController();
    const load=()=>void api<Site[]>('/api/support/sites',{signal:controller.signal}).then(setSites)
      .catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    load();window.addEventListener('opspilot:workspace-changed',load);
    return()=>{controller.abort();window.removeEventListener('opspilot:workspace-changed',load);};
  },[]);
  useEffect(()=>{
    setSite(id);setNode(undefined);setTopology(undefined);setIncidents([]);
    if (!id) return;
    const request=new AbortController(),opts={signal:request.signal};
    const refresh=()=>void Promise.all([api<ManagedNode>('/api/managed/sites/'+id+'/agent',opts),
      api<ManagedTopology>('/api/managed/sites/'+id+'/topology',opts),
      api<ManagedIncident[]>('/api/managed/incidents?site_id='+id,opts)])
      .then(([agent,graph,alerts])=>{if(!request.signal.aborted){setNode(agent);setTopology(graph.data);setIncidents(alerts);}})
      .catch(e=>{if(!request.signal.aborted)setError(e.message);});
    refresh();const timer=window.setInterval(refresh,7000);
    return()=>{request.abort();window.clearInterval(timer);};
  },[id,setSite]);
  const root='/api/managed/sites/'+id+'/operations';
  const watches=site&&<Space wrap>
    <Tag color={node?.online?'green':'default'}>{node?.online?'Agent 在线':node?.provisioned?'Agent 离线':'等待接入'}</Tag>
    {node?.last_heartbeat_at&&<span className="muted">最近心跳 {formatTime(node.last_heartbeat_at)}</span>}
  </Space>;
  return <div className="page-stack">
    <PageHero title={titles[page]} icon={<CloudServerOutlined/>} actions={<Space wrap>
      <Select aria-label="工作区站点" placeholder="选择站点" value={id} options={sites.map(row=>({value:row.id,label:row.name}))}
        onChange={value=>setSearch({site:value})} style={{minWidth:156,maxWidth:'100%'}}/>
      {page==='nodes'&&<Button type="primary" disabled={readOnly} onClick={()=>setWizard(true)}>接入新服务器</Button>}
    </Space>}/>
    {error&&<Alert type="error" title={error} closable onClose={()=>setError('')}/>}
    {!site&&<Empty description="暂无站点"/>}
    {site&&page==='nodes'&&<>
      <Card size="small" title={site.name} extra={watches}><GuardrailPanel key={site.id} siteId={site.id} readOnly={readOnly}/></Card>
      <Tabs key={site.id} items={[
        {key:'metrics',label:'主机监控',children:readOnly?<Alert type="info" title="演示站点心跳与拓扑可只读查看"/>:<SiteHistoryPanel root={root} initial="metric"/>},
        {key:'topology',label:'拓扑与慢请求',children:<div className="page-stack">
          <Card title="站点拓扑"><SiteTopologyGraph siteName={site.name} siteUrl={site.url} node={node}
            topology={topology} containers={node?.containers||topology?.containers||[]}/></Card>
          <Card title="慢请求"><SlowRoutesBarList httpStats={topology?.http} slowRoutes={topology?.http?.slow_routes||[]}
            onAskCopilot={row=>open({siteId:id,telemetry:true,question:'分析慢接口 '+row.path})}/></Card>
        </div>},
        ...([['skills','运维技能'],['runs','操作记录'],['schedules','定时巡检'],['backups','备份记录']] as const).map(([section,label])=>({
          key:section,label,children:<div className="page-stack">
            {section==='schedules'&&<SiteReports siteId={site.id} readOnly={readOnly}/>}
            <SiteOperationsCenter siteId={site.id} readOnly={readOnly} incidents={incidents} section={section}/>
          </div>,
        })),
      ]}/>
    </>}
    {site&&(page==='rules'||page==='backups')&&<SiteOperationsCenter key={site.id} siteId={site.id} readOnly={readOnly} incidents={incidents} section={page}/>}
    {site&&page==='collect'&&<div key={site.id} className="page-stack">
      <SiteCheckup siteId={site.id} readOnly={readOnly}/>
      {!readOnly&&<><SiteHistoryPanel root={root}/><Card title="节点配置和白名单">
        <Link to={'/managed?site='+site.id}>查看 YAML 与 systemd 配置入口</Link>
        <Button type="link" onClick={()=>setWizard(true)}>查看本站接入清单</Button>
      </Card></>}
    </div>}
    {wizard&&<AgentOnboardingWizard close={()=>setWizard(false)} existing={page==='collect'?site:undefined}
      completed={siteId=>{setSearch({site:siteId});setWizard(false);}}/>}
  </div>;
}
