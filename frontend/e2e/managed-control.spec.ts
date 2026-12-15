import {readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {resolve} from 'node:path';
import {expect,test} from '@playwright/test';

const root='/api/managed';

test('v2.3 指挥台、实时多轮规划、租户急停和检索调试',async({page,request,browser})=>{
  test.skip(process.env.OPSPILOT_V2_BROWSER!=='1','需要本地 v2 Docker 沙箱');
  test.setTimeout(100_000);
  page.setDefaultTimeout(9000);
  const password=readFileSync(resolve('..','data/v2-sandbox.env'),'utf8')
    .match(/^OPSPILOT_SANDBOX_PASSWORD=(.*)$/m)?.[1].trim();
  const login=await request.post('/auth/login',{data:{username:'sandbox-owner',password}});
  expect(login.ok()).toBeTruthy();
  const auth=await login.json(),headers={Authorization:'Bearer '+auth.access_token};
  const sites=await (await request.get('/api/support/sites',{headers})).json();
  const site=sites.find((item:{url:string})=>item.url==='http://target-nginx/health');
  expect(site).toBeTruthy();
  await expect.poll(async()=>{
    const response=await request.get(`${root}/sites/${site.id}/inventory`,{headers});
    return response.ok()?response.json():{status:response.status()};
  },{timeout:30000}).toMatchObject({online:true,inventory_ready:true,
    containers:expect.arrayContaining(['opspilot-v2-target-app']),
    log_sources:expect.arrayContaining(['nginx_access'])});
  const original=await (await request.get(root+'/settings',{headers})).json();
  await page.addInitScript(value=>sessionStorage.setItem('opspilot.auth',JSON.stringify(value)),auth);
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/home');
  await expect(page.locator('html')).toHaveAttribute('data-theme','light');
  await expect(page.locator('.main-sidebar .brand')).toContainText('OpsWarden');
  await expect(page).toHaveTitle('OpsWarden 诊断工作台');
  await page.getByRole('button',{name:/系统状态：/}).click();
  await expect(page.locator('.sys-status-panel')).toContainText(/Agent 在线 [1-9]/);
  await expect(page.getByRole('link',{name:/今日 Token/})).toBeVisible();
  try{
    const button=page.getByRole('button',{name:'全局只读急停'});
    if(!original.global_readonly){
      await button.click();
      await page.getByRole('dialog',{name:'开启全局只读？'}).getByRole('button',{name:'开启只读'}).click();
    }
    await expect(page.getByText(/全局只读已开启/)).toBeVisible();
    expect((await (await request.get(root+'/settings',{headers})).json()).global_readonly).toBe(true);
  }finally{
    await request.put(root+'/settings',{headers,data:{global_readonly:original.global_readonly}});
  }
  await page.locator('.status-strip-row').filter({hasText:'本地靶机'}).click();
  await page.getByRole('button',{name:'排查',exact:true}).click();
  const chat=page.getByRole('log',{name:'聊天记录'});
  await page.getByLabel('给维护助手发消息').fill('查询最近两小时的主机与探针趋势');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  const live=chat.getByRole('region',{name:'排查过程'});
  await expect(live.getByText('模型规划 · 第 1 轮',{exact:true})).toBeVisible({timeout:15000});
  await expect(live.getByRole('button',{name:/查看排查过程/})).toHaveAttribute('aria-expanded','true');
  await expect(chat.getByText('已完成',{exact:true})).toBeVisible({timeout:20000});
  let trace=chat.getByRole('region',{name:'排查过程'}).last();
  await trace.getByRole('button',{name:/查看排查过程/}).click();
  await expect(trace.getByText('已加载站点热状态与运维须知')).toBeVisible();
  await expect(trace.getByText('模型规划 · 第 3 轮',{exact:true})).toBeVisible();
  await expect(trace.getByText('后验核对通过',{exact:true})).toBeVisible();
  const trendSummary=/取得 \d+ 项指标或探针趋势|当前时间范围内暂无趋势样本/;
  await trace.getByRole('button',{name:trendSummary}).click();
  await expect(trace.locator('.chat-trace-tool-detail')).toContainText('query_metric_trend');
  await expect(trace.locator('.chat-trace-tool-detail')).toContainText('untrusted_log_data');
  await expect(trace.locator('.chat-trace-tool-detail')).toContainText('"window": "2h"');

  await page.getByRole('button',{name:'全屏打开'}).click();
  await expect(page).toHaveURL(/\/aiops\/chat\//);
  const savedChat=new URL(page.url()).pathname;
  await page.reload();
  trace=chat.getByRole('region',{name:'排查过程'}).last();
  await trace.getByRole('button',{name:/查看排查过程/}).click();
  await expect(trace.getByText('模型规划 · 第 3 轮',{exact:true})).toBeVisible();
  await trace.getByRole('button',{name:trendSummary}).click();
  await expect(trace.locator('.chat-trace-tool-detail')).toContainText('untrusted_log_data');

  await page.goto('/home');
  await page.locator('.status-strip-row').filter({hasText:'本地靶机'}).click();
  await page.getByRole('button',{name:'排查',exact:true}).click();
  await page.getByLabel('给维护助手发消息').fill('测试中止站点诊断');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  await expect(chat.getByText('模型规划 · 第 1 轮',{exact:true}).last()).toBeVisible();
  await chat.getByRole('button',{name:'停止生成',exact:true}).click();
  await expect(chat.getByText('已中止',{exact:true})).toBeVisible();

  await page.goto('/knowledge?tab=hybrid');
  await page.getByLabel('检索调试问题').fill('Nginx 502 upstream');
  await page.getByRole('button',{name:'对比三路结果'}).click();
  await expect(page.getByText('Milvus 向量召回',{exact:true})).toBeVisible();
  await expect(page.getByText('BM25 关键词召回',{exact:true})).toBeVisible();
  await expect(page.getByText(/RRF 融合|RRF \+ Rerank/)).toBeVisible();
  await page.getByRole('button',{name:'对比三路结果'}).click();
  await expect(page.getByText('缓存命中',{exact:true})).toBeVisible();

  await page.goto('/nodes?site='+site.id);
  await expect(page.getByRole('tablist').first().getByRole('tab')).toHaveCount(6);
  await expect(page.getByText('Agent 在线',{exact:true})).toBeVisible();
  await page.goto('/observability/collect?site='+site.id);
  await page.getByRole('button',{name:'查看本站接入清单'}).click();
  await expect(page.getByText('WSS 在线',{exact:true})).toBeVisible();
  await expect(page.getByRole('dialog').getByText(/nginx_access/)).toBeVisible();
  await page.getByRole('button',{name:'确认接入'}).click();

  const modelPort=process.env.OPSPILOT_V22_SELF_CHECK_PORT;
  if(modelPort){
    await page.goto('/aiops/config');
    await page.getByLabel('OpenAI 兼容网关').fill('http://127.0.0.1:'+modelPort+'/v1');
    await page.getByLabel('模型名',{exact:true}).fill('sandbox-check');
    await page.getByLabel('API Key',{exact:true}).fill('sandbox-fixture');
    await page.getByRole('button',{name:'连通与工具调用自检'}).click();
    await expect(page.getByText('网关已连通 · 支持工具调用',{exact:true})).toBeVisible();
  }

  for(const path of ['/home','/nodes','/alerts/rules','/backups','/observability/collect','/websites','/support','/operations','/events','/observability/logs','/aiops/config','/evaluation']){
    expect((await page.goto(path))?.status(),path).toBe(200);
    await expect(page.locator('.app-header')).toBeVisible();
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(0);
  }
  await expect(page.getByText(/61\.67%/)).toBeVisible();
  await page.getByRole('button',{name:/^账号：/}).click();
  await page.getByRole('menuitem',{name:'深色模式'}).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(0);
  await page.getByRole('button',{name:/^账号：/}).click();
  await page.getByRole('menuitem',{name:'浅色模式'}).click();
  await page.setViewportSize({width:390,height:844});
  for(const theme of ['light','dark']){
    if(theme==='dark'){
      await page.getByRole('button',{name:/^账号：/}).click();
      await page.getByRole('menuitem',{name:'深色模式'}).click();
    }
    for(const path of ['/home',savedChat,'/nodes','/alerts/rules','/backups','/observability/collect','/aiops/config','/knowledge?tab=hybrid','/evaluation']){
      await page.goto(path);
      await expect(page.locator('html')).toHaveAttribute('data-theme',theme);
      if(path===savedChat) {
        const replay=page.getByRole('region',{name:'排查过程'}).last();
        await replay.getByRole('button',{name:/查看排查过程/}).click();
        await replay.getByRole('button',{name:trendSummary}).click();
        await expect(replay.locator('.chat-trace-tool-detail')).toContainText('untrusted_log_data');
      }
      await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),{message:path}).toBeLessThanOrEqual(0);
    }
  }
  const guest=await browser.newContext();
  try{
    const view=await guest.newPage();
    const base=process.env.OPSPILOT_TEST_URL||'http://127.0.0.1:8002';
    await view.goto(base+'/home');
    await view.getByRole('button',{name:'访客直接进入',exact:true}).click();
    await view.getByRole('button',{name:/系统状态：/}).click();
    await expect(view.getByRole('button',{name:'全局只读急停'})).toHaveCount(0);
    await expect(view.getByRole('button',{name:'接入新服务器'})).toHaveCount(0);
    await view.goto(base+'/aiops/chat');
    await expect(view.getByRole('switch',{name:'只分析'})).toBeChecked();
    await expect(view.getByRole('switch',{name:'只分析'})).toBeDisabled();
  }finally{await guest.close();}
});

test('v2.2 接入向导从登记到 WSS 亮灯',async({page,request})=>{
  test.skip(process.env.OPSPILOT_V2_BROWSER!=='1','需要本地 v2 Docker 沙箱');
  const repo=resolve('..');
  const password=readFileSync(resolve(repo,'data/v2-sandbox.env'),'utf8')
    .match(/^OPSPILOT_SANDBOX_PASSWORD=(.*)$/m)?.[1].trim();
  const login=await request.post('/auth/login',{data:{username:'sandbox-owner',password}});
  expect(login.ok()).toBeTruthy();
  const auth=await login.json(),headers={Authorization:'Bearer '+auth.access_token};
  await page.addInitScript(value=>sessionStorage.setItem('opspilot.auth',JSON.stringify(value)),auth);
  await page.goto('/home');
  await page.getByRole('button',{name:'接入新服务器'}).click();
  const dialog=page.getByRole('dialog',{name:'接入新服务器'});
  const name='接入验收 '+Date.now();
  await dialog.getByLabel('站点名称').fill(name);
  await dialog.getByLabel('监控 URL').fill('http://target-nginx/health?wizard=1');
  await dialog.getByLabel('AI 运维须知').fill('Chrome 向导回归');
  const issued=page.waitForResponse(response=>response.url().endsWith('/agent-token')&&response.request().method()==='POST');
  await dialog.getByRole('button',{name:'登记并签发令牌'}).click();
  const issuedResponse=await issued;
  expect(issuedResponse.ok()).toBeTruthy();
  const {site_id,site_token,control_plane_url}=await issuedResponse.json();
  let peer:ReturnType<typeof spawn>|undefined;
  try{
    await expect(dialog.getByText('sudo sh node_agent/scripts/install.sh',{exact:true})).toBeVisible();
    await dialog.getByRole('tab',{name:'agent.yaml'}).click();
    await expect(dialog.getByRole('tabpanel').locator('pre')).toContainText('site_token:');
    await dialog.getByRole('tab',{name:'systemd'}).click();
    await expect(dialog.getByRole('tabpanel').locator('pre')).toContainText('[Service]');
    await dialog.getByRole('button',{name:'开始等待心跳'}).click();
    await expect(dialog.getByText('等待 WSS 心跳',{exact:true})).toBeVisible();

    const script=`
import asyncio, json, sys, time
from websockets.asyncio.client import connect

async def run():
    url, token = json.load(sys.stdin)
    async with connect(url, additional_headers={"Authorization": "Bearer " + token}) as peer:
        await peer.send(json.dumps({"type": "heartbeat", "ts": int(time.time()),
                                    "metrics": {"mem_pct": 31},
                                    "containers": [{"name": "wizard-fixture", "status": "running"}]}))
        actions = {"inspect_site_topology": {"routes": [{"path": "/health"}]},
                   "list_log_sources": {"sources": ["nginx_access"]}}
        async with asyncio.timeout(25):
            async for raw in peer:
                request = json.loads(raw)
                await peer.send(json.dumps({"type": "rpc_response", "req_id": request["req_id"],
                                            "ok": True, "data": actions.get(request["action"], {})}))

asyncio.run(run())
`;
    peer=spawn(resolve(repo,'.venv/Scripts/python.exe'),['-c',script],{stdio:['pipe','ignore','ignore'],windowsHide:true});
    peer.stdin?.end(JSON.stringify([control_plane_url,site_token]));
    await expect(dialog.getByText('WSS 在线',{exact:true})).toBeVisible();
    await expect(dialog.getByText('wizard-fixture',{exact:true})).toBeVisible();
    await expect(dialog.getByText('/health',{exact:true})).toBeVisible();
    await expect(dialog.getByText('nginx_access',{exact:true})).toBeVisible();
    await dialog.getByRole('button',{name:'确认接入'}).click();
    await expect(dialog).toBeHidden();
    const policy=await (await request.get(`${root}/sites/${site_id}/guardrails`,{headers})).json();
    expect(policy).toMatchObject({autonomy_level:'L2',ops_notes:'Chrome 向导回归'});
  }finally{
    peer?.kill();
    await request.delete('/api/support/sites/'+site_id,{headers});
  }
});
