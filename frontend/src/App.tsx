import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App as AntApp, Button, Drawer, Dropdown, Layout, Menu, Segmented, Space, Spin, type MenuProps } from 'antd';
import { ApiOutlined, AuditOutlined, BarChartOutlined, BellOutlined, BookOutlined, BranchesOutlined, CloudServerOutlined, CommentOutlined, ControlOutlined, DashboardOutlined, DatabaseOutlined, ExperimentOutlined, FileSearchOutlined, GlobalOutlined, LockOutlined, LogoutOutlined, MenuFoldOutlined, MenuOutlined, MenuUnfoldOutlined, RobotOutlined, SafetyCertificateOutlined, SearchOutlined, SettingOutlined, SlidersOutlined, UnorderedListOutlined } from '@ant-design/icons';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { api, post, savedAuth, saveAuth, setActivePersonalModel } from './api';
import type { Auth, Hit, SupportEntry } from './types';
import SourceDrawer from './SourceDrawer';
import Home from './Home';
import AuthPanel from './AuthPanel';
import PasswordDialog from './PasswordDialog';
import AssistantSettings, { type PersonalModel } from './AssistantSettings';
import AssistantUsage from './AssistantUsage';
import FloatingAssistant from './FloatingAssistant';
import TodoCenter from './TodoCenter';
import Capabilities from './Capabilities';
import CommandPalette from './CommandPalette';
import ErrorBoundary from './ErrorBoundary';
import { BrandMark, useThemeMode } from './themeMode';
import { AssistantContext, type AssistantRequest } from './assistantContext';
import { ControlContext, type ControlState } from './controlState';
import SystemStatus from './ui/SystemStatus';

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
const DevUiShowcase = import.meta.env.DEV ? lazy(() => import('./dev/UiShowcase')) : null;

const pages = {home:'指挥台',websites:'纳管站点',managed:'站点运维',issues:'问题中心',support:'智能维护助手',knowledge:'知识库',demo:'产品演示',operations:'待我处理',evaluation:'效果评测中心',aiopsChat:'AI 对话',aiopsConfig:'模型与系统设置',aiopsAudit:'活动记录',logs:'日志查询',events:'事件中心',nodes:'Agent 节点管理',collect:'采集与白名单',rules:'告警规则',backups:'备份管理'};
const routes: Partial<Record<keyof typeof pages, string>> = {aiopsChat:'/aiops/chat',aiopsConfig:'/aiops/config',aiopsAudit:'/aiops/audit',logs:'/observability/logs',collect:'/observability/collect',rules:'/alerts/rules'};
type Page = keyof typeof pages;

export default function App() {
  const {message,modal} = AntApp.useApp(), navigate = useNavigate(), location = useLocation();
  const {mode,toggle:toggleTheme} = useThemeMode();
  const [auth,setAuth] = useState<Auth|null>(savedAuth), [source,setSource] = useState<Hit|null>(null);
  const [healthy,setHealthy] = useState<boolean|null>(null), [drawer,setDrawer] = useState(false), [passwordOpen,setPasswordOpen] = useState(false);
  const [capabilitiesOpen,setCapabilitiesOpen]=useState(false);
  const [assistantOpen,setAssistantOpen]=useState(false), [assistantMounted,setAssistantMounted]=useState(false);
  const [assistantThread,setAssistantThread]=useState<string>();
  const [assistantSite,setAssistantSite]=useState<string>();
  const [assistantRequest,setAssistantRequest]=useState<AssistantRequest>();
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
    modal.confirm({title:next?'开启全局只读？':'解除全局只读？',
      content:next?'开启后将锁定远程服务器变更与自愈审批（不影响控制台日常配置）；已下发的动作请到活动记录查看。':'解除后，站点按各自配置恢复自动处置与审批执行。',
      okText:next?'开启只读':'解除只读',
      cancelText:'取消',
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
  const alertDot=alertCount>0&&<i className="shell-alert-dot" role="img" aria-label={alertLabel} title={alertLabel}/>;
  const section = (key:string,label:string,icon:React.ReactNode,children:MenuItem[]) =>
    ({key,label,icon,children});
  const group = (key:string,label:string,icon:React.ReactNode,keys:Page[]) =>
    section(key,label,icon,keys.filter(allowed).map(key=>item(key)));
  const menuItems: MenuProps['items'] = [
    item('home'),
    group('assets-domain','站点',<GlobalOutlined/>,['websites','nodes','collect','issues']),
    section('alerts-domain','告警与工单',<span className="shell-alert-icon"><BellOutlined aria-hidden="true"/>{alertDot}</span>,
      [{key:'incidents',label:<span className="shell-alert-label">告警历史{alertDot}</span>,icon:<SafetyCertificateOutlined/>},
        ...(allowed('operations')?[item('operations')]:[]),
        item('rules')]),
    group('aiops-domain','AI 与知识',<RobotOutlined/>,['aiopsChat','knowledge','evaluation']),
    item('logs'),

    group('system-domain','系统',<SettingOutlined/>,['aiopsAudit','backups','aiopsConfig']),
    ...(auth?.is_guest?[item('demo')]:[]),
  ];
  const navParams=new URLSearchParams(location.search);
  const selectedMenu=plainChat?'aiopsChat':page==='managed'?'incidents':page==='events'?'aiopsAudit':page;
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
    if(request?.question || request?.evidence || request?.incidentId)setAssistantThread(undefined);
  },[currentSite,auth?.is_guest]);
  useEffect(()=>{
    if(!assistantOpen)return;
    const dismiss=(event:KeyboardEvent)=>{if(event.key==='Escape')setAssistantOpen(false);};
    window.addEventListener('keydown',dismiss);
    return ()=>window.removeEventListener('keydown',dismiss);
  },[assistantOpen]);
  useEffect(()=>{
    if(!plainChat)return;
    setAssistantMounted(true);
  },[plainChat]);
  function assist(entry:SupportEntry) {
    if(auth?.is_guest&&!entry.caseId){
      setAssistantRequest({...entry,siteId:entry.siteId||currentSite});
      setAssistantMounted(true);
      navigate('/aiops/chat');
      return;
    }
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
  if(import.meta.env.DEV && DevUiShowcase && location.pathname==='/__ui') {
    return <Suspense fallback={<div className="page-loading"><Spin description="正在加载组件展示" /></div>}><DevUiShowcase /></Suspense>;
  }
  if(!auth)return <AuthPanel signedIn={setAuth}/>;
  if(legacyCase)return <Navigate to={'/demo/cases/'+encodeURIComponent(legacyCase.replace(/-incident-audit$/, '-chat'))} replace/>;
  if(parts[0]==='investigation')return <Navigate to={'/demo/sandbox'+(resourceId?'/'+resourceId:'')+location.search} replace/>;
  const roleLabel=auth.is_guest?'访客':'普通用户';
  const navigation=(
    <>
      <div className="brand shell-brand" title="OpsWarden">
        <BrandMark size={24} />
        <span className="shell-brand-copy">
          <strong className="shell-brand-name">OpsWarden</strong>
          <small className="shell-brand-sub">自托管 AI 网站守护</small>
        </span>
      </div>
      <Menu
        key={collapsed?'rail':'expanded'}
        className="shell-menu"
        mode="inline"
        inlineCollapsed={collapsed}
        selectedKeys={[selectedMenu]}
        openKeys={collapsed?undefined:openGroups}
        onOpenChange={keys=>{if(!collapsed)setOpenGroups(keys);}}
        onClick={({key})=>{if(key==='incidents'){navigate('/managed?view=incidents');setDrawer(false);}else setPage(key as Page);}}
        items={menuItems}
      />
    </>
  );
  return <ControlContext.Provider value={control}><AssistantContext.Provider value={{open:openAssistant,setSite:setAssistantSite}}><Layout className="app-layout shell-layout">
    {!mobile&&<Layout.Sider width={232} collapsedWidth={64} collapsed={collapsed} className="main-sidebar shell-sider">{navigation}</Layout.Sider>}
    <Drawer className="navigation-drawer shell-nav-drawer" open={drawer} onClose={()=>setDrawer(false)} placement="left" title="功能导航" size={264} styles={{body:{padding:0}}}>{navigation}</Drawer>
    <Layout className="shell-main"><Layout.Header className="app-header shell-header"><Space size={10} className="app-header-left shell-header-left">{mobile?<Button type="text" className="navigation-trigger shell-icon-btn" aria-label="打开功能导航" icon={<MenuOutlined />} onClick={()=>setDrawer(true)} />:<Button type="text" className="shell-icon-btn" aria-label={collapsed?'展开导航':'折叠导航'} title={collapsed?'展开导航':'折叠导航'} icon={collapsed?<MenuUnfoldOutlined/>:<MenuFoldOutlined/>} disabled={windowWidth<=1000} onClick={()=>setNavCollapsed(value=>!value)}/>}
      {page==='websites'&&resourceId?<nav className="page-breadcrumb shell-breadcrumb" aria-label="面包屑"><Link to="/websites">纳管站点</Link><span aria-hidden="true">/</span><strong aria-current="page">{resourceTitle?.id===resourceId?resourceTitle.name:'网站详情'}</strong></nav>:<nav className="page-breadcrumb shell-breadcrumb" aria-label="面包屑">{breadcrumbParent&&<><span>{breadcrumbParent}</span><span aria-hidden="true">/</span></>}<strong aria-current="page">{breadcrumbCurrent}</strong></nav>}</Space>
      <div className="shell-header-center">
        <Button className="global-search-trigger shell-search-btn" aria-label="全局搜索" icon={<SearchOutlined/>} onClick={()=>setSearchOpen(true)}><span className="shell-search-label">搜索</span><kbd>Ctrl K</kbd></Button>
      </div>
      <Space className="app-header-actions shell-header-right" size={6}>
        <SystemStatus
          healthy={healthy}
          control={control}
          canWrite={canWrite}
          onToggleGuard={toggleGuard}
          onOpenCapabilities={()=>setCapabilitiesOpen(true)}
        />
        <TodoCenter canWrite={canWrite}/>
        <span className="shell-header-divider" aria-hidden="true" />
        <Dropdown trigger={['click']} menu={{items:[
          {key:'identity',label:<span className="account-identity">{auth.username} · {roleLabel}</span>,disabled:true},
          {type:'divider' as const},
          {key:'theme',label:mode==='dark'?'浅色模式':'深色模式'},
          {key:'model',label:model?'模型设置（自带模型）':'模型设置'},
          {key:'usage',label:'今日用量'},
          {key:'capabilities',label:'查看能力状态'},
          ...(!auth.is_guest?[{key:'demo',label:'帮助与产品演示'},{key:'password',icon:<LockOutlined/>,label:'修改密码'}]:[]),
          {type:'divider' as const},
          {key:'logout',icon:<LogoutOutlined/>,label:auth.is_guest?'退出访客':'退出登录'},
        ],onClick:({key})=>{
          if(key==='theme')toggleTheme();
          if(key==='demo')setPage('demo');
          if(key==='model')setModelOpen(true);
          if(key==='usage')setUsageOpen(true);
          if(key==='capabilities')setCapabilitiesOpen(true);
          if(key==='password')setPasswordOpen(true);
          if(key==='logout')void logout();
        }}}><Button aria-label={`账号：${auth.username}`} title={`${auth.username} · ${roleLabel}`} type="text" className="account-button shell-account-btn"><span className="account-avatar shell-avatar" aria-hidden="true">{auth.username.slice(0,1).toUpperCase()}</span><span className="account-name shell-account-name">{auth.username}</span></Button></Dropdown>
      </Space>
    </Layout.Header>
    {control.global_readonly&&(
      <div className="shell-readonly-banner" role="alert">
        <span>全局只读已开启：已锁定远程服务器变更与自愈审批（不影响控制台日常配置）。</span>
        {canWrite&&<Button size="small" onClick={toggleGuard}>解除</Button>}
      </div>
    )}
    <div className="operations-surface"><Layout.Content hidden={plainChat} className={`app-content shell-content ${page==='support'||(page==='issues'&&resourceId)?'support-content':''}`}>
      <ErrorBoundary resetKey={location.pathname}><Suspense fallback={<div className="page-loading"><Spin description="正在加载工作区" /></div>}>
        {page==='home'&&<Home navigate={path=>navigate(path)} canWrite={canWrite}/>}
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
        {page==='knowledge'&&<OfficialLibrary onSource={setSource} assist={askHere}/>}
        {page==='operations'&&(canReadOperations?<Operations readOnly={!!auth.is_guest}/>:<Alert type="info" title="审批与工单" description="复核排查建议和变更风险，审批后记录处理结果。需要审批权限。"/>)}
        {page==='evaluation'&&canReadEvaluation&&<Evaluation demo={!!auth.is_guest}/>}
      </Suspense></ErrorBoundary>
    </Layout.Content>
    {plainChat ? (
      <aside className="assistant-surface is-full" aria-label="OpsWarden 运维助手">
        <Suspense fallback={<div className="page-loading"><Spin description="正在加载对话" /></div>}>
          <AssistantChat
            id={parts[2]}
            open={(id,reset)=>{
              if(reset)setAssistantRequest(undefined);
              setAssistantThread(id);
              navigate(page==='support'?(id?'/support/chat/'+id:'/support'):(id?'/aiops/chat/'+id:'/aiops/chat'));
            }}
            model={model}
            configure={()=>setModelOpen(true)}
            onSource={setSource}
            onIssues={id=>navigate('/issues/'+id)}
            request={assistantRequest}
            contextSite={currentSite}
            fullScreen
            active
          />
        </Suspense>
      </aside>
    ) : (
      <FloatingAssistant
        open={assistantOpen}
        mounted={assistantMounted}
        online={Boolean(control.online)}
        mobile={mobile}
        hideLauncher={mobile && (page === 'support' || (page === 'issues' && !!resourceId))}
        onToggle={()=>{setAssistantMounted(true);setAssistantOpen(value=>!value);}}
        onClose={()=>setAssistantOpen(false)}
      >
        <Suspense fallback={<div className="page-loading"><Spin description="正在加载助手" /></div>}>
          <AssistantChat
            id={assistantThread}
            open={(id,reset)=>{if(reset)setAssistantRequest(undefined);setAssistantThread(id);}}
            model={model}
            configure={()=>setModelOpen(true)}
            onSource={setSource}
            onIssues={id=>navigate('/issues/'+id)}
            request={assistantRequest}
            contextSite={currentSite}
            compact
            active={assistantOpen}
          />
        </Suspense>
      </FloatingAssistant>
    )}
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
    <div className="audit-pill-bar">
      <Segmented className="sys-segmented" value={events?'events':'audit'} onChange={tab=>navigate(tab==='events'?'/events':'/aiops/audit')}
        options={[{label:'运行与审批',value:'audit'},{label:'事件时间线',value:'events'}]}/>
    </div>
    {events?<EventCenter/>:<AIOpsAudit/>}
  </div>;
}
