import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

test('Docker 业务路由告警、审批复测和定时备份恢复', async ({page, request}) => {
  test.skip(process.env.OPSPILOT_V2_BROWSER !== '1', '需要本地 v2 Docker 沙箱');
  test.setTimeout(190_000);
  const repo = resolve('..');
  const env = resolve(repo, 'data/v2-sandbox.env');
  const password = readFileSync(env, 'utf8').split(/\r?\n/)
    .find(line => line.startsWith('OPSPILOT_SANDBOX_PASSWORD='))?.split('=')[1];
  const login = await request.post('/auth/login', {data: {username: 'sandbox-owner', password}});
  expect(login.ok()).toBeTruthy();
  const auth = await login.json(), headers = {Authorization: 'Bearer ' + auth.access_token};
  const sites = await (await request.get('/api/support/sites', {headers})).json();
  const site = sites.find((row: {url: string}) => row.url === 'http://target-nginx/health');
  expect(site).toBeTruthy();
  const root = '/api/managed/sites/' + site.id + '/operations';
  const listRuns = async () => (await (await request.get(root + '/runs', {headers})).json()) as {
    id: string; skill: string; schedule_id: string | null; status: string; result: {backup_id?: string; verified?: boolean; counts?: Record<string, number>};
  }[];
  const compose = (...args: string[]) => execFileSync('docker', [
    'compose', '--env-file', env, '-f', 'dev_sandbox/docker-compose.yml', ...args,
  ], {cwd: repo, timeout: 30000});
  const label = '订单路由异常 ' + Date.now();
  const rule = {name: label, metric: 'http_5xx', path: '/orders', window_minutes: 1, min_samples: 8,
    threshold: 80, recover_below: 15, skill: 'restart_container', target: 'opspilot-v2-target-app', enabled: true};
  const schedule = {name: '本地联验定时备份', expression: '* * * * *', timezone: 'UTC', skill: 'backup', enabled: true};
  let ruleId = '', scheduleId = '';
  const orderUrl = 'http://127.0.0.1:8086/orders';
  const healthUrl = 'http://127.0.0.1:8086/health';
  await page.addInitScript(value => sessionStorage.setItem('opspilot.auth', JSON.stringify(value)), auth);
  await expect.poll(async () => {
    const body = await (await request.get(root + '/history/sources', {headers})).json();
    return body.available?.includes('nginx_access') ?? false;
  }, {timeout: 30_000}).toBeTruthy();
  expect((await request.put(root + '/history/sources', {headers, data: {sources: ['nginx_access']}})).ok()).toBeTruthy();
  try {
    const planned = await request.post(root + '/schedules', {headers, data: schedule});
    expect(planned.ok()).toBeTruthy();
    scheduleId = (await planned.json()).id;
    const injectionStart = new Date(Math.floor(Date.now() / 1000) * 1000 - 1000).toISOString();
    compose('exec', '-T', 'target-app', 'sh', '-ec', 'printf 503 > /app/data/orders-status');
    expect((await request.get(healthUrl)).status()).toBe(200);
    for (let sample = 0; sample < 8; sample++) expect((await request.get(orderUrl)).status()).toBe(503);
    await expect.poll(async () => {
      const data = await (await request.get(root + '/history', {
        headers, params: {path: '/orders', status: 503, start: injectionStart},
      })).json();
      return data.total;
    }, {timeout: 30_000}).toBeGreaterThanOrEqual(8);
    await expect.poll(async () => (await (await request.post(root + '/rules/preview', {headers, data: rule})).json()).status)
      .toBe('firing');
    const created = await request.post(root + '/rules', {headers, data: rule});
    expect(created.ok()).toBeTruthy();
    ruleId = (await created.json()).id;
    let incidentId = '';
    await expect.poll(async () => {
      const rows = await (await request.get('/api/managed/incidents', {headers, params: {site_id: site.id}})).json();
      const row = rows.find((item: {classification: string; status: string}) => item.classification === label &&
        item.status === 'awaiting_approval');
      incidentId = row?.id ?? '';
      return !!incidentId;
    }, {timeout: 85_000}).toBeTruthy();
    const snapshot = await (await request.get('/api/managed/incidents/' + incidentId + '/snapshot', {headers})).json();
    expect(snapshot.rule.path).toBe('/orders');
    expect(snapshot.logs.some((log: {lines: {text: string}[]}) => log.lines.some(line => line.text.includes('/orders')))).toBeTruthy();
    await page.goto('/managed?incident=' + incidentId);
    await page.getByRole('button', {name: '批准执行', exact: true}).click();
    await page.getByRole('dialog').getByRole('button', {name: '批准执行', exact: true}).click();
    await expect(page.getByText('复测通过', {exact: true})).toBeVisible({timeout: 65_000});
    expect((await request.get(orderUrl)).status()).toBe(200);
    const detail = await (await request.get('/api/managed/incidents/' + incidentId, {headers})).json();
    expect(detail.ticket.result.trace.find((step: {phase: string}) => step.phase === 'precheck').probe.status).toBe(503);
    await page.getByRole('button', {name: '生成 Runbook 草稿', exact: true}).click();
    await expect(page.getByLabel('手册正文')).toHaveValue(/外部探针复测/);
    await page.getByRole('button', {name: '确认发布', exact: true}).click();
    await expect(page.getByText(/手册版本已提交入库并绑定本站点/)).toBeVisible();

    let backupId = '';
    await expect.poll(async () => {
      backupId = (await listRuns()).find(row => row.schedule_id === scheduleId && row.status === 'succeeded')?.id ?? '';
      return !!backupId;
    }, {timeout: 65_000}).toBeTruthy();
    expect((await request.get(root + '/backups/' + backupId + '/download', {headers})).ok()).toBeTruthy();
    await page.goto('/managed?view=operations&site=' + site.id);
    await page.getByLabel('站点任务类别').click();
    await page.getByText('备份与恢复', {exact: true}).last().click();
    const backupRow = page.getByRole('row').filter({has: page.getByRole('button', {name: '恢复校验', exact: true})}).first();
    const previousRestores = new Set((await listRuns()).map(row => row.id));
    await backupRow.getByRole('button', {name: '恢复校验', exact: true}).click();
    await expect.poll(async () => (await listRuns()).some(row =>
      !previousRestores.has(row.id) && row.skill === 'restore_check' && row.result.verified),
      {timeout: 25_000}).toBeTruthy();
  } finally {
    if (ruleId) await request.put(root + '/rules/' + ruleId, {headers, data: {...rule, enabled: false}});
    if (scheduleId) await request.put(root + '/schedules/' + scheduleId, {headers, data: {...schedule, enabled: false}});
    compose('exec', '-T', 'target-app', 'sh', '-ec', 'printf 200 > /app/data/orders-status');
  }
});
