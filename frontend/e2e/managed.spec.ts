import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';

test('Docker 纳管站点审批修复及性能诊断', async ({page, request}) => {
  test.skip(process.env.OPSPILOT_V2_BROWSER !== '1', '需要本地 v2 Docker 沙箱');
  test.setTimeout(145_000);
  const root = resolve('..');
  const envPath = resolve(root, 'data/v2-sandbox.env');
  const password = readFileSync(envPath, 'utf8').split(/\r?\n/)
    .find(line=>line.startsWith('OPSPILOT_SANDBOX_PASSWORD='))?.split('=')[1];
  const logged = await request.post('/auth/login', {data:{username:'sandbox-owner',password}});
  expect(logged.ok()).toBeTruthy();
  const auth=await logged.json(),headers={Authorization:'Bearer '+auth.access_token};
  const sites=await (await request.get('/api/support/sites',{headers})).json();
  const site=sites.find((row:{url:string})=>row.url==='http://target-nginx/health');
  const compose=(...args:string[])=>execFileSync('docker',['compose','--env-file',envPath,'-f','dev_sandbox/docker-compose.yml',...args],{cwd:root,timeout:30000});
  const list=async()=>await (await request.get('/api/managed/incidents',{headers,params:{site_id:site.id}})).json();
  const previous=new Set((await list()).map((row:{id:string})=>row.id));
  await page.addInitScript(value=>sessionStorage.setItem('opspilot.auth',JSON.stringify(value)),auth);
  await page.goto('/managed');
  await page.getByRole('combobox', {name:'纳管站点'}).click();
  await page.locator('.ant-select-item-option-content').filter({hasText:/^本地靶机$/}).click({timeout:8000});
  await expect(page.getByText('Agent 在线',{exact:true})).toBeVisible();
  const mailpit = 'http://127.0.0.1:8025/api/v1';
  const inbox = async () => (await (await request.get(mailpit+'/messages')).json()).messages as {ID:string;Subject:string}[];
  const oldMail = new Set((await inbox()).map(row=>row.ID));
  await page.getByRole('tab',{name:'接入检查',exact:true}).click();
  await page.getByRole('button',{name:'开始检查',exact:true}).click();
  await expect(page.getByText('HTTP 200',{exact:true}).last()).toBeVisible();
  await page.getByRole('button',{name:'填入 502 样例'}).click();
  await page.getByRole('button',{name:'预览归并'}).click();
  await expect(page.getByText(/将新建问题|将归并到已有问题/)).toBeVisible();
  await page.getByRole('button',{name:'发送测试邮件'}).click();
  await expect.poll(async()=> (await inbox()).some(row=>!oldMail.has(row.ID)&&row.Subject.includes('OpsWarden 通知测试'))).toBeTruthy();
  try {
    compose('stop','target-app');
    let incidentId='';
    await expect.poll(async()=>{
      const pending=(await list()).find((row:{id:string;status:string})=>!previous.has(row.id)&&row.status==='awaiting_approval');
      incidentId=pending?.id||'';
      return Boolean(incidentId);
    },{timeout:60000}).toBeTruthy();
    const approvalUrl = new URL('/managed?incident='+incidentId, process.env.OPSPILOT_TEST_URL || 'http://127.0.0.1:8002').href;
    let approvalLink = '';
    await expect.poll(async()=>{
      const mailbox = await (await request.get(mailpit+'/messages')).json();
      for (const message of mailbox.messages.filter((row:{Subject:string})=>row.Subject.includes('待审批')).slice(0, 3)) {
        const {Text:body} = await (await request.get(mailpit+'/message/'+message.ID)).json();
        if (body.includes(approvalUrl) && body.includes('restart_container')) {
          approvalLink = body.split(/\r?\n/).find((line:string)=>line === approvalUrl) || '';
          break;
        }
      }
      return approvalLink;
    },{timeout:15000}).toBe(approvalUrl);
    const details = async () => (await request.get(`/api/managed/incidents/${incidentId}`,{headers})).json();
    const opened = await details();
    expect(opened.notices.map((row:{phase:string;status:string})=>[row.phase,row.status])).toEqual([
      ['initial','sent'],['analysis','sent'],
    ]);
    const snapshot = await (await request.get(`/api/managed/incidents/${incidentId}/snapshot`,{headers})).json();
    expect(snapshot.probes.some((row:{http_status:number})=>row.http_status===502)).toBeTruthy();
    expect(snapshot.logs.find((row:{source:string})=>row.source==='nginx_access').lines.length).toBeGreaterThan(0);
    await page.goto(approvalLink);
    await page.getByRole('link',{name:'Nginx 访问日志',exact:true}).click();
    await expect(page).toHaveURL(/\/observability\/logs\?.*incident=/);
    await expect(page.getByText('故障证据快照',{exact:true})).toBeVisible();
    await page.goto(approvalLink);
    await page.getByRole('button',{name:'批准执行',exact:true}).click();
    await page.getByRole('dialog').getByRole('button',{name:'批准执行',exact:true}).click();
    await expect(page.getByText('复测通过',{exact:true})).toBeVisible({timeout:25000});
    await expect.poll(async()=> (await details()).notices.find((row:{phase:string})=>row.phase==='recovery')?.status).toBe('sent');
    await page.getByRole('button',{name:'生成 Runbook 草稿',exact:true}).click();
    await expect(page.getByLabel('手册正文')).toHaveValue(/外部探针复测/);
    await page.getByLabel('手册标题').fill('本地靶机 502 复盘手册');
    await page.getByRole('button',{name:'确认发布',exact:true}).click();
    await expect(page.getByText(/手册版本已提交入库并绑定本站点/)).toBeVisible();
    await page.getByRole('tab',{name:'巡检报告',exact:true}).click();
    await page.getByRole('button',{name:'生成日报',exact:true}).click();
    await expect(page.getByText(/实收探针 [1-9]/)).toBeVisible();
    compose('exec','-T','target-app','sh','-ec',"printf '2.5\\n' > /app/data/slow.sec");
    await request.get('http://127.0.0.1:8086/orders');
    await page.getByRole('button',{name:'交给助手',exact:true}).first().click();
    await page.getByLabel('给维护助手发消息').fill('哪个接口慢，主要耗时在哪里？');
    await page.getByRole('button',{name:'发送',exact:true}).click();
    await expect(page.getByText(/\/orders 的 P95.*上游占/)).toBeVisible({timeout:16000});
  } finally {
    compose('start','target-app');
    compose('exec','-T','target-app','sh','-ec',"printf '0\\n' > /app/data/slow.sec");
  }
});

test('v2.1 首页下钻、四种助手形态与访客只读态', async ({browser, page, request}) => {
  test.skip(process.env.OPSPILOT_V2_BROWSER !== '1', '需要本地 v2 Docker 沙箱');
  test.setTimeout(60_000);
  const root = resolve('..');
  const envPath = resolve(root, 'data/v2-sandbox.env');
  const password = readFileSync(envPath, 'utf8').split(/\r?\n/)
    .find(line => line.startsWith('OPSPILOT_SANDBOX_PASSWORD='))?.split('=')[1];
  const logged = await request.post('/auth/login', {data: {username: 'sandbox-owner', password}});
  expect(logged.ok()).toBeTruthy();
  const auth = await logged.json();
  await page.setViewportSize({width: 1440, height: 900});
  await page.addInitScript(value => sessionStorage.setItem('opspilot.auth', JSON.stringify(value)), auth);
  await page.goto('/home');
  await page.getByRole('combobox', {name:'选择工作台站点'}).click();
  await page.locator('.ant-select-item-option-content').filter({hasText:/^本地靶机$/}).click({timeout:8000});

  await expect(page.getByText('Agent 在线', {exact: true})).toBeVisible({timeout: 15000});
  await expect(page.getByLabel('站点 SLA 脉冲条')).toContainText('本地靶机');
  await page.getByRole('button',{name:'下钻 本地靶机'}).click();
  await expect(page.getByText('主机实时水位', {exact: true})).toBeVisible();
  await expect(page.getByText('容器状态与站点全貌拓扑', {exact: true})).toBeVisible();
  await expect(page.getByText('opspilot-v2-target-app', {exact: true})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog',{name:/站点态势/})).toBeHidden();

  await page.getByRole('button',{name:'智能维护助手',exact:true}).click();
  await expect(page.getByLabel('助手绑定站点')).toBeVisible();
  await page.getByLabel('给维护助手发消息').fill('请查看当前站点接口耗时与水位情况');
  await page.getByRole('button', {name: '发送', exact: true}).click();
  const chat=page.getByRole('log',{name:'聊天记录'});
  await expect(chat).toContainText('已采集站点实时证据',{timeout:20000});
  await expect(chat.getByText('已完成',{exact:true})).toBeVisible({timeout:25000});
  await chat.getByText(/执行过程/).click();
  await expect(chat.getByText('已加载站点热状态与运维须知')).toBeVisible();

  await page.getByRole('button',{name:/钉选右侧/}).click({timeout:8000});
  await expect(page.locator('.assistant-surface.is-pinned')).toBeVisible();
  await page.getByRole('complementary',{name:'OpsWarden 运维助手'}).getByRole('button',{name:/恢复抽屉/}).click({timeout:8000});
  await expect(page.locator('.assistant-surface.is-drawer')).toBeVisible();
  await page.getByRole('button',{name:'全屏打开'}).click();
  await expect(page).toHaveURL(/\/aiops\/chat\//);
  await expect(chat).toContainText('请查看当前站点接口耗时与水位情况');

  await page.setViewportSize({width: 390, height: 844});
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

  // 验证访客登录态可完整浏览工作台但写操作按钮禁用
  const options = await (await request.get('/auth/options')).json();
  expect(options.guest_enabled).toBe(true);
  expect(options).not.toHaveProperty('visitor');
  {
    const guestContext = await browser.newContext({baseURL: process.env.OPSPILOT_TEST_URL || 'http://127.0.0.1:8002', viewport: {width: 1440, height: 900}});
    try {
      const guestPage = await guestContext.newPage();
      await guestPage.goto('/home');
      await guestPage.getByRole('button', {name: '访客直接进入', exact: true}).click();
      await expect(guestPage.getByText('当前为访客浏览模式', {exact: false})).toBeVisible({timeout: 15000});
      await expect(guestPage.getByLabel('站点 SLA 脉冲条')).toBeVisible();
      await expect(guestPage.getByRole('button', {name: /接入新服务器/})).toHaveCount(0);
      await guestPage.getByRole('button',{name:'智能维护助手',exact:true}).click();
      await expect(guestPage.getByRole('switch',{name:'只分析'})).toBeDisabled();
      await expect(guestPage.getByRole('switch',{name:'只分析'})).toBeChecked();
      await guestPage.goto('/managed?view=incidents');
      await expect(guestPage.getByRole('tab', {name: '告警与审批'})).toBeVisible();
      await expect(guestPage.getByRole('button', {name: '租户凭据'})).toHaveCount(0);
    } finally {
      await guestContext.close();
    }
  }
});

test('v2.1 事件日志和审计联动，双主题路由刷新与布局', async ({page,request}) => {
  test.skip(process.env.OPSPILOT_V2_BROWSER !== '1', '需要本地 v2 Docker 沙箱');
  test.setTimeout(90_000);
  const envPath=resolve('..','data/v2-sandbox.env');
  const password=readFileSync(envPath,'utf8').match(/^OPSPILOT_SANDBOX_PASSWORD=(.*)$/m)?.[1].trim();
  const logged=await request.post('/auth/login',{data:{username:'sandbox-owner',password}});
  expect(logged.ok()).toBeTruthy();
  const auth=await logged.json();
  await page.addInitScript(value=>sessionStorage.setItem('opspilot.auth',JSON.stringify(value)),auth);
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/home');
  await page.locator('.todo-trigger').click();
  await expect(page.locator('.todo-popover')).toBeVisible();
  await page.goto('/events');
  await expect(page.locator('.event-lane')).toHaveCount(5);
  await expect(page.locator('.lane-point').first()).toBeVisible();
  await page.locator('.lane-point').first().click();
  await page.getByRole('dialog',{name:'事件详情'}).getByRole('button',{name:'交给助手分析'}).click();
  await expect(page.getByText(/已附加现场证据/)).toBeVisible();

  await request.get('http://127.0.0.1:8086/orders');
  await page.goto('/observability/logs');
  await page.getByRole('combobox',{name:'日志站点'}).click();
  await page.locator('.ant-select-item-option-content').filter({hasText:/本地靶机/}).click({timeout:8000});
  await page.getByRole('combobox',{name:'日志源'}).click();
  await page.locator('.ant-select-item-option-content').filter({hasText:'Nginx 访问日志'}).click({timeout:8000});
  await page.getByLabel('搜索日志').fill('/orders');
  await expect(page.locator('.log-stream mark').first()).toHaveText('/orders');
  await page.getByRole('button',{name:'交给助手诊断'}).click();
  await expect(page.getByText(/已附加现场证据/)).toBeVisible();

  await page.goto('/aiops/config');
  await expect(page.getByText('节点能力边界')).toBeVisible();
  await page.getByRole('button',{name:'租户凭据'}).click();
  await expect(page.getByRole('dialog').last()).toContainText('SMTP');
  await page.goto('/aiops/audit?kind=approval');
  await page.getByRole('button',{name:'查看轨迹'}).first().click();
  await expect(page.getByRole('dialog',{name:'审计轨迹'})).toContainText('现场 Hash');

  const paths=['/home','/managed','/websites','/issues','/support','/knowledge','/operations','/events','/observability/logs','/aiops/chat','/aiops/config','/aiops/audit'];
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:900});
    for (const theme of ['light','dark']) {
      await page.evaluate(mode=>localStorage.setItem('opspilot.theme',mode),theme);
      for (const path of paths) {
        expect((await page.goto(path))?.ok(),path).toBe(true);
        await expect(page.locator('html')).toHaveAttribute('data-theme',theme);
        await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(0);
      }
    }
  }
});
