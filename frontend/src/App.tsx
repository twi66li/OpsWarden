import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App as AntApp, Button, Drawer, Dropdown, Layout, Menu, Space, Spin } from 'antd';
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

const pages = {home:'运行态势',websites:'纳管站点与 Agent',managed:'站点态势',issues:'问题中心',support:'智能维护助手',knowledge:'知识库与手册',investigation:'故障演练',operations:'审批与工单',evaluation:'评测记录',aiopsChat:'智能助手',aiopsConfig:'智能体配置',aiopsAudit:'智能体审计',logs:'日志中心',events:'事件中心'};
const routes: Partial<Record<keyof typeof pages, string>> = {aiopsChat:'/aiops/chat',aiopsConfig:'/aiops/config',aiopsAudit:'/aiops/audit',logs:'/observability/logs'};
type Page = keyof typeof pages;

export default function App() {
  const {message} = AntApp.useApp(), navigate = useNavigate(), location = useLocation();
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
    : parts[0] === 'observability' ? 'logs' : parts[0] in pages ? parts[0] as Page : 'home';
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
  const canReadEvaluation = !!auth?.is_guest;
  useEffect(()=>{const resize=()=>setWindowWidth(window.innerWidth);window.addEventListener('resize',resize);return()=>window.removeEventListener('resize',resize);},[]);
  useEffect(()=>{try{localStorage.setItem('opspilot.nav-collapsed',String(navCollapsed));}catch{/* 浏览器禁用存储时仍可在本次使用中折叠。 */}},[navCollapsed]);
  useEffect(()=>{if(mobile)setDrawer(false);},[mobile]);
  useEffect(()=>{const key=(event:KeyboardEvent)=>{if(auth&&(event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){event.preventDefault();setSearchOpen(value=>!value);}};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);},[auth]);
  const allowed = (key:Page) => (key !== 'evaluation' || canReadEvaluation) && (key !== 'operations' || canReadOperations) && (key !== 'investigation' || drillEnabled === true);
  const icons={home:<DashboardOutlined/>,websites:<GlobalOutlined/>,managed:<SafetyCertificateOutlined/>,issues:<UnorderedListOutlined/>,support:<CommentOutlined/>,knowledge:<BookOutlined/>,investigation:<ExperimentOutlined/>,operations:<SafetyCertificateOutlined/>,evaluation:<FileSearchOutlined/>,aiopsChat:<RobotOutlined/>,aiopsConfig:<SettingOutlined/>,aiopsAudit:<FileSearchOutlined/>,logs:<FileSearchOutlined/>,events:<UnorderedListOutlined/>};
  const item = (key:Page,label=pages[key]) => ({key,label,icon:icons[key]});
  const group = (key:string,label:string,keys:Page[]) => ({key,label,children:keys.filter(allowed).map(key=>item(key))});
  const menuItems = [item('home'),group('aiops-domain','AIOps',['aiopsChat','knowledge','aiopsConfig','aiopsAudit']),
    {key:'observability-domain',label:'可观测性',children:[item('managed'),{key:'incidents',label:'告警与自愈',icon:<SafetyCertificateOutlined/>},item('logs')]},
    group('events-domain','事件与资产',['events','websites','issues']),
    group('records-domain','工作记录',['operations','investigation','evaluation'])];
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
    <Menu mode="inline" inlineCollapsed={collapsed} defaultOpenKeys={['aiops-domain','observability-domain','events-domain']} selectedKeys={[plainChat?'aiopsChat':page==='managed'&&new URLSearchParams(location.search).get('view')==='incidents'?'incidents':page]} onClick={({key})=>{if(key==='incidents'){navigate('/managed?view=incidents');setDrawer(false);}else setPage(key as Page);}} items={menuItems}/></>;
  return <AssistantContext.Provider value={{open:openAssistant,setSite:setAssistantSite}}><Layout className="app-layout">
    {!mobile&&<Layout.Sider width={212} collapsedWidth={64} collapsed={collapsed} className="main-sidebar">{navigation}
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
      <Space className="app-header-actions" size="small"><ThemeToggleButton compact />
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
    </Layout.Header><div className={`operations-surface ${pinned&&!plainChat?'has-pinned-assistant':''}`}><Layout.Content hidden={plainChat} className={`app-content ${page==='investigation'?'chat-content':''} ${page==='support'||(page==='issues'&&resourceId)?'support-content':''}`}>
      <ErrorBoundary resetKey={location.pathname}><Suspense fallback={<div className="page-loading"><Spin tip="正在加载工作区" /></div>}>
        {['websites','issues','knowledge','operations'].includes(page)&&!resourceId&&<PageHero title={pages[page]} icon={icons[page]}/> }
        {page==='home'&&<Home navigate={path=>navigate(path)} canWrite={canWrite} openPin={toggleAssistantPin} pinned={pinned}/>}
        {page==='events'&&<EventCenter/>}
        {page==='logs'&&<LogCenter readOnly={!canWrite}/>}
        {page==='aiopsConfig'&&<AIOpsConfig readOnly={!canWrite}/>}
        {page==='aiopsAudit'&&<AIOpsAudit/>}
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
  </Layout></AssistantContext.Provider>;
}
