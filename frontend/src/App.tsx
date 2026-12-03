import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App as AntApp, Button, Drawer, Dropdown, Layout, Menu, Segmented, Space, Spin, type MenuProps } from 'antd';
import { ApiOutlined, AuditOutlined, BarChartOutlined, BellOutlined, BookOutlined, BranchesOutlined, CloseOutlined, CloudServerOutlined, CommentOutlined, ControlOutlined, DashboardOutlined, DatabaseOutlined, ExperimentOutlined, FileSearchOutlined, GlobalOutlined, LockOutlined, LogoutOutlined, MenuFoldOutlined, MenuOutlined, MenuUnfoldOutlined, PushpinOutlined, RobotOutlined, SafetyCertificateOutlined, SearchOutlined, SettingOutlined, SlidersOutlined, UnorderedListOutlined } from '@ant-design/icons';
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
import { AssistantContext, type AssistantRequest } from './assistantContext';
import { ControlContext, type ControlState } from './controlState';

const ProductDemo = lazy(() => import('./ProductDemo'));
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

const pages = {home:'指挥台',websites:'纳管站点',managed:'站点运维',issues:'问题中心',support:'智能维护助手',knowledge:'知识库',demo:'产品演示',operations:'待我处理',evaluation:'效果评测中心',aiopsChat:'AI 对话',aiopsConfig:'模型与系统设置',aiopsAudit:'活动记录',logs:'日志查询',events:'事件中心',nodes:'Agent 节点管理',collect:'采集与白名单',rules:'告警规则',backups:'备份管理'};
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
      .then(value=>{if(!request.signal.aborted)setControl(value);})
      .catch(()=>{if(!request.signal.aborted)setControl(current=>({...current,unavailable:true}));});};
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
  const [openGroups,setOpenGroups]=useState<string[]>([]);
  const mobile=windowWidth<=700,collapsed=!mobile&&(windowWidth<=1000||navCollapsed);
  const parts = location.pathname.split('/').filter(Boolean), resourceId = parts[1];
  const page:Page = parts[0] === 'aiops' ? ({chat:'aiopsChat',config:'aiopsConfig',audit:'aiopsAudit'} as const)[resourceId as 'chat'|'config'|'audit'] || 'aiopsChat'
    : parts[0] === 'observability' ? resourceId==='collect'?'collect':'logs' : parts[0]==='alerts'?'rules'
    : parts[0] in pages ? parts[0] as Page : 'home';
  const plainChat = page === 'aiopsChat' || (page === 'support' && (resourceId === 'chat' || (!resourceId && !location.search)));
  const legacyCase=plainChat&&parts[2]?.startsWith('visitor-demo-')?parts[2]:undefined;
  const pinned = page==='home' && assistantPinned && windowWidth>=1160;
  const displayAssistant = plainChat ? 'full' : pinned ? 'pinned' : assistantOpen ? 'drawer' : 'hidden';
  const querySite = new URLSearchParams(location.search).get('site') || undefined;
  const currentSite=(page==='websites'?resourceId:undefined) || querySite ||
    (['home','managed','logs'].includes(page)?assistantSite:undefined);
  const fromChatId = (location.state as {fromChatId?: string} | null)?.fromChatId;
  const supportEntry = useMemo<SupportEntry>(()=>{
    const params = new URLSearchParams(location.search);
    return {pasteLogs:params.get('mode')==='paste',caseId:resourceId,siteId:params.get('site') || undefined,workflow:(params.get('workflow') || 'auto') as SupportEntry['workflow'],question:params.get('question') || undefined};
  },[resourceId,location.search]);
  const canWrite = !!auth && !auth.is_guest;
  const canReadOperations = canWrite || !!auth?.is_guest;
  const canReadEvaluation = !!auth;
  useEffect(()=>{const resize=()=>setWindowWidth(window.innerWidth);window.addEventListener('resize',resize);return()=>window.removeEventListener('resize',resize);},[]);
  useEffect(()=>{try{localStorage.setItem('opspilot.nav-collapsed',String(navCollapsed));}catch{/* 浏览器禁用存储时仍可在本次使用中折叠。 */}},[navCollapsed]);
  useEffect(()=>{if(mobile)setDrawer(false);},[mobile]);
  useEffect(()=>{const key=(event:KeyboardEvent)=>{if(auth&&(event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){event.preventDefault();setSearchOpen(value=>!value);}};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);},[auth]);
  const allowed = (key:Page) => (key !== 'evaluation' || canReadEvaluation) && (key !== 'operations' || canReadOperations);
  const icons={home:<DashboardOutlined/>,websites:<GlobalOutlined/>,managed:<CloudServerOutlined/>,issues:<UnorderedListOutlined/>,support:<CommentOutlined/>,knowledge:<BookOutlined/>,demo:<ExperimentOutlined/>,operations:<AuditOutlined/>,evaluation:<BarChartOutlined/>,aiopsChat:<CommentOutlined/>,aiopsConfig:<SlidersOutlined/>,aiopsAudit:<BranchesOutlined/>,logs:<FileSearchOutlined/>,events:<UnorderedListOutlined/>,nodes:<CloudServerOutlined/>,collect:<ApiOutlined/>,rules:<ControlOutlined/>,backups:<DatabaseOutlined/>};
  type MenuItem = NonNullable<MenuProps['items']>[number];
  const item = (key:Page,label=pages[key]): MenuItem => ({key,label,icon:icons[key]});
  const alertCount=(control.active_alerts??0)+(control.pending_approvals??0);
  const alertLabel=`${control.active_alerts??0} 条活跃告警，${control.pending_approvals??0} 条待审批`;
  const alertDot=alertCount>0&&<i className="ops-nav-alert-dot" role="img" aria-label={alertLabel} title={alertLabel}/>;
  const section = (key:string,label:string,icon:React.ReactNode,children:MenuItem[]) =>
    ({key,label,icon,children});
  const group = (key:string,label:string,icon:React.ReactNode,keys:Page[]) =>
    section(key,label,icon,keys.filter(allowed).map(key=>item(key)));
  const menuItems: MenuProps['items'] = [
    item('home'),
    group('assets-domain','站点',<GlobalOutlined/>,['websites','issues']),
    section('alerts-domain','告警与工单',<span className="ops-nav-alert-icon"><BellOutlined aria-hidden="true"/>{alertDot}</span>,
      [{key:'incidents',label:<span className="ops-nav-alert-label">告警历史{alertDot}</span>,icon:<SafetyCertificateOutlined/>},
        ...(allowed('operations')?[item('operations')]:[])]),
    group('aiops-domain','AI 与知识',<RobotOutlined/>,['aiopsChat','knowledge']),
    item('logs'),

    group('system-domain','系统',<SettingOutlined/>,['aiopsAudit','aiopsConfig']),
    ...(auth?.is_guest?[item('demo')]:[]),
  ];
  const navParams=new URLSearchParams(location.search);
  const selectedMenu=plainChat?'aiopsChat':page==='managed'&&(navParams.get('view')==='incidents'||navParams.has('incident'))?'incidents':page==='events'?'aiopsAudit':(['managed','collect','rules','nodes','backups'].includes(page)?'websites':page);
  const selectedGroupEntry=menuItems.find(entry=>entry&&'children' in entry&&entry.children?.some(child=>child?.key===selectedMenu));
  const selectedGroup=selectedGroupEntry?.key;
  const breadcrumbParent=selectedGroupEntry&&'label' in selectedGroupEntry && typeof selectedGroupEntry.label==='string'
    ? selectedGroupEntry.label
    : selectedGroup==='alerts-domain' ? '告警与工单' : undefined;
  const breadcrumbCurrent=selectedMenu==='incidents' ? '告警历史' : pages[page];
  useEffect(()=>{
    if(typeof selectedGroup==='string')setOpenGroups(current=>current.includes(selectedGroup)?current:[...current,selectedGroup]);
  },[location.key,selectedGroup]);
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
  if(legacyCase)return <Navigate to={'/demo/cases/'+encodeURIComponent(legacyCase)} replace/>;
  if(parts[0]==='investigation')return <Navigate to={'/demo/sandbox'+(resourceId?'/'+resourceId:'')+location.search} replace/>;
  const roleLabel=auth.is_guest?'访客':'普通用户';
  const navigation=<><div className="brand" title="OpsWarden"><BrandMark size={30}/><span className="brand-copy"><span className="brand-title-row"><strong>OpsWarden</strong><em className="brand-ver">v2.3</em></span><small>自托管 AI 网站守护</small></span></div>
    <Menu key={collapsed?'rail':'expanded'} mode="inline" theme="dark" inlineCollapsed={collapsed} selectedKeys={[selectedMenu]}
      openKeys={collapsed?undefined:openGroups} onOpenChange={keys=>{if(!collapsed)setOpenGroups(keys);}}
      onClick={({key})=>{if(key==='incidents'){navigate('/managed?view=incidents');setDrawer(false);}else setPage(key as Page);}} items={menuItems}/></>;
  return <ControlContext.Provider value={control}><AssistantContext.Provider value={{open:openAssistant,setSite:setAssistantSite}}><Layout className="app-layout ops-v22">
    {!mobile&&<Layout.Sider width={236} collapsedWidth={66} collapsed={collapsed} className="main-sidebar">{navigation}
      <div className="sidebar-controls"><button className={`capability-trigger ${healthy===false?'unhealthy':''}`} onClick={()=>setCapabilitiesOpen(true)} aria-label="查看能力状态" title="查看能力与连接状态"><span className="sidebar-health-row"><span className="status-dot"/><strong>{healthy===false?'服务依赖异常':healthy?'服务已就绪':'正在连接服务'}</strong></span><span className="sidebar-stack-meta">PG · Redis · Milvus · WSS</span></button></div></Layout.Sider>}
    <Drawer className="navigation-drawer" open={drawer} onClose={()=>setDrawer(false)} placement="left" title="功能导航" size={280} styles={{body:{padding:0,background:'#0c1a1e'}}}>{navigation}</Drawer>
    <Layout><Layout.Header className="app-header"><Space size={10} className="app-header-left">{mobile?<Button type="text" className="navigation-trigger" aria-label="打开功能导航" icon={<MenuOutlined />} onClick={()=>setDrawer(true)} />:<Button type="text" className="ops-header-collapse" aria-label={collapsed?'展开导航':'折叠导航'} title={collapsed?'展开导航':'折叠导航'} icon={collapsed?<MenuUnfoldOutlined/>:<MenuFoldOutlined/>} disabled={windowWidth<=1000} onClick={()=>setNavCollapsed(value=>!value)}/>}
      {page==='websites'&&resourceId?<nav className="page-breadcrumb" aria-label="面包屑"><Link to="/websites">纳管站点</Link><span aria-hidden="true">/</span><strong aria-current="page">{resourceTitle?.id===resourceId?resourceTitle.name:'网站详情'}</strong></nav>:<nav className="page-breadcrumb" aria-label="面包屑">{breadcrumbParent&&<><span>{breadcrumbParent}</span><span aria-hidden="true">/</span></>}<strong aria-current="page">{breadcrumbCurrent}</strong></nav>}
      <Button className="global-search-trigger" aria-label="全局搜索" icon={<SearchOutlined/>} onClick={()=>setSearchOpen(true)}><span>搜索</span><kbd>Ctrl K</kbd></Button></Space>
      <Space className="app-header-actions" size={8}>
        {canWrite&&<Button size="small" className={`ops-guard-btn ${control.global_readonly?'is-locked':''}`} aria-label="全局只读急停" aria-pressed={Boolean(control.global_readonly)}
          danger={control.global_readonly} disabled={control.global_readonly===undefined} onClick={toggleGuard}
          icon={<LockOutlined/>}><span className="ops-guard-label">{control.global_readonly?'全局只读: 开':'自治守护: 正常'}</span></Button>}
        <div className="ops-header-status">
          <Link to="/nodes" className={`ops-status-seg is-wss ${control.online?'is-on':''}`} title={control.last_heartbeat_at?'最近心跳 '+new Date(control.last_heartbeat_at).toLocaleString('zh-CN'):'暂无节点心跳'}>
            <i className={`ops-live-dot ${control.online?'is-on':''}`}/>
            <span>Agent {control.online??'—'}/{control.total??'—'}</span>
          </Link>
          <Link to="/knowledge" className="ops-status-seg is-kb ops-kb-version" key={control.kb_version} title={`知识库指纹 ${control.kb_version||'—'}`}>
            <span>KB {control.kb_doc_count!==undefined?`${control.kb_doc_count} 篇`:(control.kb_version||'—')}</span>
          </Link>
        </div>
        <ThemeToggleButton compact />
        <TodoCenter canWrite={canWrite}/>
        {/* 唯一的助手入口：普通页面打开上下文抽屉，对话页标记为当前页。 */}
        <Button className={`assistant-icon ${plainChat?'selected':''}`} aria-label="智能维护助手" title="智能维护助手"
          aria-current={plainChat?'page':undefined} icon={<RobotOutlined aria-hidden="true"/>} onClick={()=>plainChat?undefined:openAssistant()}>
          <span className="assistant-label">AI 助手</span>
        </Button>
        <Dropdown trigger={['click']} menu={{items:[
          {key:'identity',label:<span className="account-identity">{auth.username} · {roleLabel}</span>,disabled:true},
          {type:'divider' as const},
          {key:'model',label:model?'模型设置（自带模型）':'模型设置'}, {key:'usage',label:'今日用量'}, {key:'capabilities',label:'查看能力状态'},
          ...(!auth.is_guest?[{key:'demo',label:'帮助与产品演示'},{key:'password',icon:<LockOutlined/>,label:'修改密码'}]:[]),
          {type:'divider' as const}, {key:'logout',icon:<LogoutOutlined/>,label:auth.is_guest?'退出访客':'退出登录'},
        ],onClick:({key})=>{
          if(key==='demo')setPage('demo');
          if(key==='model')setModelOpen(true);
          if(key==='usage')setUsageOpen(true);
          if(key==='capabilities')setCapabilitiesOpen(true);
          if(key==='password')setPasswordOpen(true);
          if(key==='logout')void logout();
        }}}><Button aria-label={`账号：${auth.username}`} title={`${auth.username} · ${roleLabel}`} type="text" className="account-button"><span className="account-avatar" aria-hidden="true">{auth.username.slice(0,1).toUpperCase()}</span><span className="account-name">{auth.username}</span></Button></Dropdown>
      </Space>
    </Layout.Header>{control.global_readonly&&<Alert className="ops-readonly-banner" type="warning" showIcon title="租户处于全局只读急停，远程变更与审批已锁定"/>}<div className={`operations-surface ${pinned&&!plainChat?'has-pinned-assistant':''}`}><Layout.Content hidden={plainChat} className={`app-content ${page==='support'||(page==='issues'&&resourceId)?'support-content':''}`}>
      <ErrorBoundary resetKey={location.pathname}><Suspense fallback={<div className="page-loading"><Spin tip="正在加载工作区" /></div>}>
        {page==='home'&&<Home navigate={path=>navigate(path)} canWrite={canWrite} openPin={toggleAssistantPin} pinned={pinned}/>}
        {(page==='events'||page==='aiopsAudit')&&<AuditWorkspace events={page==='events'}/>}
        {page==='logs'&&<LogCenter readOnly={!canWrite}/>}
        {page==='aiopsConfig'&&<AIOpsConfig readOnly={!canWrite}/>}
        {(['nodes','rules','collect','backups'] as const).map(kind=>page===kind&&<NodeWorkspace key={kind} page={kind} readOnly={!canWrite}/>)}
        {page==='websites'&&<Websites onTitle={siteTitle} assist={assist} ask={askHere} knowledge={()=>setPage('knowledge')} initialId={resourceId} opened={id=>navigate('/websites/'+id)}/>}
        {page==='managed'&&<ManagedConsole readOnly={!canWrite}/>}
        {page==='issues'&&(resourceId?<PersonalSupport issueDetail entry={supportEntry} onSource={setSource} onKnowledge={()=>setPage('knowledge')} onIssues={()=>setPage('issues')} opened={id=>{if(id!==resourceId)navigate('/issues/'+id);}}/>:<Issues assist={entry=>navigate('/issues/'+entry.caseId)}/>)}
        {page==='support'&&!plainChat&&<PersonalSupport entry={supportEntry} onSource={setSource} onKnowledge={()=>setPage('knowledge')}
          onChat={()=>navigate(fromChatId?'/support/chat/'+fromChatId:'/support')} onIssues={id=>navigate(id?'/issues/'+id:'/issues')}
          opened={id=>{if(id!==resourceId)navigate(id?'/support/'+id:'/support?mode=diagnose',{state:location.state});}}/>}
        {page==='demo'&&<ProductDemo onSource={setSource} readOnly={!canWrite} drillEnabled={drillEnabled}/>}
        {page==='knowledge'&&<OfficialLibrary onSource={setSource} assist={assist}/>}
        {page==='operations'&&(canReadOperations?<Operations readOnly={!!auth.is_guest}/>:<Alert type="info" title="审批与工单" description="复核排查建议和变更风险，审批后记录处理结果。需要审批权限。"/>)}
        {page==='evaluation'&&canReadEvaluation&&<Evaluation demo={!!auth.is_guest}/>}
      </Suspense></ErrorBoundary>
    </Layout.Content>
    {(assistantMounted || displayAssistant!=='hidden')&&<aside className={`assistant-surface is-${displayAssistant}`} aria-label="OpsWarden 运维助手" hidden={displayAssistant==='hidden'}>
      {!plainChat&&<div className="assistant-surface-title"><span><BrandMark size={24}/> <strong>OpsWarden 运维助手</strong></span><Space wrap size={4}>
        {page==='home'&&windowWidth>=1160&&<Button type="text" icon={<PushpinOutlined aria-hidden="true"/>} onClick={toggleAssistantPin}>{pinned?'恢复抽屉':'钉选右侧'}</Button>}
        <Button type="text" onClick={()=>navigate('/aiops/chat'+(assistantThread?'/'+assistantThread:''))}>全屏打开</Button>
        {displayAssistant==='drawer'&&<Button type="text" icon={<CloseOutlined/>} aria-label="关闭运维助手" onClick={()=>setAssistantOpen(false)}/>}
      </Space></div>}
      <Suspense fallback={<Spin/>}><AssistantChat id={plainChat?parts[2]:assistantThread} open={id=>{
        setAssistantThread(id);
        if(plainChat)navigate(page==='support'?(id?'/support/chat/'+id:'/support'):(id?'/aiops/chat/'+id:'/aiops/chat'));
      }} model={model} configure={()=>setModelOpen(true)} onSource={setSource} onIssues={id=>navigate('/issues/'+id)}
        request={assistantRequest} contextSite={currentSite} compact={displayAssistant==='pinned'} fullScreen={plainChat} active={displayAssistant!=='hidden'}/></Suspense>
    </aside>}
  </div></Layout><SourceDrawer hit={source} close={()=>setSource(null)} ask={hit=>{setSource(null);askHere({workflow:'consult',question:`请解释资料「${hit.doc_title}」${hit.applicable_version?`（适用版本 ${hit.applicable_version}）`:''}中的检查方法、适用条件和证据要求。`});}}/><PasswordDialog open={passwordOpen} close={()=>setPasswordOpen(false)} changed={clearAuth}/>
    <Capabilities open={capabilitiesOpen} close={()=>setCapabilitiesOpen(false)} navigate={url=>navigate(url)}/>
    {modelOpen&&<AssistantSettings value={model} save={value=>{setActivePersonalModel(value);setModel(value);setModelOpen(false);}} close={()=>setModelOpen(false)}/>}
    {usageOpen&&<AssistantUsage close={()=>setUsageOpen(false)}/>}
    <CommandPalette key={auth.tenant_id+':'+auth.username} open={searchOpen} close={()=>setSearchOpen(false)} navigate={navigate} onSource={setSource} guest={!!auth.is_guest} canApprove={canReadOperations} admin={canReadEvaluation}/>
  </Layout></AssistantContext.Provider></ControlContext.Provider>;
}

function AuditWorkspace({events}:{events:boolean}) {
  const navigate=useNavigate();
  return <div className="page-stack">
    <div className="ops-pill-bar">
      <Segmented value={events?'events':'audit'} onChange={tab=>navigate(tab==='events'?'/events':'/aiops/audit')}
        options={[{label:'运行与审批',value:'audit'},{label:'事件时间线',value:'events'}]}/>
    </div>
    {events?<EventCenter/>:<AIOpsAudit/>}
  </div>;
}
