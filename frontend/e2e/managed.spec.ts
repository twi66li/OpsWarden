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
  const list=async()=>await (await request.get('/api/managed/incidents',{headers})).json();
  const previous=new Set((await list()).map((row:{id:string})=>row.id));
  await page.addInitScript(value=>sessionStorage.setItem('opspilot.auth',JSON.stringify(value)),auth);
  await page.goto('/managed');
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
