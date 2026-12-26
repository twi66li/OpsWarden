import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import type { AgentEvent, PersonalCase, ChatMessage, Site } from '../src/types';
import type { EvidenceSummaryData, MaintenanceTodo } from '../src/types';

// 使用真实生产构建和固定接口夹具检查界面，不连接部署环境或调用模型。
test.use({baseURL:'http://opspilot.test'});
const dist = resolve(process.env.OPSPILOT_TEST_DIST || 'dist');
const now='2026-11-13T04:00:00Z';
const record:PersonalCase={id:'design-case',title:'结算接口返回 502',status:'investigating',kind:'problem',created_at:now,updated_at:now,site_id:'design-site',site_name:'个人网站',severity:'P1',problem:{endpoint:'/orders'},evidence:[]};
const history:ChatMessage[]=[{role:'user',content:'结算接口返回 502，下一步怎么检查？'},{role:'assistant',content:'先核对同一时间的上游日志。'}];
const site:Site={id:'design-site',name:'个人网站',url:'https://example.com',framework:'FastAPI',deployment:'Docker Compose',database:'PostgreSQL 16',versions:'Python 3.12',notes:'发布后优先核对结算接口',doc_ids:['design-guide'],problem_count:4,open_count:2};
const siteDetail={...site,documents:[{id:'design-guide',title:'结算服务维护手册',source:'private',chunk_count:12}],cases:[
  record,
  {...record,id:'waiting-case',title:'等待检查数据库连接',status:'awaiting_results'},
  {...record,id:'resolved-case',title:'连接池配置已修复',status:'user_resolved'},
  {...record,id:'archived-case',title:'已归档但尚未确认解决',archived:true},
]};
const diagnosis:PersonalCase={...record,revision:1,evidence:[{id:'E1',label:'已提交的应用日志',kind:'initial',text:Array.from({length:70},(_,index)=>index===44?'QueuePool limit reached':`application log line ${index+1}`).join('\n'),collected_at:now,submitted_at:now}],report:{workflow:'diagnose',summary:'提交日志显示连接等待超时，根因仍需核对。',observations:[{evidence_id:'E1',line_start:45,line_end:46,meaning:'这两行记录了连接等待超时，尚不能证明连接泄漏。',quote:'QueuePool limit reached\napplication log line 46'}],hypotheses:['连接可能没有及时释放'],missing_info:['同一时间的活跃连接数'],steps:[{location:'应用服务器',action:'docker logs app --tail 100',normal:'可看到同一时间的完整请求记录',abnormal:'记录退出原因与错误时间',risk:'只读',rollback:''}],references:[1],verification:{verdict:'inconclusive',evidence_ids:['E1'],reason:'尚未提供操作后的新样本'}},report_hits:[{chunk_id:'official-pool',doc_id:'official-guide',doc_title:'连接等待超时说明',text:'资料用于理解连接等待，不代表本次根因。',source:'https://docs.example.test/pool',source_kind:'official',citation_id:1,checked_at:'2026-11-14',applicable_version:'测试环境'}]};

async function fixture(page:Page,{signedIn=true,role='viewer',tenantId='design',item=record,messages=history,guest=false}:{signedIn?:boolean;role?:string;tenantId?:string;item?:PersonalCase;messages?:ChatMessage[];guest?:boolean}={}) {
  const auth={access_token:'design-fixture',username:'design_user',role,tenant_id:tenantId,is_guest:guest};
  if(signedIn)await page.addInitScript(value=>sessionStorage.setItem('opspilot.auth',JSON.stringify(value)),auth);
  await page.route('**/*',async route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if(path.startsWith('/assets/'))return route.fulfill({path:resolve(dist,'assets',basename(path))});
    let value:unknown;
    if(path==='/auth/options')value={registration_enabled:false,drill_enabled:true};
    else if(path.startsWith('/auth/'))value=auth;
    else if(path==='/ready')value={status:'ready'};
    else if(path==='/api/assistant/conversations')value=[];
    else if(path==='/api/workspace/cases')value={items:[item],total:1,page:1,page_size:10};
    else if(path==='/api/workspace/sites')value={items:[site],total:1,page:1,page_size:6};
    else if(path==='/api/workspace/approvals')value={items:[],total:0,page:1,page_size:1};
    else if(path==='/api/maintenance/todos')value={items:[]};
    else if(path==='/api/maintenance/activity')value={events:[]};
    else if(path==='/api/managed/incidents'||path==='/api/managed/overview')value=[];
    else if(path==='/api/support/sites')value=[site];
    else if(path==='/api/support/scenarios')value=JSON.parse(await readFile(resolve('../app/knowledge/scenarios.json'),'utf8'));
    else if(path==='/api/support/library')value=[{doc_id:'design-guide',title:'连接等待超时指南',product:'SQLAlchemy',applicable_version:'2.x',checked_at:'2026-11-14',url:'https://docs.example.test/pool',content:'核对超时日志与实际连接使用情况。'}];
    else if(path===`/api/support/sites/${site.id}`)value=siteDetail;
    else if(path==='/api/support/private-documents')value=siteDetail.documents;
    // 真实问题详情不含标题；标题由会话接口返回。
    else if(path==='/api/support/cases'||path===`/api/support/cases/${item.id}`){const {title,...detail}=item;value=detail;}
    else if(path===`/api/sessions/${item.id}`)value={id:item.id,title:item.title,messages};
    else if(path.endsWith('/timeline'))value={events:[{id:1,kind:'case_created',at:now,detail:{}}]};
    else if(path==='/api/agent/runs/design-run/cancel')value={status:'cancel_requested'};
    else if(path==='/api/agent/runs/design-run')value={status:'cancelled'};
    else if(!path.startsWith('/api/'))return route.fulfill({contentType:'text/html',body:await readFile(resolve(dist,'index.html'),'utf8')});
    else return route.fulfill({status:404,json:{detail:'未定义的界面测试接口：'+path}});
    return route.fulfill({json:value});
  });
}

async function noOverflow(page:Page) {
  const layout=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,overflow:[...document.querySelectorAll('body *')].filter(node=>{const box=node.getBoundingClientRect();return box.width>0&&box.right>innerWidth+1;}).slice(0,8).map(node=>({class:node.className,right:node.getBoundingClientRect().right}))}));
  expect(layout.scroll,JSON.stringify(layout.overflow)).toBeLessThanOrEqual(layout.width);
}

test('监控按实际时距切换四档并保留断采空白',async({page})=>{
  await fixture(page);
  const ranges:Record<string,number>={'30m':30,'1h':60,'24h':1440,'7d':10080};
  await page.route('**/metrics-series?*',route=>{
    const range=new URL(route.request().url()).searchParams.get('range')!;
    const at=(ratio:number)=>new Date(Date.parse(now)-ranges[range]*60000*(1-ratio)).toISOString();
    const panel={title:'CPU',unit:'%',series:[{name:'cpu',mean:18.5,samples:400,points:[[at(0),15],[at(.1),23],[at(.9),34],[at(1),40]],gap_starts:[at(.9)]}]};
    return route.fulfill({json:{site_id:site.id,source:'live',range,from:at(0),until:now,
      panels:{cpu:panel,memory:{...panel,title:'内存'},latency:{...panel,title:'探针'},disk:{...panel,title:'系统盘'}}}});
  });
  await page.goto('/websites/design-site');
  const bar=page.getByRole('tablist',{name:'监控时间范围'});
  await expect(bar.getByRole('tab')).toHaveText(['30分钟','1小时','24小时','7天']);
  for(const [label,key] of [['30分钟','30m'],['1小时','1h'],['24小时','24h'],['7天','7d']]){
    const response=page.waitForResponse(r=>r.url().endsWith('metrics-series?range='+key));
    await bar.getByRole('tab',{name:label,exact:true}).click();
    await response;
    const path=page.getByRole('img',{name:'CPU趋势折线图'}).locator('path[stroke]');
    await expect(path).toHaveAttribute('d',/^M54\.0,.*L95\.0,.*M423\.0,.*L464\.0,/);
  }
  await page.getByRole('button',{name:'放大查看 CPU'}).click();
  await expect(page.getByRole('dialog').getByText('400',{exact:true})).toBeVisible();
  await expect(page.getByRole('dialog').getByText('18.5%',{exact:true})).toBeVisible();
});

test('恢复历史时按最后一轮还原目标站点和只分析权限',async({page})=>{
  await fixture(page,{role:'user'});
  await page.route('**/api/support/sites',route=>route.fulfill({json:[site,{...site,id:'other',name:'乙站'}]}));
  await page.route('**/api/assistant/conversations',route=>route.fulfill({json:[{id:'a',title:'甲站历史'},{id:'b',title:'乙站历史'}]}));
  for(const [id,target] of [['a',site.id],['b','other']]) {
    await page.route('**/api/assistant/conversations/'+id,route=>route.fulfill({json:{
      messages:[{role:'assistant',content:'来自'+id,meta:{managed_site_id:target,allow_actions:id==='b'}}],
    }}));
  }
  await page.goto('/aiops/chat/b');
  await expect(page.getByRole('button',{name:'提工单',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'对话历史'}).click();
  await page.getByRole('button',{name:'甲站历史',exact:true}).click();
  await expect(page.getByText('来自a')).toBeVisible();
  await expect(page.locator('.chat-site-select')).toContainText(site.name);
  await expect(page.getByRole('switch',{name:'只分析'})).toBeChecked();
  await expect(page.getByRole('button',{name:'提工单',exact:true})).toHaveCount(0);
});

test('助手重试按实际排查模式、提案权限和证据复用编号',async({page})=>{
  await fixture(page,{role:'user'});
  const turns:{request_id:string;mode:string;allow_actions:boolean;evidence?:string}[]=[];
  const messages=['样本甲','样本乙'].map(text=>({role:'assistant',content:text,meta:{
    managed_site_id:site.id,trace:{steps:[],tools:[],status:'failed',retry_evidence:text},
  }}));
  await page.route('**/api/assistant/conversations/retry',route=>route.fulfill({json:{messages}}));
  await page.route('**/api/managed/sites/design-site/assist',route=>{
    turns.push(route.request().postDataJSON());
    return route.fulfill({status:503,json:{detail:'模拟中断 '+turns.length}});
  });
  await page.goto('/aiops/chat/retry?site=design-site');
  await page.getByLabel('给维护助手发消息').fill('检查服务');
  const send=page.getByRole('button',{name:'发送',exact:true});
  const attempt=async(button:typeof send)=>{
    const next=turns.length+1;
    await button.click();
    await expect(page.getByText('模拟中断 '+next,{exact:true})).toBeVisible();
  };
  await attempt(send);
  await attempt(send);
  await page.getByRole('switch',{name:'只分析'}).click();
  await attempt(send);
  await page.getByRole('switch',{name:'站点实时排查'}).click();
  await attempt(send);
  const interpret=page.getByRole('button',{name:'仅重新解读已采集证据'});
  await attempt(interpret.first());
  await attempt(interpret.last());
  expect(turns[0].request_id).toBe(turns[1].request_id);
  expect(new Set(turns.map(turn=>turn.request_id)).size).toBe(5);
  expect(turns[2].allow_actions).toBe(false);
  expect(turns[3].mode).not.toBe(turns[2].mode);
  expect(turns.slice(4).map(turn=>turn.evidence)).toEqual(['样本甲','样本乙']);
});

test('切换访客历史时取消在途示例，保留正文和缓存',async({page})=>{
  await fixture(page,{role:'guest',guest:true});
  await page.addInitScript(()=>sessionStorage.setItem('opspilot.visitor-chat',JSON.stringify({
    messages:[],archive:[{messages:[{role:'user',content:'之前的对话'}],siteId:'design-site'}],
  })));
  let release=()=>{};
  const ready=new Promise<void>(resolve=>{release=resolve;});
  const url='**/api/support/library/official-cascade-502-startup-config-regression';
  await page.route(url,async route=>{await ready;await route.fulfill({json:{text:'迟到的手册'}});});
  await page.goto('/aiops/chat');
  await expect(page.getByText('个人网站',{exact:true})).toBeVisible();
  const loading=page.waitForRequest(url);
  await page.getByRole('button',{name:/新版本配置导致启动失败/}).click();
  const request=await loading;
  const cancelled=page.waitForEvent('requestfailed',req=>req===request);
  try{
    await page.getByRole('button',{name:'对话历史'}).click();
    await page.getByRole('button',{name:'之前的对话'}).click();
    await cancelled;
  }finally{release();}
  await expect(page.getByRole('article')).toHaveText('之前的对话');
  expect(await page.evaluate(()=>JSON.parse(sessionStorage.getItem('opspilot.visitor-chat')!).messages))
    .toEqual([{role:'user',content:'之前的对话'}]);
});

test('工单卡片等待指标时继续轮询，失败可刷新，复测通过后停止',async({page})=>{
  await fixture(page,{role:'user'});
  await page.clock.install();
  const ticket={id:'ticket-m',incident_id:'metric',action:'restart_container',params:{target:'app'},
    expected_state_hash:'sample',status:'running',result:{}};
  await page.route('**/api/assistant/conversations/check',route=>route.fulfill({json:{
    messages:[{role:'assistant',content:'请核对',meta:{approval_tickets:[ticket]}}],
  }}));
  let calls=0;
  await page.route('**/api/managed/incidents/metric',route=>{
    calls++;
    if(calls===2||calls===3)return route.fulfill({status:503,json:{}});
    return route.fulfill({json:{status:calls===1?'needs_review':'resolved',
      ticket:{...ticket,status:calls===1?'awaiting_metric':'succeeded'}}});
  });
  await page.goto('/aiops/chat/check');
  const card=page.getByRole('region',{name:'受控自愈审批工单'});
  await expect(card).toContainText('等待原告警指标窗口复测');
  await page.clock.fastForward(11000);
  await expect.poll(()=>calls).toBe(2);
  await page.clock.fastForward(11000);
  await expect(card.getByRole('alert')).toContainText('工单状态更新失败');
  await card.getByRole('button',{name:'重新刷新'}).click();
  await expect(card).toContainText('复测通过');
  await expect(card.getByRole('alert')).toHaveCount(0);
  await page.clock.fastForward(30000);
  expect(calls).toBe(4);
});

test('动作执行后中断时复测摘要提示人工核对',async({page})=>{
  await fixture(page,{role:'user'});
  await page.route('**/api/managed/incidents/interrupted',route=>route.fulfill({json:{
    id:'interrupted',site_id:site.id,site_name:site.name,kind:'application',severity:'P1',
    classification:'服务异常',status:'needs_review',ticket:{id:'ticket-i',action:'restart_container',
      params:{target:'app'},status:'uncertain',expected_state_hash:'sample',result:{trace:[
        {phase:'execution'},{phase:'interrupted',message:'执行中断，请人工核对现场'},
      ]}},
  }}));
  await page.goto('/managed?incident=interrupted');
  const step=page.locator('.case-thread-item').filter({has:page.getByText('复测',{exact:true})});
  await expect(step).toContainText('执行中断，请人工核对现场');
  await expect(step).not.toContainText('等待双次外部复测');
});

test('访客中途断线保留编号，确认重新提问后才使用新额度',async({page})=>{
  await fixture(page,{role:'guest',guest:true});
  const ids:string[]=[];
  await page.route('**/api/managed/sites/design-site/assist',route=>{
    ids.push(route.request().postDataJSON().request_id);
    if(ids.length===1)return route.fulfill({contentType:'text/event-stream',body:'data: {"type":"token","text":"部分回答"}\n\n'});
    if(ids.length<=3)return route.fulfill({status:409,json:{detail:'此问题已提交，请勿重复发送'}});
    return route.fulfill({contentType:'text/event-stream',body:'data: {"type":"token","text":"新的回答"}\n\ndata: {"type":"done"}\n\n'});
  });
  await page.goto('/aiops/chat');
  await page.getByLabel('给维护助手发消息').fill('检查站点');
  const send=page.getByRole('button',{name:'发送',exact:true});
  await send.click();
  await expect(page.getByText(/原样重发以核对提交状态/)).toBeVisible();
  await send.click();
  const dialog=page.getByRole('dialog').filter({hasText:'是否重新提问'});
  await expect(dialog).toContainText('使用 1 次平台问答额度');
  await dialog.getByRole('button',{name:/取\s*消/}).click();
  await expect(dialog).toHaveCount(0);
  expect(ids).toEqual([ids[0],ids[0]]);
  await send.click();
  await dialog.getByRole('button',{name:'重新提问'}).click();
  await expect(page.getByText('新的回答',{exact:true})).toBeVisible();
  expect(ids).toHaveLength(4);
  expect(ids[2]).toBe(ids[0]);
  expect(ids[3]).not.toBe(ids[0]);
});

test('普通聊天切换为站点助手后阻止发送已输入的超长文本',async({page})=>{
  await fixture(page,{role:'user'});
  await page.goto('/aiops/chat');
  const input=page.getByLabel('给维护助手发消息');
  await expect(input).toHaveAttribute('maxlength','8000');
  await input.fill('问'.repeat(2001));
  await page.locator('.chat-site-select').click();
  await page.locator('.ant-select-dropdown:visible').getByText(site.name,{exact:true}).click();
  await expect(input).toHaveAttribute('maxlength','2000');
  await input.press('Enter');
  await expect(page.getByText(/当前提问最多支持 2000 字/)).toBeVisible();
  await expect(input).toHaveValue('问'.repeat(2001));
});

for(const status of ['pending','rejected'])test('手动提案断线重试复用编号并显示实际状态 '+status,async({page})=>{
  await fixture(page,{role:'user'});
  const ticket={id:'ticket-a',incident_id:'alert-a',action:'restart_container',params:{target:'app'},
    expected_state_hash:'sample',status,result:{},site_id:site.id,site_name:site.name};
  const ids:string[]=[];
  await page.route('**/api/managed/sites/design-site/agent',route=>route.fulfill({json:{
    online:true,containers:[{name:'app',status:'running'}],
  }}));
  await page.route('**/api/assistant/conversations/thread-a',route=>route.fulfill({json:{
    messages:ids.length?[{role:'assistant',content:'待核对',meta:{approval_tickets:[ticket]}}]:[],
  }}));
  await page.route('**/api/managed/sites/design-site/chat-approval',route=>{
    ids.push(route.request().postDataJSON().request_id);
    return ids.length===1?route.abort():route.fulfill({json:ticket});
  });
  await page.route('**/api/managed/incidents/alert-a',route=>route.fulfill({json:{status:'awaiting_approval',ticket}}));
  await page.route('**/api/managed/approvals/ticket-a/decision',route=>route.fulfill({json:{...ticket,status:'expired'}}));
  await page.goto('/aiops/chat/thread-a?site=design-site');
  await page.getByRole('button',{name:'提工单',exact:true}).click();
  await expect(page.getByText('目标站点 · '+site.name)).toBeVisible();
  const submit=page.getByRole('button',{name:'生成审批工单'});
  await submit.click();
  await expect.poll(()=>ids.length).toBe(1);
  await submit.click();
  const card=page.getByRole('region',{name:'受控自愈审批工单'});
  await expect(card).toBeVisible();
  expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(ids).toEqual([ids[0],ids[0]]);
  if(status==='pending'){
    await card.getByRole('button',{name:'批准执行'}).click();
    await expect(page.getByText('审批单已过期，本次操作未生效')).toBeVisible();
  }else{
    await expect(page.getByText('审批单状态：已拒绝',{exact:true})).toBeVisible();
    await expect(page.getByText(/已生成审批工单，请核对/)).toHaveCount(0);
  }
  await expect(card.getByRole('button',{name:'批准执行'})).toHaveCount(0);
});

test('助手切换绑定站点时同步隐藏原告警审批和快照',async({page})=>{
  await fixture(page,{role:'user'});
  const second={...site,id:'second-site',name:'备用网站'};
  const ticket={id:'ticket-a',incident_id:'alert-a',action:'restart_container',params:{target:'orders-app'},
    expected_state_hash:'sample',status:'pending',result:{}};
  await page.route('**/api/support/sites',route=>route.fulfill({json:[site,second]}));
  await page.route('**/api/managed/incidents/alert-a',route=>route.fulfill({json:{
    id:'alert-a',site_id:site.id,site_name:site.name,classification:'应用不可用',kind:'application',
    severity:'P1',status:'awaiting_approval',snapshot_available:true,ticket,
  }}));
  await page.goto('/managed?incident=alert-a');
  await page.getByRole('button',{name:'交给助手分析'}).click();
  const card=page.getByRole('region',{name:'关联告警与审批'});
  const snapshot=page.getByText('使用故障证据快照',{exact:true});
  const select=page.locator('.chat-site-select');
  await expect(card).toContainText(site.name);
  await expect(snapshot).toBeVisible();
  await select.click();
  await page.locator('.ant-select-dropdown:visible').getByText(second.name,{exact:true}).click();
  await expect(card).toHaveCount(0);
  await expect(snapshot).toHaveCount(0);
  await select.click();
  await page.locator('.ant-select-dropdown:visible').getByText(site.name,{exact:true}).click();
  await expect(snapshot).toBeVisible();
  await card.getByRole('button',{name:'批准执行'}).click();
  const dialog=page.getByRole('dialog').filter({hasText:'批准执行此操作'});
  await expect(dialog).toContainText(site.name);
  await expect(dialog).toContainText(ticket.params.target);
});

test('助手切换站点后粘贴日志不会写入原站点的问题',async({page})=>{
  await fixture(page,{role:'user'});
  const second={...site,id:'second-site',name:'备用网站'};
  await page.route('**/api/support/sites',route=>route.fulfill({json:[site,second]}));
  await page.route('**/api/assistant/conversations/switch',route=>route.fulfill({json:{
    messages:[{role:'assistant',content:'原站点诊断',meta:{case_id:record.id,workflow:'diagnose'}}],
    cases:{[record.id]:record},
  }}));
  const diagnose='**/api/assistant/conversations/switch/diagnose';
  await page.route(diagnose,route=>route.fulfill({status:409,json:{detail:'仅检查提交内容'}}));
  await page.goto('/aiops/chat/switch');
  const select=page.locator('.chat-site-select');
  await expect(select).toContainText(site.name);
  await select.click();
  await page.locator('.ant-select-dropdown:visible').getByText(second.name,{exact:true}).click();
  await page.getByRole('textbox',{name:'给维护助手发消息'}).fill('ERROR\nGET /payments\nHTTP 503');
  const sent=page.waitForRequest(diagnose);
  await page.getByRole('button',{name:'作为证据诊断'}).click();
  expect((await sent).postDataJSON()).toMatchObject({site_id:second.id,case_id:null});
});

test('助手失去执行权时显示中止且不再读取已删除会话',async({page})=>{
  await fixture(page,{role:'user'});
  let reads=0;
  await page.route('**/api/assistant/conversations/old',route=>{
    reads++;
    return route.fulfill({json:{messages:[]}});
  });
  await page.route('**/api/managed/sites/design-site/assist',route=>route.fulfill({
    contentType:'text/event-stream',body:'data: {"type":"done","summary":{"status":"cancelled"}}\n\n',
  }));
  await page.goto('/aiops/chat/old?site=design-site');
  await page.getByLabel('给维护助手发消息').fill('检查服务');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  await expect(page.getByText('已中止',{exact:true})).toBeVisible();
  expect(reads).toBe(1);
});

for(const assistant of [false,true])test('审批后忽略迟到的待审批轮询 '+(assistant?'助手':'告警详情'),async({page})=>{
  await fixture(page,{role:'user'});
  await page.clock.install();
  const ticket={id:'ticket-r',incident_id:'race',action:'restart_container',params:{target:'app'},
    expected_state_hash:'sample',status:'pending',result:{}};
  const incident={id:'race',site_id:site.id,site_name:site.name,classification:'应用不可用',
    kind:'application',severity:'P1',status:'awaiting_approval',ticket};
  let release=()=>{},hold=false,calls=0;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const path='**/api/managed/incidents/race';
  await page.route(path,async route=>{
    if(hold){calls++;await gate;}
    await route.fulfill({json:incident});
  });
  await page.route('**/api/managed/approvals/ticket-r/decision',route=>route.fulfill({json:{...ticket,status:'rejected'}}));
  await page.goto('/managed?incident=race');
  if(assistant)await page.getByRole('button',{name:'交给助手分析'}).click();
  const card=page.getByRole('region',{name:assistant?'关联告警与审批':'修复审批与防漂移控制'});
  const reject=card.getByRole('button',{name:/拒\s*绝/});
  await expect(reject).toBeVisible();
  hold=true;
  const readers=assistant?2:1;
  let finished=0;
  page.on('requestfinished',req=>{if(req.url().endsWith('/incidents/race'))finished++;});
  try{
    await page.clock.fastForward(6000);
    await expect.poll(()=>calls).toBe(readers);
    await page.clock.fastForward(6000);
    await reject.click();
    await expect(card).toContainText('已拒绝');
    expect(calls).toBe(readers);
  }finally{release();}
  await expect(page.getByText('审批单状态：已拒绝',{exact:true})).toBeVisible();
  await expect.poll(()=>finished).toBe(readers);
  await expect(reject).toHaveCount(0);
  await expect(card).toContainText('已拒绝');
});

for(const revisit of [false,true])test('切换告警后迟到的提案不会替换当前工单 '+(revisit?'A→B→A':'A→B'),async({page})=>{
  await fixture(page,{role:'user'});
  const incident={site_id:site.id,site_name:site.name,kind:'application',severity:'P1',status:'open'};
  const ticket={id:'ticket-a',incident_id:'a',action:'restart_container',params:{target:'app'},
    expected_state_hash:'sample',status:'pending',result:{}};
  await page.route('**/api/managed/sites/design-site/agent',route=>route.fulfill({json:{containers:[{name:'app',status:'running'}]}}));
  await page.route('**/api/managed/sites/design-site/topology',route=>route.fulfill({json:{data:{}}}));
  await page.route('**/api/managed/incidents/*',route=>{
    const id=route.request().url().split('/').pop();
    return route.fulfill({json:{...incident,id,classification:'故障-'+id}});
  });
  let release=()=>{};
  const ready=new Promise<void>(resolve=>{release=resolve;});
  const request='**/api/managed/incidents/a/approval-request';
  await page.route(request,async route=>{await ready;await route.fulfill({json:ticket});});
  await page.goto('/managed?incident=a');
  await page.getByLabel('目标容器').click();
  await page.getByText('app (running)',{exact:true}).click();
  const submit=page.getByRole('button',{name:'生成审批单'});
  const pending=page.waitForRequest(request);
  await submit.click();
  await pending;
  await page.evaluate(()=>{
    history.pushState(null,'','/managed?incident=b');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('heading',{name:/故障-b/})).toBeVisible();
  if(revisit){
    await page.evaluate(()=>{
      history.pushState(null,'','/managed?incident=a');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page.getByRole('heading',{name:/故障-a/})).toBeVisible();
  }
  const completed=page.waitForResponse(request);
  release();
  await completed;
  await expect(submit).not.toHaveClass(/ant-btn-loading/);
  await expect(submit).toBeVisible();
  await expect(page.getByRole('button',{name:'批准执行',exact:true})).toHaveCount(0);
});

test('首页分区加载及告警按当前状态提供入口',async({page})=>{
  await fixture(page);
  let releaseSites=()=>{},releaseActivities=()=>{};
  const sitesReady=new Promise<void>(resolve=>{releaseSites=resolve;});
  const activitiesReady=new Promise<void>(resolve=>{releaseActivities=resolve;});
  await page.route('**/api/workspace/sites?*',async route=>{
    await sitesReady;
    await route.fulfill({json:{items:[site],total:1,page:1,page_size:24}});
  });
  await page.route('**/api/maintenance/activity',async route=>{
    await activitiesReady;
    await route.fulfill({json:{events:[]}});
  });
  await page.route('**/api/managed/control',route=>route.fulfill({json:{
    online:2,total:3,pending_approvals:1,kb_doc_count:8,tokens:1100,
  }}));
  const incidents=[
    {id:'open-offline',site_id:'offline',kind:'agent_offline',status:'open',ticket_status:null},
    {id:'open-fault',site_id:'fault',kind:'application',status:'open',ticket_status:null},
    {id:'pending-ticket',site_id:'pending',kind:'application',status:'awaiting_approval',ticket_status:'pending'},
    {id:'queued-ticket',site_id:'queued',kind:'application',status:'awaiting_approval',ticket_status:'queued'},
  ].map(row=>({...row,site_name:row.site_id,classification:'模拟异常',severity:'P1',email_sent:false}));
  await page.route('**/api/managed/incidents',route=>route.fulfill({json:incidents}));
  await page.route('**/api/managed/incidents/*',route=>route.fulfill({json:incidents.find(row=>route.request().url().endsWith(row.id))}));
  await page.route('**/api/managed/overview',async route=>{
    await sitesReady;
    await route.fulfill({json:incidents.map(row=>({id:row.site_id,name:row.site_name,history:[]}))});
  });
  try{
    await page.goto('/home');
    await expect(page.getByLabel('正在加载站点健康态势')).toBeVisible();
    releaseSites();
    await expect(page.locator('.page-header')).toContainText('个站点在守护中');
    const row=(name:string)=>page.locator('.home-queue-row').filter({hasText:name});
    await expect(row('fault')).toContainText('查看故障');
    await expect(row('queued')).toContainText('查看故障');
    await expect(row('pending')).toContainText('查看审批');
    await expect(page.getByText('最近动态',{exact:true})).toBeVisible();
    await row('offline').click();
    await expect(page).toHaveURL('/observability/collect?site=offline');
  }finally{releaseSites();releaseActivities();}
});

test('待办接口失败时驾驶舱仍可用，重试恢复待办',async({page})=>{
  await fixture(page);
  let failed=true;
  await page.route('**/api/maintenance/todos',route=>route.fulfill(failed
    ?{status:503,json:{detail:'待办暂时不可用'}}:{json:{items:[nextTodos[0]]}}));
  await page.goto('/home');
  await expect(page.getByLabel('站点 SLA 脉冲条')).toBeVisible();
  await page.locator('.todo-trigger').click();
  const todos=page.locator('.todo-popover');
  await expect(todos).toContainText('待办暂时无法更新');
  failed=false;
  await todos.getByRole('button',{name:/重\s*试/}).click();
  await expect(todos).toContainText('普通问题');
});

test('网站开启定时 HTTP 巡检并从问题详情启动分析',async({page})=>{
  const item:PersonalCase={...record,status:'evidence_submitted',evidence:[{
    id:'probe',label:'定时 HTTP 巡检',kind:'initial',source_kind:'scheduled_http_probe',
    text:'2026-11-18T01:00:00Z GET /orders HTTP/1.1 502',collected_at:now,submitted_at:now,
  }]};
  await fixture(page,{item});
  await page.route('**/api/maintenance/sites/design-site/http-monitor',route=>{
    expect(route.request().postDataJSON()).toEqual({enabled:true,interval_minutes:15});
    return route.fulfill({json:{enabled:true,interval_minutes:15,failure_threshold:3,case_id:item.id}});
  });
  await page.route('**/api/agent/chat/stream',route=>{
    expect(route.request().postDataJSON()).toMatchObject({session_id:item.id,workflow:'diagnose',background:true});
    return route.fulfill({contentType:'text/event-stream',body:'data: {"type":"final","end_reason":"answered"}\n\ndata: {"type":"done"}\n\n'});
  });
  await page.goto('/websites/design-site');
  await page.getByRole('tab',{name:'巡检与配置',exact:true}).click();
  const monitor=page.getByRole('switch',{name:'启用定时 HTTP 巡检'});
  await monitor.click();
  await expect(monitor).toBeChecked();
  await page.locator('.main-sidebar').getByText('问题中心',{exact:true}).click();
  await page.getByRole('row').filter({hasText:item.title}).click();
  await expect(page).toHaveURL('/issues/design-case');
  await page.getByRole('button',{name:'分析巡检异常'}).click();
  await expect(page.locator('.support-process [role=status]')).toContainText('本次分析已完成');
});

test('390px 问题详情展示处理进度和去重后的复测对照',async({page})=>{
  const item: PersonalCase = {...diagnosis,status:'sample_recovered',plan:{revision:1,evidence_ids:['E1'],steps:diagnosis.report!.steps},
    sample_checks:{scope:'仅限用户提交样本',measurements:[{evidence_id:'E1',request_count:5,failed_requests:2,pool_error_lines:[],container_states:[],requests:[]}],
      comparison:{method:'GET',endpoint:'/orders',before_requests:2,before_failed_samples:2,before_from:now,before_until:now,
        after_requests:3,after_failures:0,after_duplicates:2,after_from:now,after_until:now},
      verification:{verdict:'sample_recovered',evidence_ids:['E1'],reason:'三个有效复测样本均成功'}}};
  await page.setViewportSize({width:390,height:844});await fixture(page,{item});await page.goto('/issues/design-case');
  const progress=page.getByRole('region',{name:'处理进度',exact:true});
  await expect(progress).toContainText('三个有效复测样本均成功');
  await expect(progress.getByRole('button',{name:'确认已解决',exact:true})).toBeInViewport();
  const comparison=page.getByRole('region',{name:'处理前后对照',exact:true});
  await expect(comparison).toContainText('3 个有效样本 · 0 个失败');
  await expect(comparison).toContainText('合并了 2 条重复记录');
  await progress.getByRole('button',{name:'确认已解决',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'由你确认问题已解决'})).toBeVisible();
  await noOverflow(page);
});

test('重新打开问题时订阅后台运行并读取已保存结果',async({page})=>{
  let completed=false, submitted=0;
  await fixture(page,{item:diagnosis});
  await page.route('**/api/agent/chat/stream',route=>{submitted++;return route.abort();});
  await page.route('**/api/sessions/design-case',route=>route.fulfill({json:{
    title:diagnosis.title,messages:history,active_run_id:completed?null:'design-run',
  }}));
  await page.route('**/api/agent/runs/design-run/events?after=0',route=>{
    completed=true;
    const events: AgentEvent[] = [{type:'connected',run_id:'design-run'},{type:'final',run_id:'design-run',end_reason:'answered'},{type:'done'}];
    return route.fulfill({contentType:'text/event-stream',body:events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join('')});
  });
  await page.goto('/issues/design-case');
  await expect(page.locator('.support-process [role=status]')).toContainText('本次分析已完成');
  expect(submitted).toBe(0);
});

for(const width of [1440,1024,390]) {
  test(`${width}px 普通登录与账号提示`,async({page},info)=>{
    await page.setViewportSize({width,height:900});await fixture(page,{signedIn:false});await page.goto('/home');
    await expect(page.getByRole('heading',{name:'登录工作台'})).toBeVisible();
    await expect(page.getByText('账号由部署者开通。',{exact:true})).toBeVisible();
    await expect(page.getByRole('tab',{name:'注册',exact:true})).toHaveCount(0);
    await expect(page.getByRole('button',{name:'访客直接进入',exact:true})).toHaveCount(0);
    await page.screenshot({path:info.outputPath('login.png')});
    await expect(page.getByLabel('确认密码',{exact:true})).toHaveCount(0);
    await expect(page.locator('.login-brand')).toBeVisible();
    if(width>900)await expect(page.locator('.auth-sample')).toBeVisible();else await expect(page.locator('.auth-sample')).toBeHidden();
    await noOverflow(page);
  });

  test(`${width}px 驾驶舱下钻和问题深链接`,async({page},info)=>{
    await page.setViewportSize({width,height:900});await fixture(page);await page.goto('/home');
    await expect(page.getByLabel('站点 SLA 脉冲条')).toBeVisible();
    await noOverflow(page);
    await page.screenshot({path:info.outputPath('home.png')});
    await page.getByRole('button',{name:'监控',exact:true}).click();
    await expect(page).toHaveURL('/websites/design-site');
    await expect(page.getByRole('heading',{name:site.name,exact:true})).toBeVisible();
    await page.getByRole('tab',{name:'问题记录（4）',exact:true}).click();
    await expect(page.getByRole('columnheader',{name:'严重度'})).toBeVisible();
    await page.getByRole('row').filter({hasText:record.title}).getByRole('button',{name:'查看问题与处理过程'}).click();
    await expect(page).toHaveURL('/support/design-case?site=design-site');
    await expect(page.getByLabel('网站排障问题')).toBeVisible();
    await expect(page.locator('.support-chat-top h3')).toHaveText(record.title!);
    await page.reload();await expect(page.locator('.support-chat-top h3')).toHaveText(record.title!);
  });

  test(`${width}px 助手输入区、导航和空状态`,async({page},info)=>{
    await page.setViewportSize({width,height:844});await fixture(page);await page.goto('/support');
    await expect(page.getByRole('navigation',{name:'面包屑'})).toContainText('智能维护助手');
    await expect(page.getByRole('heading',{name:'从一条告警或一段日志开始'})).toBeVisible();
    await expect(page.getByLabel('给维护助手发消息')).toBeEnabled();
    await expect(page.getByRole('combobox',{name:'助手绑定站点'})).toBeVisible();
    await expect(page.getByRole('button',{name:'诊断',exact:true})).toBeVisible();
    await noOverflow(page);await page.screenshot({path:info.outputPath('plain-assistant.png')});
    await page.goto('/support?mode=diagnose');
    await expect(page.getByRole('heading',{name:'网站遇到了什么问题？'})).toBeVisible();
    await expect(page.locator('.support-suggestions button')).toHaveCount(4);
    const composer=await page.locator('.support-composer').boundingBox();expect(composer!.y+composer!.height).toBeLessThanOrEqual(844);
    await expect(page.getByRole('button',{name:'补充证据',exact:true})).toHaveCount(1);
    await expect(page.getByLabel('网站排障问题')).toHaveAttribute('placeholder',/脱敏/);
    if(width===390){
      await expect(page.locator('.support-conversations')).toBeHidden();
      await expect(page.getByRole('button',{name:'排查历史',exact:true})).toBeVisible();
      await page.getByRole('button',{name:'打开功能导航'}).click();
      const navigation=page.getByRole('dialog',{name:'功能导航'});
      await navigation.getByText('站点',{exact:true}).click();
      await expect(navigation.getByText('纳管站点',{exact:true})).toBeInViewport();
      await page.keyboard.press('Escape');
      await expect(page.locator('.navigation-drawer')).toBeHidden();
    }
    await noOverflow(page);await page.screenshot({path:info.outputPath('assistant.png')});
  });
}

for(const guest of [false,true]) {
  test(`${guest?'访客':'普通用户'}导航与配置权限`,async({page})=>{
    await page.setViewportSize({width:1440,height:900});await fixture(page,{guest});await page.goto('/home');
    const sidebar=page.locator('.main-sidebar');
    await sidebar.getByText('站点',{exact:true}).click();
    await expect(sidebar.getByText('纳管站点',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'智能维护助手',exact:true})).toHaveCount(1);
    await sidebar.getByText('AI 与知识',{exact:true}).click();
    await expect(sidebar.getByText('AI 对话',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:/系统状态：/})).toBeVisible();
    await sidebar.getByText('系统',{exact:true}).click();
    await sidebar.getByText('模型与系统设置',{exact:true}).click();
    await expect(page).toHaveURL('/aiops/config');
    const credentials=page.getByRole('button',{name:/租户凭据/});
    if(guest)await expect(credentials).toHaveCount(0);else await expect(credentials).toBeEnabled();
  });
}

for(const existing of [true,false]) {
  test(`${existing?'已有':'新建'}对话提交证据后保留标题`,async({page})=>{
    await fixture(page,{messages:[]});
    await page.route(`**/api/support/cases/${record.id}/evidence`,route=>route.fulfill({json:{saved:true,replacements:1}}));
    await page.goto(existing?'/support/'+record.id:'/support?mode=diagnose');
    if(existing)await expect(page.locator('.support-chat-top h3')).toHaveText(record.title!);
    else await page.getByLabel('网站排障问题').fill(record.title!);
    await page.getByRole('button',{name:'补充证据',exact:true}).click();
    await page.getByLabel('证据文本',{exact:true}).fill('password=fictional-test-secret');
    const submit=page.getByRole('button',{name:'提交并分析',exact:true});
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(page.locator('.support-chat-top h3')).toHaveText(record.title!);
    await page.reload();await expect(page.locator('.support-chat-top h3')).toHaveText(record.title!);
    await page.getByRole('button',{name:'新排查',exact:true}).click();
    await expect(page.locator('.support-chat-top h3')).toHaveText('网站排查');
  });
}

for(const state of ['archived','user_resolved']) {
  test(`${state} 报告、时间线和输入禁用`,async({page},info)=>{
    const item:PersonalCase={...record,status:state==='archived'?'investigating':state,archived:state==='archived',report:{workflow:'diagnose',summary:'已确认上游连接失败，尚需核对原因。',observations:[],hypotheses:['上游进程可能退出'],missing_info:['上游同一时间的日志'],steps:[{location:'服务器',action:'docker logs app',normal:'保留日志',abnormal:'核对退出原因',risk:'只读',rollback:''}],references:[],verification:{verdict:'inconclusive',evidence_ids:[],reason:'证据仍不足'}}};
    await page.setViewportSize({width:390,height:844});await fixture(page,{item});await page.goto('/issues/design-case');
    await expect(page.getByLabel('网站排障问题')).toBeDisabled();await expect(page.getByRole('button',{name:'发送',exact:true})).toBeDisabled();
    await expect(page.locator('.support-report-flow')).toContainText('当前判断');
    await page.getByText('分析详情',{exact:true}).click();
    await expect(page.locator('.support-chat-scroll')).toContainText('当前判断');
    await expect(page.locator('.support-chat-scroll')).toContainText('处理结果核对');
    await expect(page.locator('.support-chat-scroll')).toContainText('维护时间线');
    await expect(page.locator('.support-result-card')).toContainText('下一步');
    await expect(page.getByRole('button',{name:'检查步骤说明',exact:true})).toBeAttached();
    await expect(page.getByRole('button',{name:'确认检查方案',exact:true})).toBeDisabled();
    await page.getByText('当前判断',{exact:true}).scrollIntoViewIfNeeded();await noOverflow(page);
    await page.screenshot({path:info.outputPath('report.png')});
    await page.getByRole('button',{name:'证据与资料 · 0'}).click();
    await page.getByRole('button',{name:'资料依据说明',exact:true}).click();
    await expect(page.getByText('手册是参考依据，不是本次故障的实时证据。')).toBeVisible();
  });
}

test('流式草稿与停止生成',async({page})=>{
  await fixture(page);
  let cancellationFinished=false;
  await page.route('**/api/agent/runs/design-run',route=>route.fulfill({json:{status:cancellationFinished?'cancelled':'cancel_requested'}}));
  await page.route('**/api/agent/chat/stream',route=>route.fulfill({contentType:'text/event-stream',body:'data: {"type":"done"}\n\n'}));
  await page.addInitScript(()=>{
    const original=window.fetch;
    let started=false;
    window.fetch=async(input,init)=>{
      if(String(input)!=='/api/agent/chat/stream'||started)return original(input,init);
      started=true;
      return new Response(new ReadableStream({start(controller){
        const encoder=new TextEncoder(),emit=(value:unknown)=>controller.enqueue(encoder.encode('data: '+JSON.stringify(value)+'\n\n'));
        emit({type:'phase',workflow:'consult',run_id:'design-run',message:'正在核对当前资料'});
        emit({type:'token',delta:'{"summary":"这是逐步生成的回答草稿',run_id:'design-run'});
        init?.signal?.addEventListener('abort',()=>{
          document.documentElement.dataset.streamAborted='true';
          controller.error(new DOMException('Stopped','AbortError'));
        },{once:true});
      }}),{headers:{'Content-Type':'text/event-stream'}});
    };
  });
  await page.setViewportSize({width:390,height:844});await page.goto('/support/design-case');
  const composer=page.getByLabel('网站排障问题');
  const send=page.getByRole('button',{name:'发送',exact:true});
  await composer.fill('请解释连接池的作用');await send.click();
  await expect(page.getByText('正在核对当前资料',{exact:true})).toBeVisible();await expect(page.locator('.support-draft')).toContainText('逐步生成');
  await expect(send).toHaveCount(0);
  await page.getByRole('button',{name:'停止生成'}).click();
  await expect(page.locator('html')).toHaveAttribute('data-stream-aborted','true');
  await expect(composer).toBeDisabled();
  await expect(page.locator('.support-draft')).toHaveCount(0);
  cancellationFinished=true;
  await expect(composer).toBeEnabled({timeout:6000});
  await expect(page.locator('.support-chat-scroll')).toContainText('先核对同一时间的上游日志。');await noOverflow(page);
  await composer.fill('请继续核对连接等待');
  const followUp=page.waitForRequest('**/api/agent/chat/stream');
  await send.click();
  expect((await followUp).postDataJSON()).toMatchObject({session_id:record.id,message:'请继续核对连接等待'});
});

for(const width of [1440,1024,390]) {
  test(`${width}px 网站详情分区与真实计数`,async({page},info)=>{
    await page.setViewportSize({width,height:900});await page.emulateMedia({reducedMotion:'reduce'});await fixture(page);await page.goto('/websites/design-site');
    await expect(page.getByRole('heading',{name:site.name,exact:true})).toBeVisible();
    const siteTabs=page.locator('.site-tabs').getByRole('tablist').first();
    await expect(siteTabs.getByRole('tab')).toHaveText(['监控大盘','问题记录（4）','巡检与配置','维护资料（1）','维护历史']);
    const inspectSite=page.getByRole('button',{name:/AI 巡检该站点$/});
    await expect(inspectSite).toBeInViewport();
    await siteTabs.getByRole('tab',{name:'巡检与配置',exact:true}).click();
    await page.getByRole('button',{name:'单次HTTP检查说明',exact:true}).click();
    await expect(page.getByText(/不代表持续监控或故障已解决/)).toBeVisible();
    await expect(page.getByRole('tooltip')).toBeInViewport();
    await page.mouse.move(0,0);
    await inspectSite.focus();
    await expect(page.getByRole('tooltip')).not.toBeVisible();
    await expect(page.locator('.ant-tooltip')).toHaveCount(0);
    await page.locator('.app-content').evaluate(node=>node.scrollTop=0);
    await noOverflow(page);await page.screenshot({path:info.outputPath('website-overview.png'),fullPage:true});
    await page.getByRole('tab',{name:'问题记录（4）',exact:true}).click();
    await expect(page.locator('.site-issues-table tbody').getByRole('row')).toHaveCount(4);
    await expect(page.locator('.site-issues-table')).toContainText('已解决');
    await expect(page.locator('.site-issues-table')).toContainText('已归档');
    await noOverflow(page);await page.screenshot({path:info.outputPath('website-issues.png'),fullPage:true});
    await page.getByRole('tab',{name:'维护资料（1）',exact:true}).click();
    await expect(page.getByText('结算服务维护手册',{exact:true})).toBeVisible();
    await expect(page.getByText('12 个有效片段',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'上传 / 管理我的手册'})).toBeVisible();await noOverflow(page);
    await siteTabs.getByRole('tab',{name:'维护历史',exact:true}).press('Enter');
    await expect(page.getByText('登记问题',{exact:true})).toBeVisible();await noOverflow(page);
    await inspectSite.click();
    const side=page.getByRole('complementary',{name:'OpsWarden 运维助手'});
    await expect(side.getByLabel('给维护助手发消息')).toHaveValue(/个人网站.*监控曲线/);
    await expect(page).toHaveURL('/websites/design-site?tab=history');
  });
}

test('网站详情标签支持刷新、前进后退与未知值回退',async({page})=>{
  await fixture(page);await page.goto('/websites/design-site?tab=manuals&from=bookmark');
  const manuals=page.getByRole('tab',{name:'维护资料（1）',exact:true});
  await expect(manuals).toHaveAttribute('aria-selected','true');
  await page.reload();await expect(manuals).toHaveAttribute('aria-selected','true');
  await page.getByRole('tab',{name:'维护历史',exact:true}).click();
  await expect(page).toHaveURL(/tab=history&from=bookmark$/);
  await page.goBack();await expect(manuals).toHaveAttribute('aria-selected','true');
  await page.goForward();await expect(page.getByRole('tab',{name:'维护历史',exact:true})).toHaveAttribute('aria-selected','true');
  await page.goto('/websites/design-site?tab=invalid');
  await expect(page.getByRole('tab',{name:'监控大盘',exact:true})).toHaveAttribute('aria-selected','true');
});

test('网站详情加载失败可重试并保留标签',async({page})=>{
  await fixture(page);let calls=0;
  await page.route('**/api/support/sites/design-site',route=>route.fulfill(++calls===1?{status:503,json:{detail:'详情暂时不可用'}}:{json:siteDetail}));
  await page.goto('/websites/design-site?tab=manuals');
  await expect(page.getByText('网站详情加载失败',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'重试',exact:true}).click();
  await expect(page.getByRole('tab',{name:'维护资料（1）',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByText('结算服务维护手册',{exact:true})).toBeVisible();
  await expect(page).toHaveURL(/\/websites\/design-site\?tab=manuals$/);
});

test('网站详情迟到响应不能覆盖新网站或改变路由',async({page})=>{
  await fixture(page);
  await page.route('**/api/workspace/sites?*',route=>route.fulfill({json:{items:[{...site,id:'slow-site',name:'响应较慢的网站'},site],total:2,page:1,page_size:6}}));
  let release=()=>{};
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.route('**/api/support/sites/slow-site',async route=>{await gate;await route.fulfill({json:{...siteDetail,id:'slow-site',name:'响应较慢的网站'}});});
  await page.goto('/websites');
  await page.locator('.site-row').filter({hasText:'响应较慢的网站'}).getByRole('button',{name:'监控',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'正在加载站点详情'})).toBeVisible();
  await page.getByRole('navigation',{name:'面包屑'}).getByRole('link',{name:'纳管站点',exact:true}).click();
  await page.locator('.site-row').filter({hasText:'个人网站'}).getByRole('button',{name:'监控',exact:true}).click();
  await expect(page.getByRole('heading',{name:/个人网站/})).toBeVisible();
  const response=page.waitForResponse('**/api/support/sites/slow-site');release();await response;
  // 后续标签操作同时确认旧请求结束后页面仍然可交互。
  await page.getByRole('tab',{name:'维护资料（1）',exact:true}).click();
  await expect(page).toHaveURL(/\/websites\/design-site\?tab=manuals$/);
  await expect(page.getByRole('heading',{name:/个人网站/})).toBeVisible();
});

test('网站详情深链接编辑和HTTP刷新保留当前位置',async({page})=>{
  await fixture(page);
  let savedName='';
  await page.route('**/api/support/sites/design-site',async route=>{
    if(route.request().method()==='PUT')savedName=route.request().postDataJSON().name;
    await route.fulfill({json:{...siteDetail,name:savedName || site.name}});
  });
  await page.route('**/api/maintenance/sites/design-site/http-check',route=>route.fulfill({json:{state:'normal'}}));
  await page.goto('/websites/design-site?tab=manuals');
  await page.getByRole('button',{name:'编辑网站',exact:true}).click();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(page.getByLabel('网站名称',{exact:true})).toHaveValue('个人网站');
  await page.getByLabel('网站名称',{exact:true}).fill('更新后的网站');
  await page.getByRole('button',{name:'保存网站',exact:true}).click();
  await expect(page.getByRole('heading',{name:'更新后的网站',exact:true})).toBeVisible();
  expect(savedName).toBe('更新后的网站');
  await expect(page.getByRole('tab',{name:'维护资料（1）',exact:true})).toHaveAttribute('aria-selected','true');
  const monitorTab=page.getByRole('tab',{name:'巡检与配置',exact:true});
  await monitorTab.click();
  await page.getByRole('button',{name:'主动检查 HTTP 响应',exact:true}).click();
  await expect(page.getByText('本次 HTTP 响应已记录',{exact:true})).toBeVisible();
  await expect(page).toHaveURL('/websites/design-site?tab=config');
  await expect(monitorTab).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('heading',{name:'更新后的网站',exact:true})).toBeVisible();
});

test('网站详情空记录、无公开网址和资料管理入口',async({page})=>{
  await fixture(page);
  await page.route('**/api/support/sites/design-site',route=>route.fulfill({json:{...siteDetail,url:'',documents:[],cases:[]}}));
  await page.goto('/websites/design-site');
  await page.getByRole('tab',{name:'巡检与配置',exact:true}).click();
  await expect(page.getByRole('button',{name:'主动检查 HTTP 响应',exact:true})).toBeDisabled();
  await page.getByRole('tab',{name:'问题记录（0）',exact:true}).click();
  await expect(page.getByText('这个网站还没有问题记录',{exact:true})).toBeVisible();
  await page.getByRole('tab',{name:'维护资料（0）',exact:true}).click();
  await expect(page.getByText('还没有关联手册',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'上传 / 管理我的手册'}).click();
  await expect(page).toHaveURL(/\/knowledge$/);
});

for(const width of [1440,1024,390]) {
  test(`${width}px 助手四区结果与日志原文定位`,async({page},info)=>{
    await page.setViewportSize({width,height:844});await page.emulateMedia({reducedMotion:'reduce'});
    await fixture(page,{item:diagnosis,messages:[history[0],{role:'assistant',content:diagnosis.report!.summary+'\n已观察到的证据与检查步骤'}]});
    await page.goto('/support/design-case');
    const result=page.locator('.support-result-card');
    await expect(result.getByRole('region')).toHaveCount(5);
    for(const label of ['发现什么','依据','下一步','还不确定','参考资料'])await expect(result.getByRole('region',{name:label,exact:true})).toHaveCount(1);
    await expect(page.getByText(diagnosis.report!.summary,{exact:true})).toHaveCount(1);
    await expect(result).toContainText('连接可能没有及时释放');
    await expect(result).toContainText('同一时间的活跃连接数');
    await page.locator('.support-chat-scroll').evaluate(node=>{node.scrollTop=0;});
    await noOverflow(page);
    expect(await page.locator('.support-chat-scroll').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBeTruthy();
    await page.screenshot({path:info.outputPath('assistant-result.png')});
    await result.getByRole('button',{name:/已提交的应用日志.*L45–L46/}).click();
    const drawer=page.locator('.ant-drawer-open');
    await expect(drawer.getByText('本次证据与资料',{exact:true})).toBeVisible();
    await expect(drawer.locator('.evidence-line.highlighted')).toHaveText(['L45: QueuePool limit reached','L46: application log line 46']);
    await expect(drawer.locator('.evidence-line.highlighted').first()).toBeFocused();
    await expect(drawer.locator('.evidence-line.highlighted').first()).toBeInViewport();
    expect(await drawer.locator('.evidence-lines').evaluate(node=>node.scrollTop)).toBeGreaterThan(0);
    await page.screenshot({path:info.outputPath('assistant-evidence.png')});
    await drawer.locator('.ant-drawer-close').click();
    await result.getByRole('button',{name:/\[1\].*连接等待超时说明.*官方资料/}).click();
    await expect(page.locator('.ant-drawer-open').getByText('引用来源',{exact:true})).toBeVisible();
    await expect(page.locator('.ant-drawer-open .kb-source-drawer')).toContainText('不代表本次根因');
    await noOverflow(page);
    await expect(page.getByLabel('选择网站',{exact:true})).toBeDisabled();
  });
}

for(const workflow of ['consult','history']) {
  test(`助手${workflow}简短回答保留来源且不套诊断步骤`,async({page})=>{
    const item:PersonalCase={...diagnosis,kind:workflow,report:{...diagnosis.report!,workflow,summary:'连接池可以复用数据库连接，减少重复建连。',observations:[],hypotheses:[],missing_info:[],steps:[]}};
    await fixture(page,{item,messages:[history[0],{role:'assistant',content:item.report!.summary+'\n\n资料引用：[1] 连接等待超时说明'}]});await page.goto('/support/design-case');
    await expect(page.locator('.support-report-flow')).toContainText(item.report!.summary);
    await expect(page.getByText(item.report!.summary,{exact:true})).toHaveCount(1);
    await expect(page.locator('.support-result-card')).toHaveCount(0);
    await expect(page.getByRole('button',{name:'确认检查方案',exact:true})).toHaveCount(0);
    await expect(page.getByText('处理结果核对',{exact:true})).toHaveCount(0);
    await page.getByRole('button',{name:'证据与资料 · 2',exact:true}).click();
    await expect(page.locator('.ant-drawer-open').getByRole('button',{name:/\[1\].*连接等待超时说明/})).toBeVisible();
  });
}

test('助手未提交日志时不提供虚构的行号依据',async({page})=>{
  await fixture(page,{item:{...diagnosis,evidence:[]}});await page.goto('/support/design-case');
  const result=page.locator('.support-result-card');
  await expect(result).toContainText('当前记录中没有可核对的已提交日志行');
  await expect(result.locator('.result-observation')).toHaveCount(0);
  await expect(result.getByRole('button',{name:/L45/})).toHaveCount(0);
  await expect(result).not.toContainText('QueuePool limit reached');
});

test('助手确认方案和步骤标记不自动改变恢复结论',async({page})=>{
  await fixture(page,{item:diagnosis});let item:PersonalCase=diagnosis;
  const statuses:string[]=[];
  await page.route('**/api/support/cases/design-case',route=>route.fulfill({json:item}));
  await page.route('**/api/support/cases/design-case/confirm-plan',route=>{
    item={...item,plan:{revision:1,evidence_ids:['E1'],steps:diagnosis.report!.steps,checks:[{status:'pending',note:''}]}};
    return route.fulfill({json:{message:'只记录确认，不会执行命令'}});
  });
  await page.route('**/api/support/cases/design-case/plan/steps/0',route=>{
    const body=route.request().postDataJSON();statuses.push(body.status);
    expect(body.revision).toBe(1);
    item={...item,plan:{...item.plan!,checks:[{status:body.status,note:body.note}]}};
    return route.fulfill({json:item});
  });
  await page.goto('/support/design-case');
  await expect(page.locator('.diag-steps')).toContainText('docker logs app --tail 100');
  await expect(page.locator('.diag-steps')).toContainText('正常：');
  await expect(page.locator('.diag-steps')).toContainText('异常：');
  await page.getByRole('button',{name:'确认检查方案',exact:true}).click();
  await expect(page.getByText('未检查',{exact:true})).toBeVisible();
  await page.getByLabel('检查1的结果记录').fill('已在本地核对，仍需提交新样本');
  await page.getByRole('button',{name:'记录已检查',exact:true}).click();
  await expect(page.getByText('用户已检查',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'记录暂未执行',exact:true}).click();
  await expect(page.getByText('暂未执行',{exact:true})).toBeVisible();
  expect(statuses).toEqual(['done','skipped']);expect(item.status).toBe('investigating');
  await expect(page.getByRole('region',{name:'处理结果核对'}).getByText('尚未提供操作后的新样本',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'提交此步的新证据',exact:true}).click();
  await expect(page.getByText('关联已确认方案的检查 1',{exact:true})).toBeVisible();
  await expect(page.getByText(/自动遮蔽常见密码/)).toBeVisible();
});

test('助手过程默认折叠且分析失败不会显示已完成',async({page})=>{
  await fixture(page);
  const events:AgentEvent[]=[{type:'phase',workflow:'diagnose',message:'正在核对网站资料',run_id:'design-run'},{type:'tool_start',name:'search_runbook'},{type:'tool',name:'search_runbook',summary:'没有找到适用资料',result:{internal:'不应展示的内部JSON'}},{type:'error',message:'本次模型请求失败'},{type:'final',end_reason:'model_error',answer:''}];
  await page.route('**/api/agent/chat/stream',route=>route.fulfill({contentType:'text/event-stream',body:events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join('')}));
  await page.goto('/support/design-case');await page.getByLabel('网站排障问题').fill('请核对结算报错');await page.getByRole('button',{name:'发送',exact:true}).click();
  const process=page.locator('.support-process');
  await expect(process.locator('[role=status]')).toContainText('本次分析未完成，已有证据保留');
  await expect(page.getByRole('button',{name:'重试本次问题',exact:true})).toBeVisible();
  await expect(process.locator('.ant-collapse-header')).toHaveAttribute('aria-expanded','false');
  await process.locator('.ant-collapse-header').click();
  await expect(process).toContainText('检索适用资料');await expect(process).toContainText('本次模型请求失败');
  await expect(process).not.toContainText('本次分析已完成');await expect(process).not.toContainText('不应展示的内部JSON');
});

test('助手等待已有运行时可停止并保留记录',async({page})=>{
  await fixture(page);let cancelled=false;
  await page.route('**/api/agent/chat/stream',route=>route.fulfill({contentType:'text/event-stream',body:'data: '+JSON.stringify({type:'existing_run',run_id:'design-run',status:'running'})+'\n\ndata: {"type":"done"}\n\n'}));
  await page.route('**/api/agent/runs/design-run',route=>route.fulfill({json:{status:cancelled?'cancelled':'running'}}));
  await page.route('**/api/agent/runs/design-run/cancel',route=>{cancelled=true;return route.fulfill({json:{status:'cancel_requested'}});});
  await page.goto('/support/design-case');await page.getByLabel('网站排障问题').fill('请继续同一问题');await page.getByRole('button',{name:'发送',exact:true}).click();
  await expect(page.locator('.support-process [role=status]')).toContainText('已连接到相同请求，正在等待结果');
  await page.getByRole('button',{name:'停止生成',exact:true}).click();
  await expect(page.getByRole('button',{name:'发送',exact:true})).toBeVisible({timeout:6000});
  await expect(page.locator('.support-chat-scroll')).toContainText('先核对同一时间的上游日志。');
});

test('助手再次分析失败时旧报告始终保留原引用',async({page})=>{
  await fixture(page,{item:diagnosis});
  let analysisStarted=false,release=()=>{},received=()=>{};
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const refreshRequested=new Promise<void>(resolve=>{received=resolve;});
  await page.route('**/api/support/cases/design-case',async route=>{
    if(analysisStarted){received();await gate;}
    await route.fulfill({json:diagnosis});
  });
  await page.route('**/api/agent/chat/stream',route=>{
    analysisStarted=true;
    const candidate={...diagnosis.report_hits![0],chunk_id:'new-candidate',doc_title:'新一轮候选资料'};
    return route.fulfill({contentType:'text/event-stream',body:[
      {type:'error',message:'本次报告生成失败，保留上次报告'},
      {type:'final',end_reason:'invalid_report',answer:'',hits:[candidate]},
      {type:'done'},
    ].map(event=>'data: '+JSON.stringify(event)+'\n\n').join('')});
  });
  await page.goto('/support/design-case');
  const result=page.locator('.support-result-card');
  const refBtn=result.getByRole('button',{name:/\[1\].*连接等待超时说明.*官方资料/});
  await expect(refBtn).toBeVisible();
  await page.getByLabel('网站排障问题').fill('请结合新日志重新分析');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  await refreshRequested;
  try {
    await expect(refBtn).toBeVisible();
    await expect(result).not.toContainText('新一轮候选资料');
  } finally {release();}
  await expect(page.getByRole('button',{name:'发送',exact:true})).toBeVisible();
  await expect(refBtn).toBeVisible();
});

const nextTodos:MaintenanceTodo[]=[
  {id:'ordinary',kind:'case',title:'普通问题',state:'继续排查',url:'/issues/design-case',priority:20,action:'continue_case',severity:'P2'},
  {id:'done',kind:'completed',title:'上次处理记录',state:'最近已完成',url:'/issues/design-case',priority:100,action:'view_run'},
  {id:'urgent',kind:'case',title:'紧急问题：结算接口异常',state:'待提交检查结果',url:'/issues/design-case',priority:0,action:'submit_result',severity:'P0'},
];
const logSummary:EvidenceSummaryData={total_lines:3,request_count:3,failed_requests:2,time_range:null,http_statuses:[{status:502,count:2,lines:[1,3]},{status:200,count:1,lines:[2]}],endpoints:[{method:'GET',endpoint:'/orders',count:3,failures:2,lines:[1,2,3]}],exceptions:[],repeated:[],scenarios:[],notice:'仅统计这份文本，不代表实时流量或根因判断。'};
for(const width of [1440,1024,390]){
  test(`${width}px 待关注事项按优先级并排除完成记录`,async({page},info)=>{
    await page.setViewportSize({width,height:900});await fixture(page);
    await page.route('**/api/maintenance/todos',r=>r.fulfill({json:{items:nextTodos}}));
    await page.goto('/home');
    await page.getByRole('button',{name:'待办 2',exact:true}).click();
    const todos=page.locator('.todo-popover');
    await expect(todos.locator('.todo-entry')).toHaveCount(2);
    await expect(todos.locator('.todo-entry').first()).toContainText('紧急问题：结算接口异常');
    await expect(todos).not.toContainText('上次处理记录');
    await noOverflow(page);
    await page.screenshot({path:info.outputPath('home-next.png'),fullPage:true});
    await todos.getByRole('button',{name:'提交检查结果',exact:true}).click();
    await expect(page).toHaveURL('/issues/design-case');
  });
  test(`${width}px 日志摘要只定位实际匹配行`,async({page},info)=>{
    const item:PersonalCase={...record,evidence:[{id:'E1',label:'HTTP片段',text:'GET /orders HTTP 502\nGET /orders HTTP 200\nGET /orders HTTP 502',kind:'initial',collected_at:now,submitted_at:now,summary:logSummary}]};
    await page.setViewportSize({width,height:900});await fixture(page,{item});await page.goto('/support/design-case');
    await page.getByRole('button',{name:'证据与资料 · 1'}).click();
    await page.getByRole('button',{name:/HTTP片段/}).click();
    await expect(page.getByLabel('日志关键信息')).toContainText('3 次 HTTP 请求，其中 2 次失败');
    await page.getByRole('button',{name:/HTTP 502 · 2 次/}).click();
    await expect(page.locator('.evidence-line.highlighted')).toHaveCount(2);
    await expect(page.locator('.evidence-line').nth(1)).not.toHaveClass(/highlighted/);
    await expect(page.locator('.evidence-line').first()).toBeFocused();await noOverflow(page);
    await page.screenshot({path:info.outputPath('log-summary.png'),fullPage:true});
  });
  test(`${width}px 演练默认摘要和中断问题预填`,async({page},info)=>{
    await page.setViewportSize({width,height:900});await fixture(page);
    await page.route('**/api/workspace/sessions?*',r=>r.fulfill({json:{items:[{id:'demo-case',title:'原演练问题',created_at:now}],total:1}}));
    await page.route('**/api/sessions/demo-case',r=>r.fulfill({json:{id:'demo-case',title:'原演练问题',messages:[{role:'user',content:'调查 order-service 错误'}]}}));
    await page.route('**/api/remediations/actions',r=>r.fulfill({json:{enabled:true,service:'orders-drill-service'}}));
    await page.route('**/api/agent/sessions/demo-case/pending-approval',r=>r.fulfill({json:{pending:false}}));
    await page.route('**/api/agent/runs/interrupted-run',r=>r.fulfill({json:{run_id:'interrupted-run',status:'interrupted',created_at:now,updated_at:'2026-11-13T04:00:08Z',data:{question:'调查 order-service 错误',result:{message:'服务重启，执行中断'},events:[{kind:'progress',detail:{type:'node_status',node:'retrieve',message:'已取得手册'}}]}}}));
    let submitted=0;page.on('request',r=>{if(r.url().includes('/chat/stream'))submitted++;});
    await page.goto('/investigation/demo-case?run=interrupted-run');
    await expect(page.getByLabel('本次调查摘要')).toContainText('执行被中断');
    await expect(page.getByLabel('本次调查摘要')).toContainText('8.0 秒');
    await expect(page.locator('.evidence-scroll pre:visible')).toHaveCount(0);
    await page.getByRole('button',{name:'用已保存问题重新调查'}).click();
    await expect(page.getByLabel('调查问题')).toHaveValue('调查 order-service 错误');expect(submitted).toBe(0);
    await expect(page.getByRole('button',{name:'开始调查',exact:true})).toBeEnabled();
    await expect(page).toHaveURL(/run=interrupted-run/);await noOverflow(page);
    await page.screenshot({path:info.outputPath('investigation-summary.png'),fullPage:true});
    await page.getByRole('button',{name:'查看调查原始数据',exact:true}).click();
    await expect(page.locator('.evidence-scroll pre:visible')).toContainText('question');
  });
}

test('待办重试入库成功后及时消失',async({page})=>{
  await fixture(page);let items:MaintenanceTodo[]=[{id:'doc-fail',kind:'document',resource_id:'private-doc',title:'失败的维护手册',state:'资料入库失败，可重试',url:'/knowledge/private-doc',action:'retry_document',priority:15}];
  await page.route('**/api/maintenance/todos',r=>r.fulfill({json:{items}}));
  await page.route('**/api/maintenance/documents/retry-failed',async r=>{expect(r.request().postDataJSON()).toEqual({ids:['private-doc']});items=items.filter(item=>item.id!=='doc-fail');await r.fulfill({json:{items:[{id:'private-doc',status:'queued'}]}});});
  await page.goto('/home');
  await page.getByRole('button',{name:'待办 1',exact:true}).click();
  const todos=page.locator('.todo-popover');
  await expect(todos).toContainText('失败的维护手册');
  await todos.getByRole('button',{name:'重试入库',exact:true}).click();
  await expect(todos).toContainText('没有待处理的事项。');
});

test('待办接口失败与空态有明确区分',async({page})=>{
  await fixture(page);let failed=true;
  await page.route('**/api/maintenance/todos',r=>r.fulfill(failed?{status:503,json:{detail:'临时不可用'}}:{json:{items:[]}}));
  await page.goto('/home');await page.locator('.todo-trigger').click();
  const todos=page.locator('.todo-popover');
  await expect(todos).toContainText('待办暂时无法更新');
  await expect(todos).not.toContainText('没有待处理的事项。');
  failed=false;await todos.getByRole('button',{name:/重\s*试/}).click();
  await expect(todos).toContainText('没有待处理的事项。');
});

test('场景与官方指南带上下文进入助手且不自动发送',async({page})=>{
  await fixture(page);
  const submitted:string[]=[];
  page.on('request',r=>{
    const path=new URL(r.url()).pathname;
    if(r.method()==='POST' && (path.endsWith('/chat/stream') || path.endsWith('/assist'))) submitted.push(path);
  });
  const input=page.getByRole('complementary',{name:'OpsWarden 运维助手'}).getByLabel('给维护助手发消息');
  await page.goto('/knowledge');
  await page.locator('.kb-toolbar').getByText('按场景查找').click();
  await page.getByRole('button',{name:'按此场景提问',exact:true}).first().click();
  await expect(input).toHaveValue(/尚未提交自己网站的日志/);
  await expect(page).toHaveURL(/knowledge\?tab=scenarios/);
  await page.goto('/knowledge?tab=official');await page.getByRole('button',{name:'就这份资料提问',exact:true}).click();
  await expect(input).toHaveValue(/连接等待超时指南.*2\.x/);
  await expect(page).toHaveURL(/knowledge\?tab=official/);
  expect(submitted).toEqual([]);
});

test('已有问题的中断提问保留网站和证据且不自动发送',async({page})=>{
  await fixture(page,{item:diagnosis});let submitted=0;page.on('request',r=>{if(r.url().includes('/chat/stream'))submitted++;});
  await page.goto('/support/design-case?workflow=auto&question='+encodeURIComponent('继续用已保存证据排查'));
  await expect(page.getByLabel('网站排障问题')).toHaveValue('继续用已保存证据排查');
  await expect(page.getByRole('button',{name:'证据与资料 · 2'})).toBeVisible();
  await expect(page.getByLabel('选择网站')).toBeDisabled();expect(submitted).toBe(0);
});

test('脱敏类别与IP核对展示，且无需强制预览即可提交',async({page})=>{
  await fixture(page);await page.goto('/support/design-case');
  await page.route('**/api/support/evidence/preview',r=>r.fulfill({json:{text:'password=[已脱敏]\n10.0.0.8 GET /orders HTTP 502',replacements:1,findings:[{label:'口令或密钥',count:1,lines:[1]}],review_findings:[{label:'IPv4地址',count:1,lines:[2]}],summary:logSummary}}));
  await page.getByRole('button',{name:'补充证据',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'补充日志或检查证据'});
  const input=dialog.getByLabel('证据文本',{exact:true});
  const submit=dialog.getByRole('button',{name:'提交并分析',exact:true});
  await input.fill('password=original-secret\n10.0.0.8 GET /orders HTTP 502');
  await expect(submit).toBeEnabled();
  await dialog.getByRole('button',{name:'脱敏预览',exact:true}).click();
  await expect(input).toHaveValue('password=[已脱敏]\n10.0.0.8 GET /orders HTTP 502');
  await expect(dialog).toContainText('口令或密钥 1 处');
  await expect(dialog).toContainText('IPv4地址 1 处');
  await input.fill('修改过的文本');
  await expect(dialog.getByLabel('日志关键信息')).toHaveCount(0);
  await expect(submit).toBeEnabled();
  const evidenceUrl=`**/api/support/cases/${record.id}/evidence`;
  await page.route(evidenceUrl,route=>route.fulfill({json:{saved:true}}));
  const saved=page.waitForRequest(evidenceUrl);
  await submit.click();
  expect((await saved).postDataJSON()).toMatchObject({text:'修改过的文本'});
});

test('测试沙箱工单默认显示字段摘要并保留审批入口',async({page})=>{
  await fixture(page);await page.route('**/api/workspace/sessions?*',r=>r.fulfill({json:{items:[],total:0}}));
  await page.route('**/api/remediations/actions',r=>r.fulfill({json:{enabled:false,service:'order-service'}}));
  await page.route('**/api/sessions/demo-approval',r=>r.fulfill({json:{id:'demo-approval',messages:[]}}));
  await page.route('**/api/agent/sessions/demo-approval/pending-approval',r=>r.fulfill({json:{pending:true,approval_id:'approval-one',ticket_draft:{title:'连接池故障工单',service:'order-service',severity:'P1',description:'核对连接释放'}}}));
  await page.goto('/investigation/demo-approval');await expect(page.locator('.approval-card')).toContainText('连接池故障工单');
  await expect(page.locator('.approval-card pre')).not.toBeVisible();await expect(page.getByRole('button',{name:'批准创建工单'})).toBeEnabled();
  await page.getByRole('button',{name:'查看工单原始数据'}).click();await expect(page.locator('.approval-card pre')).toContainText('severity');
});

test('从中断待办重新分析同一问题会创建新的请求',async({page})=>{
  await fixture(page);const ids:string[]=[];
  await page.route('**/api/agent/chat/stream',route=>{
    ids.push(route.request().postDataJSON().request_id);
    return route.fulfill({contentType:'text/event-stream',body:'data: '+JSON.stringify({type:'final',run_id:'design-run',end_reason:'model_error'})+'\n\ndata: {"type":"done"}\n\n'});
  });
  await page.route('**/api/maintenance/todos',route=>route.fulfill({json:{items:[{id:'interrupted',kind:'run',title:'原有问题',state:'运行曾被重启中断',action:'resume_analysis',url:'/support/design-case?workflow=auto&question='+encodeURIComponent('请继续分析原问题')}]}}));
  await page.goto('/support/design-case');await page.getByLabel('网站排障问题').fill('请继续分析原问题');await page.getByRole('button',{name:'发送',exact:true}).click();
  await expect(page.getByRole('button',{name:'重试本次问题',exact:true})).toBeVisible();
  await page.locator('.todo-trigger').click();await page.locator('.todo-popover').getByRole('button',{name:'重新分析',exact:true}).click();
  await expect(page.getByLabel('网站排障问题')).toHaveValue('请继续分析原问题');expect(ids).toHaveLength(1);
  await page.getByRole('button',{name:'发送',exact:true}).click();await expect.poll(()=>ids.length).toBe(2);expect(ids[0]).not.toBe(ids[1]);
});

test('阅读指南时在旁边提问保留原页面且不自动发送',async({page})=>{
  await fixture(page);let calls=0;page.on('request',request=>{if(request.url().includes('/api/agent/chat/stream'))calls++;});
  await page.goto('/knowledge?tab=official');await page.getByRole('button',{name:'查看原文出处',exact:true}).click();
  await page.getByRole('dialog',{name:'引用来源'}).getByRole('button',{name:'就这份资料提问',exact:true}).click();
  await expect(page).toHaveURL('/knowledge?tab=official');
  await expect(page.getByRole('complementary',{name:'OpsWarden 运维助手'}).getByLabel('给维护助手发消息')).toHaveValue(/连接等待超时指南.*2.x/);
  expect(calls).toBe(0);
});

for(const width of [1280,390])test(`v3 ${width}px 紧凑登录和免密访客入口`,async({page},info)=>{
  await page.setViewportSize({width,height:844});await fixture(page,{signedIn:false});
  await page.route('**/auth/options',route=>route.fulfill({json:{registration_enabled:false,guest_enabled:true}}));
  await page.goto('/home');await expect(page.getByRole('button',{name:'访客直接进入',exact:true})).toBeVisible();
  await expect(page.locator('.auth-confirmation-space')).toHaveCount(0);await expect(page.locator('.visitor-login code')).toHaveCount(0);
  const card=page.locator('.login-card');const login=await card.boundingBox();expect(login!.height).toBeLessThan(450);
  await page.screenshot({path:info.outputPath('login-v3.png'),animations:'disabled'});
  await page.locator('.notice-banner').getByRole('button').click();await expect(page.locator('.notice-banner')).not.toBeVisible();await noOverflow(page);
});

test('v3 全局搜索键盘选择、资料来源与失败提示',async({page})=>{
  await fixture(page);await page.route('**/api/workspace/documents?*',route=>route.fulfill({json:{items:[],total:0,page:1,page_size:6}}));
  await page.goto('/home');await page.keyboard.press('Control+k');const search=page.getByRole('dialog',{name:'搜索网站、问题与资料'});
  await expect(search.getByRole('option',{name:/个人网站.*网站/})).toBeVisible();
  await search.getByLabel('全局搜索关键词').press('ArrowDown');await expect(search.getByRole('option').nth(1)).toHaveAttribute('aria-selected','true');
  await search.getByLabel('全局搜索关键词').press('ArrowUp');await search.getByLabel('全局搜索关键词').press('Enter');await expect(page).toHaveURL('/websites/design-site');
  await expect(search).not.toBeVisible();await page.getByRole('button',{name:'全局搜索',exact:true}).click();
  await search.getByLabel('全局搜索关键词').fill('连接等待');await search.getByRole('option',{name:/连接等待超时指南.*官方资料/}).click();
  await expect(page.locator('.ant-drawer-open')).toContainText('核对超时日志与实际连接使用情况。');await page.locator('.ant-drawer-open .ant-drawer-close').click();
  await page.route('**/api/workspace/sites?*',route=>route.fulfill({status:503,json:{detail:'暂时失败'}}));
  await page.getByRole('button',{name:'全局搜索',exact:true}).click();await expect(search).toContainText('部分搜索结果加载失败');
  await page.keyboard.press('Escape');await expect(search).not.toBeVisible();await expect(page.getByRole('button',{name:'全局搜索',exact:true})).toBeFocused();
});

test('v3 导航折叠持久、面包屑与小屏抽屉',async({page},info)=>{
  await fixture(page);await page.setViewportSize({width:1440,height:900});await page.goto('/websites/design-site');
  await page.getByRole('button',{name:'折叠导航',exact:true}).click();await expect(page.locator('.main-sidebar')).toHaveClass(/ant-layout-sider-collapsed/);
  await page.reload();await expect(page.locator('.main-sidebar')).toHaveClass(/ant-layout-sider-collapsed/);
  await page.getByRole('button',{name:'展开导航',exact:true}).click();await expect(page.locator('.main-sidebar')).not.toHaveClass(/ant-layout-sider-collapsed/);
  await expect(page.getByRole('navigation',{name:'面包屑'})).toContainText('个人网站');
  await page.getByRole('navigation',{name:'面包屑'}).getByRole('link',{name:'纳管站点',exact:true}).click();await expect(page).toHaveURL('/websites');
  await page.setViewportSize({width:800,height:900});await expect(page.locator('.main-sidebar')).toHaveClass(/ant-layout-sider-collapsed/);
  await page.setViewportSize({width:390,height:844});await expect(page.locator('.main-sidebar')).toHaveCount(0);
  await page.getByRole('button',{name:'打开功能导航'}).click();
  const siteNavigation=page.getByRole('dialog',{name:'功能导航'}).getByText('纳管站点',{exact:true});
  await siteNavigation.click();await expect(page).toHaveURL('/websites');await noOverflow(page);await page.screenshot({path:info.outputPath('navigation-v3.png'),animations:'disabled'});
});

test('驾驶舱空态可登记站点，问题中心可新建问题',async({page})=>{
  await fixture(page);await page.route('**/api/workspace/sites?*',route=>route.fulfill({json:{items:[],total:0,page:1,page_size:6}}));
  await page.goto('/home');await expect(page.getByRole('heading',{name:'登记第一个网站，开始守护。'})).toBeVisible();
  await page.getByRole('button',{name:'添加网站',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'添加网站'})).toBeVisible();
  await expect(page).toHaveURL('/websites');
  await page.goto('/issues');
  await page.getByRole('button',{name:/新建问题/}).click();
  await expect(page.getByRole('dialog',{name:'新建问题记录'})).toBeVisible();
});

test('v3 访客搜索提供审批和评测只读入口，空结果可退出',async({page})=>{
  await fixture(page,{guest:true});
  await page.route('**/api/workspace/documents?*',route=>route.fulfill({json:{items:[],total:0,page:1,page_size:6}}));
  await page.goto('/home');await expect(page.getByLabel('开始使用')).toHaveCount(0);
  await page.getByRole('button',{name:'全局搜索',exact:true}).click();const dialog=page.getByRole('dialog',{name:/搜索网站、问题与资料/});
  await expect(dialog.getByRole('option',{name:/个人网站/})).toBeVisible();
  await expect(dialog.getByRole('option',{name:/上传手册|记录新问题/})).toHaveCount(0);
  await expect(dialog.getByRole('option',{name:/待我处理/})).toBeVisible();
  await expect(dialog.getByRole('option',{name:/效果评测中心/})).toBeVisible();
  await page.route('**/api/workspace/sites?*',route=>route.fulfill({json:{items:[],total:0,page:1,page_size:6}}));
  await page.route('**/api/workspace/cases?*',route=>route.fulfill({json:{items:[],total:0,page:1,page_size:6}}));
  await dialog.getByLabel('全局搜索关键词').fill('没有匹配的名字');await expect(dialog).toContainText('没有找到可访问的匹配记录');
  await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();
});

for(const width of [1440,1024,390])test(`${width}px 首页默认全宽并显示空待办`,async({page},info)=>{
  await page.setViewportSize({width,height:900});await fixture(page);await page.goto('/home');
  await expect(page.getByLabel('站点 SLA 脉冲条')).toBeVisible();
  await expect(page.getByRole('complementary',{name:'OpsWarden 运维助手'})).toBeHidden();
  await page.getByRole('button',{name:'待办 0',exact:true}).click();
  await expect(page.locator('.todo-popover')).toContainText('没有待处理的事项。');
  await noOverflow(page);await page.screenshot({path:info.outputPath('sparse-home.png'),animations:'disabled'});
});

for(const width of [900,390])test(`${width}px 优化顶栏身份和通知入口`,async({page},info)=>{
  await page.setViewportSize({width,height:844});await fixture(page);await page.goto('/home');
  await expect(page.locator('.app-header .role-tag')).toHaveCount(0);
  const todo=page.getByRole('button',{name:'待办 0',exact:true});await expect(todo).toBeVisible();await expect(todo.locator('.ant-badge')).toBeVisible();
  await todo.click();await expect(page.locator('.todo-popover')).toContainText('没有待处理的事项。');await todo.click();
  await expect(page.locator('.global-search-trigger > span:not(.ant-btn-icon)')).toBeHidden();
  await page.getByRole('button',{name:'账号：design_user',exact:true}).click();await expect(page.locator('.account-identity')).toContainText('普通用户');
  await page.keyboard.press('Escape');await noOverflow(page);await page.screenshot({path:info.outputPath('compact-header.png'),animations:'disabled'});
});

test('优化助手保留唯一主结论，详情按需展开和手机网站整行',async({page},info)=>{
  const summary='先核对同一请求的上游监听与应用日志，目前还不能确认根因。';
  const item:PersonalCase={...diagnosis,report:{...diagnosis.report!,workflow:'consult',summary}};
  await fixture(page,{item,messages:[history[0],{role:'assistant',content:summary}]});await page.setViewportSize({width:390,height:844});await page.goto('/support/design-case');
  await expect(page.getByText(summary,{exact:true})).toHaveCount(1);await expect(page.locator('.support-answer')).toBeVisible();
  await expect(page.locator('.maintenance-timeline')).not.toBeVisible();
  const select=await page.locator('.issue-topbar-actions .ant-select').boundingBox(),tools=await page.locator('.issue-topbar-actions').boundingBox(),evidence=await page.locator('.support-evidence-trigger').boundingBox();
  expect(select!.width).toBeGreaterThan(tools!.width-2);expect(evidence!.y).toBeGreaterThanOrEqual(select!.y+select!.height);
  await page.screenshot({path:info.outputPath('focused-answer.png'),animations:'disabled'});
  await page.getByText('分析详情',{exact:true}).click();await expect(page.locator('.maintenance-timeline')).toContainText('登记问题');
  await page.getByText('分析详情',{exact:true}).click();await expect(page.locator('.maintenance-timeline')).not.toBeVisible();await noOverflow(page);
});

test('关闭测试沙箱后旧链接仍留在产品演示',async({page})=>{
  await fixture(page,{role:'admin',tenantId:'default'});
  await page.route('**/auth/options',route=>route.fulfill({json:{drill_enabled:false}}));
  await page.route('**/api/workspace/tickets?*',route=>route.fulfill({json:{items:[],total:0}}));
  await page.route('**/api/workspace/pending-work?*',route=>route.fulfill({json:{items:[],total:0}}));
  const repairRequests:string[]=[];
  page.on('request',request=>{if(request.url().includes('/api/workspace/remediations'))repairRequests.push(request.url());});
  await page.goto('/investigation/old-session');
  await expect(page).toHaveURL(/\/demo\/sandbox\/old-session$/);
  await expect(page.getByText('当前部署未启用测试沙箱')).toBeVisible();
  await expect(page.getByRole('tab',{name:'测试沙箱'})).toHaveCount(0);
  await page.keyboard.press('Control+k');
  await page.getByLabel('全局搜索关键词').fill('产品演示');
  await expect(page.getByRole('option',{name:/产品演示/})).toBeVisible();
  await page.keyboard.press('Escape');
  await page.goto('/operations');
  await expect(page.getByText('待处理 · 0',{exact:true})).toBeVisible();
  await expect(page.getByText('跟进工单 · 0',{exact:true})).toBeVisible();
  expect(repairRequests).toEqual([]);
});

test('演练调查示例使用当前配置的服务名',async({page})=>{
  await fixture(page,{role:'admin',tenantId:'default'});
  await page.route('**/api/workspace/sessions?*',r=>r.fulfill({json:{items:[],total:0}}));
  await page.route('**/api/remediations/actions',r=>r.fulfill({json:{enabled:false,service:'orders-drill-service'}}));
  await page.goto('/investigation');
  await page.getByRole('button',{name:'填入调查示例'}).click();
  await expect(page.getByLabel('调查问题')).toHaveValue(/orders-drill-service/);
});


test('停止演练调查即时反馈并请求当前运行',async({page})=>{
  await fixture(page,{role:'admin'});
  await page.route('**/api/workspace/sessions?*',r=>r.fulfill({json:{items:[],total:0}}));
  await page.route('**/api/sessions',r=>r.fulfill({json:{id:'t78-session',title:'演练调查'}}));
  await page.route('**/api/remediations/actions',r=>r.fulfill({json:{enabled:false,service:'order-service'}}));
  const cancel=page.waitForRequest(r=>r.url().endsWith('/api/agent/runs/design-run/cancel'));
  await page.addInitScript(()=>{
    const original=window.fetch;
    window.fetch=async(input,init)=>{
      if(String(input)!=='/api/agent/chat/stream')return original(input,init);
      return new Response(new ReadableStream({start(controller){
        const event={type:'connected',run_id:'design-run'};
        controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify(event)+'\n\n'));
        init?.signal?.addEventListener('abort',()=>controller.close(),{once:true});
      }}),{headers:{'Content-Type':'text/event-stream'}});
    };
  });
  await page.goto('/investigation');
  await page.getByLabel('调查问题').fill('检查演练连接池');
  await page.getByRole('button',{name:'开始调查'}).click();
  await page.getByRole('button',{name:'停止调查'}).click();
  await expect(page.getByText('已请求停止',{exact:true})).toBeVisible({timeout:2000});
  expect((await cancel).method()).toBe('POST');
});
