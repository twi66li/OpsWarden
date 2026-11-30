import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App as AntApp, Button, Drawer, Dropdown, Layout, Menu, Space, Spin, Tag } from 'antd';
import { BookOutlined, CloseOutlined, CommentOutlined, DashboardOutlined, ExperimentOutlined, FileSearchOutlined, GlobalOutlined, LockOutlined, LogoutOutlined, MenuFoldOutlined, MenuOutlined, MenuUnfoldOutlined, PushpinOutlined, RobotOutlined, SettingOutlined, SearchOutlined, SafetyCertificateOutlined, UnorderedListOutlined, UserOutlined } from '@ant-design/icons';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { api, post, savedAuth, saveAuth, setActivePersonalModel } from './api';
import type { Auth, Hit, SupportEntry } from './types';
import SourceDrawer from './SourceDrawer';
import Home from './Home';
import AuthPanel from './AuthPanel';
import PasswordDialog from './PasswordDialog';
import AssistantSettings, { type PersonalModel } from './AssistantSettings';
import AssistantUsage from './AssistantUsage';
import TodoCenter from './TodoCenter';
import Capabilities from './Capabilities';
import CommandPalette from './CommandPalette';
import ErrorBoundary from './ErrorBoundary';
import { BrandMark, ThemeToggleButton } from './themeMode';
import PageHero from './PageHero';
import { AssistantContext, type AssistantRequest } from './assistantContext';
import { ControlContext, type ControlState } from './controlState';

const Investigation = lazy(() => import('./Investigation'));
const Operations = lazy(() => import('./Operations'));
const Evaluation = lazy(() => import('./Evaluation'));
const OfficialLibrary = lazy(() => import('./OfficialLibrary'));
const PersonalSupport = lazy(() => import('./PersonalSupport'));
const AssistantChat = lazy(() => import('./AssistantChat'));
const Websites = lazy(() => import('./Websites'));
const Issues = lazy(() => import('./Issues'));
const ManagedConsole = lazy(() => import('./ManagedConsole'));
const EventCenter = lazy(() => import('./EventCenter'));
const LogCenter = lazy(() => import('./LogCenter'));
const AIOpsConfig = lazy(() => import('./AIOpsConfig'));
const AIOpsAudit = lazy(() => import('./AIOpsAudit'));
const NodeWorkspace = lazy(() => import('./NodeWorkspace'));

const pages = {home:'指挥台',websites:'纳管站点',managed:'站点运维',issues:'问题中心',support:'智能维护助手',knowledge:'知识库（RAG）',investigation:'故障演练',operations:'审批与工单',evaluation:'效果评测中心',aiopsChat:'AI 对话',aiopsConfig:'模型与系统设置',aiopsAudit:'运行事件 Trace',logs:'日志查询',events:'事件中心',nodes:'Agent 节点管理',collect:'采集与白名单',rules:'告警规则',backups:'备份管理'};
const routes: Partial<Record<keyof typeof pages, string>> = {aiopsChat:'/aiops/chat',aiopsConfig:'/aiops/config',aiopsAudit:'/aiops/audit',logs:'/observability/logs',collect:'/observability/collect',rules:'/alerts/rules'};
type Page = keyof typeof pages;

export default function App() {
  const {message,modal} = AntApp.useApp(), navigate = useNavigate(), location = useLocation();
  const [auth,setAuth] = useState<Auth|null>(savedAuth), [source,setSource] = useState<Hit|null>(null);
  const [healthy,setHealthy] = useState<boolean|null>(null), [drawer,setDrawer] = useState(false), [passwordOpen,setPasswordOpen] = useState(false);
  const [capabilitiesOpen,setCapabilitiesOpen]=useState(false);
  const [assistantOpen,setAssistantOpen]=useState(false), [assistantMounted,setAssistantMounted]=useState(false);
  const [assistantThread,setAssistantThread]=useState<string>();
  const [assistantSite,setAssistantSite]=useState<string>();
  const [assistantRequest,setAssistantRequest]=useState<AssistantRequest>();
  const [assistantPinned,setAssistantPinned]=useState(()=>localStorage.getItem('opspilot.assistant-pinned')==='true');
  const [model, setModel] = useState<PersonalModel | null>(null);
  const [modelOpen, setModelOpen] = useState(false), [usageOpen, setUsageOpen] = useState(false);
  const [drillEnabled,setDrillEnabled]=useState<boolean|null>(null);
  const [control,setControl]=useState<ControlState>({});
  useEffect(()=>{
    setControl({});
    if (!auth) return;
    const request=new AbortController();
    const refresh=()=>{void api<ControlState>('/api/managed/control',{signal:request.signal})
      .then(value=>{if(!request.signal.aborted)setControl(value);}).catch(()=>{});};
    const timer=window.setInterval(refresh,10000);refresh();
    window.addEventListener('opspilot:workspace-changed',refresh);
    return ()=>{request.abort();window.clearInterval(timer);window.removeEventListener('opspilot:workspace-changed',refresh);};
  },[auth]);
  function toggleGuard() {
    const next=!control.global_readonly;
    modal.confirm({title:next?'开启租户只读急停？':'解除租户只读急停？',
      content:next?'开启后，新的远程变更与审批会被拦截。已下发的动作需查看执行记录。':'解除后，站点按自身自治等级恢复处置。',
      onOk:async()=>{
        try {
          const result=await api<{global_readonly:boolean}>('/api/managed/settings',{method:'PUT',body:JSON.stringify({global_readonly:next})});
          setControl(current=>({...current,...result}));
        } catch (error) {message.error((error as Error).message);}
      }});
  }
  useEffect(()=>{
    const controller=new AbortController();
    api<{drill_enabled:boolean}>('/auth/options',{signal:controller.signal}).then(
      value=>setDrillEnabled(value.drill_enabled===true),
      ()=>{if(!controller.signal.aborted)setDrillEnabled(false);},
    );
    return ()=>controller.abort();
  },[]);
  const [searchOpen,setSearchOpen]=useState(false),[windowWidth,setWindowWidth]=useState(window.innerWidth),[resourceTitle,setResourceTitle]=useState<{id:string;name:string}|null>(null);
  const siteTitle=useCallback((id:string,name:string)=>setResourceTitle({id,name}),[]);
  const [navCollapsed,setNavCollapsed]=useState(()=>{try{return localStorage.getItem('opspilot.nav-collapsed')==='true';}catch{return false;}});
  const mobile=windowWidth<=700,collapsed=!mobile&&(windowWidth<=1000||navCollapsed);
  const parts = location.pathname.split('/').filter(Boolean), resourceId = parts[1];
  const page:Page = parts[0] === 'aiops' ? ({chat:'aiopsChat',config:'aiopsConfig',audit:'aiopsAudit'} as const)[resourceId as 'chat'|'config'|'audit'] || 'aiopsChat'
    : parts[0] === 'observability' ? resourceId==='collect'?'collect':'logs' : parts[0]==='alerts'?'rules'
    : parts[0] in pages ? parts[0] as Page : 'home';
  const plainChat = page === 'aiopsChat' || (page === 'support' && (resourceId === 'chat' || (!resourceId && !location.search)));
  const pinned = page==='home' && assistantPinned && windowWidth>=1160;
  const displayAssistant = plainChat ? 'full' : pinned ? 'pinned' : assistantOpen ? 'drawer' : 'hidden';
  const querySite = new URLSearchParams(location.search).get('site') || undefined;
  const currentSite=(page==='websites'?resourceId:undefined) || querySite ||
    (['home','managed','logs'].includes(page)?assistantSite:undefined);
  const fromChatId = (location.state as {fromChatId?: string} | null)?.fromChatId;
  const supportEntry = useMemo<SupportEntry>(()=>{
    const params = new URLSearchParams(location.search);
    return {caseId:resourceId,siteId:params.get('site') || undefined,workflow:(params.get('workflow') || 'auto') as SupportEntry['workflow'],question:params.get('question') || undefined};
  },[resourceId,location.search]);
  const canWrite = !!auth && !auth.is_guest;
  const canReadOperations = canWrite || !!auth?.is_guest;
  const canReadEvaluation = !!auth;
  useEffect(()=>{const resize=()=>setWindowWidth(window.innerWidth);window.addEventListener('resize',resize);return()=>window.removeEventListener('resize',resize);},[]);
  useEffect(()=>{try{localStorage.setItem('opspilot.nav-collapsed',String(navCollapsed));}catch{/* 浏览器禁用存储时仍可在本次使用中折叠。 */}},[navCollapsed]);
  useEffect(()=>{if(mobile)setDrawer(false);},[mobile]);
  useEffect(()=>{const key=(event:KeyboardEvent)=>{if(auth&&(event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){event.preventDefault();setSearchOpen(value=>!value);}};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);},[auth]);
  const allowed = (key:Page) => (key !== 'evaluation' || canReadEvaluation) && (key !== 'operations' || canReadOperations) && (key !== 'investigation' || drillEnabled === true);
  const icons={home:<DashboardOutlined/>,websites:<GlobalOutlined/>,managed:<SafetyCertificateOutlined/>,issues:<UnorderedListOutlined/>,support:<CommentOutlined/>,knowledge:<BookOutlined/>,investigation:<ExperimentOutlined/>,operations:<SafetyCertificateOutlined/>,evaluation:<FileSearchOutlined/>,aiopsChat:<RobotOutlined/>,aiopsConfig:<SettingOutlined/>,aiopsAudit:<FileSearchOutlined/>,logs:<FileSearchOutlined/>,events:<UnorderedListOutlined/>,nodes:<GlobalOutlined/>,collect:<SettingOutlined/>,rules:<SafetyCertificateOutlined/>,backups:<BookOutlined/>};
  const item = (key:Page,label=pages[key]) => ({key,label,icon:icons[key]});
  const group = (key:string,label:string,keys:Page[]) => ({key,label,children:keys.filter(allowed).map(key=>item(key))});
  const menuItems = [item('home'),group('aiops-domain','AI 智能体',['aiopsChat','knowledge','nodes']),
    group('observability-domain','日志与采集',['logs','collect']),
    {key:'alerts-domain',label:'告警与工单',children:[item('rules'),{key:'incidents',label:'告警历史与审批',icon:<SafetyCertificateOutlined/>},item('operations')]},
    item('backups'),group('system-domain','系统与可观测',['aiopsAudit','evaluation','aiopsConfig','investigation']),
    group('assets-domain','资产与问题',['websites','issues'])];
  function setPage(target:Page) {navigate(routes[target] || '/'+target);setDrawer(false);}
  const openAssistant = useCallback((request?: AssistantRequest)=>{
    const siteId=request?.siteId || currentSite;
    setAssistantRequest({...request,siteId});setAssistantMounted(true);setAssistantOpen(true);
    if(auth?.is_guest&&request?.question)setAssistantThread(undefined);
  },[currentSite,auth?.is_guest]);
  function toggleAssistantPin() {
    const next=!assistantPinned;
    localStorage.setItem('opspilot.assistant-pinned',String(next));
    setAssistantPinned(next);setAssistantMounted(true);setAssistantOpen(!next);
  }
  useEffect(()=>{
    if(!assistantOpen)return;
    const dismiss=(event:KeyboardEvent)=>{if(event.key==='Escape')setAssistantOpen(false);};
    window.addEventListener('keydown',dismiss);
    return ()=>window.removeEventListener('keydown',dismiss);
  },[assistantOpen]);
  useEffect(()=>{if(plainChat)setAssistantMounted(true);},[plainChat]);
  useEffect(()=>{
    if(!plainChat){setAssistantOpen(false);setAssistantRequest(undefined);}
  },[location.pathname,location.search,plainChat]);
  function assist(entry:SupportEntry) {
    const params = new URLSearchParams();if(entry.siteId)params.set('site',entry.siteId);if(entry.workflow)params.set('workflow',entry.workflow);if(entry.question)params.set('question',entry.question);if(!entry.caseId&&!params.size)params.set('mode','diagnose');
    navigate('/support'+(entry.caseId?'/'+entry.caseId:'')+(params.size?'?'+params:''));
  }
  function askHere(entry?:SupportEntry){openAssistant(entry);}
  function clearAuth() {saveAuth(null);setActivePersonalModel(null);setAuth(null);setSource(null);setPasswordOpen(false);setAssistantMounted(false);setAssistantOpen(false);setAssistantThread(undefined);setAssistantSite(undefined);setAssistantRequest(undefined);setCapabilitiesOpen(false);setSearchOpen(false);setResourceTitle(null);setModel(null);setModelOpen(false);setUsageOpen(false);}
  async function logout() {try{await post('/auth/logout');clearAuth();}catch(e){message.error((e as Error).message);}}
  useEffect(()=>{
    const unauthorized=clearAuth;window.addEventListener('opspilot:unauthorized',unauthorized);
    let readinessCheck: AbortController | undefined;
    const checkReady=()=>{
      readinessCheck?.abort();
      readinessCheck=new AbortController();
      const {signal}=readinessCheck;
      void api('/ready',{signal}).then(
        ()=>{if(!signal.aborted)setHealthy(true);},
        ()=>{if(!signal.aborted)setHealthy(false);},
      );
    };
    checkReady();window.addEventListener('focus',checkReady);if(savedAuth())api('/auth/me').catch(()=>unauthorized());
    return ()=>{readinessCheck?.abort();window.removeEventListener('opspilot:unauthorized',unauthorized);window.removeEventListener('focus',checkReady);};
  },[]);
  if(!auth)return <AuthPanel signedIn={setAuth}/>;
  const roleLabel=auth.is_guest?'访客':'普通用户';
  const navigation=<><div className="brand" title="OpsPilot"><BrandMark size={26}/><span className="brand-copy"><strong>OpsPilot</strong><small>一屏观测，全程闭环</small></span></div>
    <Menu theme="dark" mode="inline" inlineCollapsed={collapsed} defaultOpenKeys={['aiops-domain','observability-domain','alerts-domain','system-domain']} selectedKeys={[plainChat?'aiopsChat':page==='managed'&&new URLSearchParams(location.search).get('view')==='incidents'?'incidents':page]} onClick={({key})=>{if(key==='incidents'){navigate('/managed?view=incidents');setDrawer(false);}else setPage(key as Page);}} items={menuItems}/></>;
  return <ControlContext.Provider value={control}><AssistantContext.Provider value={{open:openAssistant,setSite:setAssistantSite}}><Layout className="app-layout ops-v22">
    {!mobile&&<Layout.Sider width={220} collapsedWidth={64} collapsed={collapsed} className="main-sidebar">{navigation}
      {!collapsed&&<button type="button" className="ops-sidebar-guard" onClick={()=>setCapabilitiesOpen(true)}>
        <div className="ops-sidebar-guard-head">
          <span>控制面安全底座</span>
          <span className={`ops-guard-pill ${healthy===false?'is-err':'is-ok'}`}>{healthy===false?'异常':'受保护'}</span>
        </div>
        <div className="ops-sidebar-guard-rows mono">
          <div><span>通道模式</span><strong>出站 WSS</strong></div>
          <div><span>指令护栏</span><strong>shell=False</strong></div>
          <div><span>变更校验</span><strong>Hash 防漂移</strong></div>
        </div>
      </button>}
      <div className="sidebar-controls"><button className={`capability-trigger ${healthy===false?'unhealthy':''}`} onClick={()=>setCapabilitiesOpen(true)} aria-label="查看能力状态" title="查看能力与连接状态"><span className="status-dot"/><span>{healthy===false?'服务依赖异常':healthy?'服务已就绪':'正在连接服务'}</span></button><Button type="text" aria-label={collapsed?'展开导航':'折叠导航'} title={collapsed?'展开导航':'折叠导航'} icon={collapsed?<MenuUnfoldOutlined/>:<MenuFoldOutlined/>} disabled={windowWidth<=1000} onClick={()=>setNavCollapsed(value=>!value)}/></div></Layout.Sider>}
    <Drawer className="navigation-drawer" open={drawer} onClose={()=>setDrawer(false)} placement="left" title="功能导航" size={280} styles={{body:{padding:0,background:'var(--panel)'}}}>{navigation}</Drawer>
    <Layout><Layout.Header className="app-header"><Space size="middle">{mobile&&<Button type="text" className="navigation-trigger" aria-label="打开功能导航" icon={<MenuOutlined />} onClick={()=>setDrawer(true)} />}{page==='websites'&&resourceId?<nav className="page-breadcrumb" aria-label="面包屑"><Link to="/websites">我的网站</Link><span aria-hidden="true">/</span><strong aria-current="page">{resourceTitle?.id===resourceId?resourceTitle.name:'网站详情'}</strong></nav>:<strong className="header-page-title">{pages[page]}</strong>}</Space>
      <Button className="global-search-trigger" aria-label="全局搜索" icon={<SearchOutlined/>} onClick={()=>setSearchOpen(true)}><span>搜索网站、问题、资料</span><kbd>Ctrl K</kbd></Button>
      <Space className="app-header-actions" size="small">
        <div className="ops-header-status">
          <Link to="/nodes" title={control.last_heartbeat_at?'最近心跳 '+new Date(control.last_heartbeat_at).toLocaleString('zh-CN'):'暂无节点心跳'}>
            <Tag color={control.online?'green':'default'}>WSS {control.online??'—'}/{control.total??'—'}</Tag></Link>
          <Link to="/knowledge"><Tag key={control.kb_version} className="ops-kb-version">KB {control.kb_version||'—'}</Tag></Link>
        </div>
        <Button size="small" aria-label="全局只读急停" aria-pressed={Boolean(control.global_readonly)}
          danger={control.global_readonly} disabled={!canWrite||control.global_readonly===undefined} onClick={toggleGuard}
          icon={<LockOutlined/>}><span className="ops-guard-label">{control.global_readonly?'只读中':'急停'}</span></Button>
        <ThemeToggleButton compact />
        <Button className={`assistant-icon ${plainChat?'selected':''}`} aria-label="智能维护助手" title="智能维护助手" type="primary"
          aria-current={plainChat?'page':undefined} icon={<RobotOutlined aria-hidden="true"/>} onClick={()=>setPage('aiopsChat')}>
          <span className="assistant-label">智能助手</span>
        </Button>
        <TodoCenter canWrite={canWrite}/>
        <Dropdown trigger={['click']} menu={{items:[
          {key:'identity',label:<span className="account-identity">{auth.username} · {roleLabel}</span>,disabled:true},
          {type:'divider' as const},
          ...(!auth.is_guest?[{key:'model',label:model?'模型设置（自带模型）':'模型设置'}, {key:'usage',label:'今日用量'}]:[]), {key:'capabilities',label:'查看能力状态'},
          ...(!auth.is_guest?[{key:'password',icon:<LockOutlined/>,label:'修改密码'}]:[]),
          {type:'divider' as const}, {key:'logout',icon:<LogoutOutlined/>,label:auth.is_guest?'退出访客':'退出登录'},
        ],onClick:({key})=>{
          if(key==='model')setModelOpen(true);
          if(key==='usage')setUsageOpen(true);
          if(key==='capabilities')setCapabilitiesOpen(true);
          if(key==='password')setPasswordOpen(true);
          if(key==='logout')void logout();
        }}}><Button aria-label={`账号：${auth.username}`} title={`${auth.username} · ${roleLabel}`} type="text" className="account-button" icon={<UserOutlined aria-hidden="true"/>}><span className="account-name">{auth.username}</span></Button></Dropdown>
      </Space>
    </Layout.Header>{control.global_readonly&&<Alert className="ops-readonly-banner" type="warning" showIcon title="租户处于全局只读急停，远程变更与审批已锁定"/>}<div className={`operations-surface ${pinned&&!plainChat?'has-pinned-assistant':''}`}><Layout.Content hidden={plainChat} className={`app-content ${page==='investigation'?'chat-content':''} ${page==='support'||(page==='issues'&&resourceId)?'support-content':''}`}>
      <ErrorBoundary resetKey={location.pathname}><Suspense fallback={<div className="page-loading"><Spin tip="正在加载工作区" /></div>}>
        {['websites','issues','knowledge','operations'].includes(page)&&!resourceId&&<PageHero title={pages[page]} icon={icons[page]}/> }
        {page==='home'&&<Home navigate={path=>navigate(path)} canWrite={canWrite} openPin={toggleAssistantPin} pinned={pinned}/>}
        {page==='events'&&<EventCenter/>}
        {page==='logs'&&<LogCenter readOnly={!canWrite}/>}
        {page==='aiopsConfig'&&<AIOpsConfig readOnly={!canWrite}/>}
        {page==='aiopsAudit'&&<AuditWorkspace/>}
        {(['nodes','rules','collect','backups'] as const).map(kind=>page===kind&&<NodeWorkspace key={kind} page={kind} readOnly={!canWrite}/>)}
        {page==='websites'&&<Websites onTitle={siteTitle} assist={assist} ask={askHere} knowledge={()=>setPage('knowledge')} initialId={resourceId} opened={id=>navigate('/websites/'+id)}/>}
        {page==='managed'&&<ManagedConsole readOnly={!canWrite}/>}
        {page==='issues'&&(resourceId?<PersonalSupport issueDetail entry={supportEntry} onSource={setSource} onKnowledge={()=>setPage('knowledge')} onIssues={()=>setPage('issues')} opened={id=>{if(id!==resourceId)navigate('/issues/'+id);}}/>:<Issues assist={entry=>navigate('/issues/'+entry.caseId)}/>)}
        {page==='support'&&!plainChat&&<PersonalSupport entry={supportEntry} onSource={setSource} onKnowledge={()=>setPage('knowledge')}
          onChat={()=>navigate(fromChatId?'/support/chat/'+fromChatId:'/support')} onIssues={id=>navigate(id?'/issues/'+id:'/issues')}
          opened={id=>{if(id!==resourceId)navigate(id?'/support/'+id:'/support?mode=diagnose',{state:location.state});}}/>}
        {page==='investigation'&&drillEnabled===false&&<Navigate to='/home' replace/>}
        {page==='investigation'&&drillEnabled===true&&<Investigation onSource={setSource} canApprove={canWrite} initialId={resourceId} initialRunId={new URLSearchParams(location.search).get('run')||undefined} opened={id=>{if(id!==resourceId)navigate('/investigation/'+id);}}/>}
        {page==='knowledge'&&<OfficialLibrary onSource={setSource} assist={assist}/>}
        {page==='operations'&&(canReadOperations?<Operations readOnly={!!auth.is_guest} drillEnabled={drillEnabled===true}/>:<Alert type="info" title="审批与工单" description="复核排查建议和变更风险，审批后记录处理结果。需要审批权限。"/>)}
        {page==='evaluation'&&canReadEvaluation&&<Evaluation demo={!!auth.is_guest}/>}
      </Suspense></ErrorBoundary>
    </Layout.Content>
    {(assistantMounted || displayAssistant!=='hidden')&&<aside className={`assistant-surface is-${displayAssistant}`} aria-label="OpsPilot 运维助手" hidden={displayAssistant==='hidden'}>
      <div className="assistant-surface-title"><span><BrandMark size={25}/> <strong>OpsPilot 运维助手</strong></span><Space wrap size={4}>
        {page==='home'&&windowWidth>=1160&&<Button type="text" icon={<PushpinOutlined aria-hidden="true"/>} onClick={toggleAssistantPin}>{pinned?'恢复抽屉':'钉选右侧'}</Button>}
        {!plainChat&&<Button type="text" onClick={()=>navigate('/aiops/chat'+(assistantThread?'/'+assistantThread:''))}>全屏打开</Button>}
        {displayAssistant==='drawer'&&<Button type="text" icon={<CloseOutlined/>} aria-label="关闭运维助手" onClick={()=>setAssistantOpen(false)}/>}
      </Space></div>
      <Suspense fallback={<Spin/>}><AssistantChat id={plainChat?parts[2]:assistantThread} open={id=>{
        setAssistantThread(id);
        if(plainChat)navigate(page==='support'?(id?'/support/chat/'+id:'/support'):(id?'/aiops/chat/'+id:'/aiops/chat'));
      }} model={model} configure={()=>setModelOpen(true)} onSource={setSource} onIssues={id=>navigate('/issues/'+id)}
        request={assistantRequest} contextSite={currentSite} compact={displayAssistant==='pinned'} active={displayAssistant!=='hidden'}/></Suspense>
    </aside>}
    {!plainChat&&<button type="button" className={`assistant-fab ${page==='support'||(page==='issues'&&resourceId)?'is-on-conversation':''}`}
      onClick={()=>openAssistant()} aria-label="打开运维助手" title="打开运维助手"><BrandMark size={29}/><i className={healthy?'online':''}/></button>}
  </div></Layout><SourceDrawer hit={source} close={()=>setSource(null)} ask={hit=>{setSource(null);askHere({workflow:'consult',question:`请解释资料「${hit.doc_title}」${hit.applicable_version?`（适用版本 ${hit.applicable_version}）`:''}中的检查方法、适用条件和证据要求。`});}}/><PasswordDialog open={passwordOpen} close={()=>setPasswordOpen(false)} changed={clearAuth}/>
    <Capabilities open={capabilitiesOpen} close={()=>setCapabilitiesOpen(false)} navigate={url=>navigate(url)}/>
    {modelOpen&&<AssistantSettings value={model} save={value=>{setActivePersonalModel(value);setModel(value);setModelOpen(false);}} close={()=>setModelOpen(false)}/>}
    {usageOpen&&<AssistantUsage close={()=>setUsageOpen(false)}/>}
    <CommandPalette key={auth.tenant_id+':'+auth.username} open={searchOpen} close={()=>setSearchOpen(false)} navigate={navigate} onSource={setSource} guest={!!auth.is_guest} canApprove={canReadOperations} admin={canReadEvaluation} drillEnabled={drillEnabled===true}/>
  </Layout></AssistantContext.Provider></ControlContext.Provider>;
}

function AuditWorkspace() {
  const [events,setEvents]=useState(false);
  return <div className="page-stack"><Space wrap><Button type={!events?'primary':'default'} onClick={()=>setEvents(false)}>运行审计</Button>
    <Button type={events?'primary':'default'} onClick={()=>setEvents(true)}>事件时间线</Button></Space>
    {events?<EventCenter/>:<AIOpsAudit/>}</div>;
}
