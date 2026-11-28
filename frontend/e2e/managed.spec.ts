import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';

test('Docker 纳管站点审批修复及性能诊断', async ({page, request}) => {
  test.skip(process.env.OPSPILOT_V2_BROWSER !== '1', '需要本地 v2 Docker 沙箱');
  test.setTimeout(110_000);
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
  const fingerprint=createHash('sha256').update(site.id+':application').digest('hex');
  compose('exec','-T','redis','redis-cli','DEL',`opspilot:incident:cool:${site.id}:${fingerprint}`);
  try {
    compose('stop','target-app');
    let incidentId='';
    await expect.poll(async()=>{
      const pending=(await list()).find((row:{id:string;status:string})=>!previous.has(row.id)&&row.status==='awaiting_approval');
      incidentId=pending?.id||'';
      return Boolean(incidentId);
    },{timeout:60000}).toBeTruthy();
    const approvalUrl = new URL('/managed?incident='+incidentId, process.env.OPSPILOT_TEST_URL || 'http://127.0.0.1:8002').href;
    const mailpit = 'http://127.0.0.1:8025/api/v1';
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
    await page.goto(approvalLink);
    await page.getByRole('button',{name:'批准修复',exact:true}).click();
    await page.getByRole('button',{name:'确认批准',exact:true}).click();
    await expect(page.getByText('复测通过',{exact:true})).toBeVisible({timeout:25000});
    compose('exec','-T','target-app','sh','-ec',"printf '2.5\\n' > /app/data/slow.sec");
    await request.get('http://127.0.0.1:8086/orders');
    await page.getByRole('tab',{name:'协同排障',exact:true}).click();
    await page.getByLabel('站点排查问题').fill('哪个接口慢，主要耗时在哪里？');
    await page.getByRole('button',{name:'开始排查',exact:true}).click();
    await expect(page.getByText(/\/orders 的 P95.*上游占/)).toBeVisible({timeout:16000});
  } finally {
    compose('start','target-app');
    compose('exec','-T','target-app','sh','-ec',"printf '0\\n' > /app/data/slow.sec");
  }
});

test('v2 首页工作台全景展示、常驻运维助手与访客只读态', async ({browser, page, request}) => {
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
  await expect(page.getByText('主机实时水位', {exact: true})).toBeVisible();
  await expect(page.getByText('容器状态与站点全貌拓扑', {exact: true})).toBeVisible();
  await expect(page.getByText('OpsPilot 运维助手', {exact: true})).toBeVisible();
  await expect(page.getByText('opspilot-v2-target-app', {exact: true})).toBeVisible();

  await page.getByLabel('向工作台运维助手提问').fill('请查看当前站点接口耗时与水位情况');
  await page.getByRole('button', {name: '发送', exact: true}).click();
  await expect(page.getByRole('log', {name: '工作台运维助手对话'})).toContainText('已采集站点实时证据', {timeout: 20000});

  await page.getByRole('button', {name: '全屏展开助手', exact: true}).click();
  await expect(page.getByRole('button', {name: '恢复工作台分栏', exact: true})).toBeVisible();
  await page.getByRole('button', {name: '恢复工作台分栏', exact: true}).click();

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
      await expect(guestPage.getByText('OpsPilot 运维助手', {exact: true})).toBeVisible();
      await expect(guestPage.getByRole('button', {name: /登记站点/})).toBeDisabled();
      await guestPage.goto('/managed?view=incidents');
      await expect(guestPage.getByRole('tab', {name: '告警与审批'})).toBeVisible();
      await expect(guestPage.getByRole('button', {name: '租户凭据'})).toBeDisabled();
    } finally {
      await guestContext.close();
    }
  }
});
