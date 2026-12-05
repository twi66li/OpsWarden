import {useEffect,useState} from 'react';
import {Alert,Button,Card,Empty,Select,Space,Tabs,Tag} from 'antd';
import {PlusOutlined,RobotOutlined} from '@ant-design/icons';
import {Link,useSearchParams} from 'react-router-dom';
import {api,formatTime} from './api';
import PageHero from './PageHero';
import {SiteCheckup} from './SiteOperations';
import SiteOperationsCenter from './SiteOperationsCenter';
import VisitorSiteOperations from './VisitorSiteOperations';
import SiteHistoryPanel from './SiteHistoryPanel';
import MetricMonitorPanel from './MetricMonitorPanel';
import {SiteTopologyGraph,SlowRoutesBarList} from './SiteTopologyView';
import AgentOnboardingWizard,{GuardrailPanel} from './AgentOnboardingWizard';
import {useAssistant} from './assistantContext';
import {type ManagedNode,type ManagedIncident,type ManagedTopology} from './managedTypes';

const titles={nodes:'Agent 节点管理',rules:'告警规则',collect:'采集与白名单',backups:'备份管理'};
const descriptions={
  nodes:'配置单节点自治等级、维护静默与 AI 运维须知，实时观测主机水位、拓扑、技能与备份。',
  rules:'配置站点 5xx、P95 延迟与主机资源告警规则，支持基于历史样本只读试算。',
  collect:'管理白名单日志与指标采集范围、接入自检及 Agent 配置文件。',
  backups:'查看写前自动快照与定时备份产物，支持完整性校验与隔离恢复。',
};
type Site={id:string;name:string;url?:string};

export default function NodeWorkspace({page,readOnly}:{page:keyof typeof titles;readOnly:boolean}) {
  const [search,setSearch]=useSearchParams(),[sites,setSites]=useState<Site[]>([]);
  const [node,setNode]=useState<ManagedNode>(),[topology,setTopology]=useState<ManagedTopology['data']>();
  const [incidents,setIncidents]=useState<ManagedIncident[]>([]),[error,setError]=useState(''),[wizard,setWizard]=useState(false);
  const {open,setSite}=useAssistant();
  const requestedSite=search.get('site');
  const site=requestedSite===null ? sites[0] : sites.find(row=>row.id===requestedSite);
  const [sitesLoaded,setSitesLoaded]=useState(false);
  const id=site?.id;
  useEffect(()=>{
    const controller=new AbortController();
    const load=()=>void api<Site[]>('/api/support/sites',{signal:controller.signal}).then(value=>{
      setSites(value);setSitesLoaded(true);
    })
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
  const watches=readOnly?<Tag color="cyan">演示站点 · 只读</Tag>:site&&<Space wrap size={8}>
    <Tag color={node?.online?'green':'default'}>{node?.online?'Agent 在线':node?.provisioned?'Agent 离线':'等待接入'}</Tag>
    {node?.last_heartbeat_at&&<span className="muted mono">心跳 {formatTime(node.last_heartbeat_at)}</span>}
  </Space>;
  const metrics = node?.online ? node.metrics : undefined;
  return <div className="page-stack v21-page">
    <PageHero title={titles[page]} description={descriptions[page]} actions={<Space wrap size={8}>
      <Select aria-label="工作区站点" placeholder="选择站点" value={id} options={sites.map(row=>({value:row.id,label:row.name}))}
        onChange={value=>setSearch({site:value})} style={{minWidth:180,maxWidth:'100%'}}/>
      {page==='nodes'&&site&&<Button icon={<RobotOutlined/>} onClick={()=>open({siteId:site.id,telemetry:true,question:`请结合实时指标和日志，巡检节点 ${site.name} 的当前健康状态。`})}>AI 巡检</Button>}
      {page==='nodes'&&!readOnly&&<Button type="primary" className="ops-primary-cta" icon={<PlusOutlined/>} onClick={()=>setWizard(true)}>接入新服务器</Button>}
    {site&&<Link to={'/websites/'+site.id}>返回站点</Link>}</Space>}/>
    {error&&<Alert type="error" title={error} closable onClose={()=>setError('')}/>}
    {sitesLoaded&&!site&&(requestedSite===null?<Empty description="暂无站点"/>:
      <Alert type="warning" title="该站点不可用，请重新选择站点"/>)}
    {site&&page==='nodes'&&<>
      <Card size="small" className="ops-node-guard-card" title={<span className="ops-node-card-title">{site.name}{site.url?<small className="mono">{site.url}</small>:null}</span>} extra={watches}>
        <GuardrailPanel key={site.id} siteId={site.id} readOnly={readOnly}/>
      </Card>
      {/* 实时水位速览条：直接给出关键指标，消除首屏空旷感 */}
      <div className="ops-node-live-strip">
        {([
          ['CPU 实时水位', metrics?.cpu_pct, 'cpu'],
          ['内存实时水位', metrics?.mem_pct, 'mem'],
          ['磁盘实时水位', metrics?.disk_pct, 'disk'],
        ] as const).map(([label, value, kind])=>{
          const pct=typeof value==='number'?Math.min(100,Math.max(0,value)):null;
          return <Card key={label} size="small" className="ops-node-metric-tile">
            <div className="ops-node-metric-head">
              <span>{label}</span>
              <strong className={`mono is-${pct===null?'muted':pct>=85?'err':pct>=75?'warn':kind}`}>{pct===null?'—':`${pct.toFixed(1)}%`}</strong>
            </div>
            <div className="ops-metric-track"><div className={`ops-metric-fill is-${pct===null?'muted':pct>=85?'err':pct>=75?'warn':kind}`} style={{width:`${pct??0}%`}}/></div>
          </Card>;
        })}
      </div>
      <Card className="ops-node-tabs-card">
        <Tabs key={site.id} items={[
          {key:'metrics',label:'主机监控',children:<div className="page-stack">
            <MetricMonitorPanel siteId={site.id} siteName={site.name}
              onAskCopilot={q=>open({siteId:site.id,telemetry:true,question:q})}/>
            {readOnly?<VisitorSiteOperations siteId={site.id} section="metrics"/>:<SiteHistoryPanel root={root} initial="metric"/>}
          </div>},
          {key:'topology',label:'拓扑与慢请求',children:<div className="page-stack">
            <Card size="small" title="服务架构与实时链路拓扑"><SiteTopologyGraph siteName={site.name} siteUrl={site.url} node={node}
              topology={topology} containers={node?.containers||topology?.containers||[]}
              onAskCopilot={q=>open({siteId:site.id,telemetry:true,question:q})}/></Card>
            <Card size="small" title="慢请求 P95 拆解"><SlowRoutesBarList httpStats={topology?.http} slowRoutes={topology?.http?.slow_routes||[]}
              onAskCopilot={row=>open({siteId:id,telemetry:true,question:'分析慢接口 '+row.path})}/></Card>
          </div>},
        ]}/>
      </Card>
    </>}
    {site&&(page==='rules'||page==='backups')&&<SiteOperationsCenter key={site.id} siteId={site.id} readOnly={readOnly} incidents={incidents} section={page}/>}
    {site&&page==='collect'&&(readOnly?<VisitorSiteOperations key={site.id} siteId={site.id} section="collect"/>:<div key={site.id} className="page-stack">
      <SiteCheckup siteId={site.id} readOnly={readOnly}/>
      {!readOnly&&<><SiteHistoryPanel root={root}/><Card size="small" title="节点配置和白名单">
        <Space wrap>
          <Link to={'/managed?site='+site.id}>查看 YAML 与 systemd 配置入口</Link>
          <Button type="link" onClick={()=>setWizard(true)}>查看本站接入清单</Button>
        </Space>
      </Card></>}
    </div>)}
    {wizard&&<AgentOnboardingWizard close={()=>setWizard(false)} existing={page==='collect'?site:undefined}
      completed={siteId=>{setSearch({site:siteId});setWizard(false);}}/>}
  </div>;
}
