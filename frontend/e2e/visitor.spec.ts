import {test,expect} from '@playwright/test';

test.beforeAll(()=>expect(process.env.OPSPILOT_E2E_ISOLATED,'访客浏览器检查必须使用独立测试数据库').toBe('1'));

test('访客额度、日志预览和动态执行轨迹',async({page},info)=>{
  test.skip(process.env.OPSPILOT_V2_BROWSER!=='1','需要本地 v2 Docker 和模型夹具');
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/aiops/chat');
  await page.getByRole('button',{name:'访客直接进入',exact:true}).click();
  const composer=page.getByLabel('给维护助手发消息');
  const chat=page.getByRole('log',{name:'聊天记录'});
  await page.getByRole('button',{name:/日志预览/}).click();
  const preview=page.getByRole('dialog',{name:'日志脱敏预览'});
  await preview.getByLabel('证据文本').fill('2026-12-01 ERROR log password=visitor-e2e-secret');
  await preview.getByRole('button',{name:'脱敏预览',exact:true}).click();
  await expect(preview.getByLabel('证据文本')).not.toHaveValue(/visitor-e2e-secret/);
  await preview.getByRole('button',{name:'附加到提问'}).click();
  await expect(page.getByText(/已附加现场证据/)).toBeVisible();

  await composer.fill('测试中止站点诊断');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  const live=chat.getByRole('region',{name:'执行过程'}).last();
  await expect(live.locator('li[data-tone="running"]')).toContainText('模型规划 · 第 1 轮');
  await page.screenshot({path:info.outputPath('guest-trace-running.png'),animations:'disabled'});
  await live.getByRole('button',{name:'停止生成',exact:true}).click();
  await expect(live.getByText('已中止',{exact:true})).toBeVisible();
  await live.getByRole('button',{name:/思考过程/}).click();
  await expect(live.locator('li[data-tone="stopped"]')).toContainText('模型规划 · 第 1 轮');

  await composer.fill('分析当前站点 Nginx 502 并补充手册指引');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  const reply=chat.locator('.support-message.assistant').last();
  await expect(reply.locator('.assistant-references')).toHaveJSProperty('open',false,{timeout:20_000});
  await expect(reply.locator('.assistant-reference').first()).toBeHidden();
  await live.getByRole('button',{name:/思考过程/}).click();
  await expect(live.locator('li[data-tone="running"]')).toHaveCount(0);
  await expect(live.getByText('查看演示探针',{exact:true})).toBeVisible();
  await reply.locator('.assistant-references summary').click();
  await expect(reply.locator('.assistant-reference').first()).toBeVisible();
  await expect(chat.getByText('已采集站点实时证据',{exact:true})).toHaveCount(0);
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBe(390);
  await page.screenshot({path:info.outputPath('guest-trace-completed.png'),animations:'disabled'});

  await page.getByRole('button',{name:'模型设置',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'模型设置'});
  await settings.getByLabel('Base URL').fill('https://gateway.example/v1');
  await settings.getByLabel('模型 ID').fill('visitor-demo-model');
  await settings.getByLabel('API Key').fill('synthetic-test-key');
  await settings.getByRole('button',{name:'使用自带模型'}).click();
  await expect(page.getByRole('button',{name:'自带模型',exact:true})).toBeVisible();
  await page.route('**/api/managed/sites/*/assist',route=>{
    expect(route.request().headers()['x-opspilot-model-id']).toBe('visitor-demo-model');
    return route.fulfill({contentType:'text/event-stream',body:'data: {"type":"token","text":"自带模型验收"}\n\ndata: {"type":"done"}\n\n'});
  });
  await composer.fill('使用访客自带模型');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  await expect(reply).toContainText('自带模型验收');
});

test('告警红点、折叠导航与访客运维示例',async({page},info)=>{
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/home');
  await page.getByRole('button',{name:'访客直接进入',exact:true}).click();
  const sidebar=page.locator('.main-sidebar');
  const alerts=sidebar.getByRole('menuitem',{name:/告警与工单/});
  const history=sidebar.getByRole('menuitem',{name:/告警历史/});
  await expect(alerts.locator('.ops-nav-alert-dot')).toBeVisible();
  await expect(history).toBeHidden();
  await alerts.click();
  await expect(history.locator('.ops-nav-alert-dot')).toBeVisible();
  await history.click();
  await expect(page.getByRole('link',{name:'晚高峰结算等待数据库连接'})).toBeVisible();
  await expect(page.getByRole('link',{name:'小额对账单排队八分钟'})).toBeVisible();
  await expect(alerts.locator('.ops-nav-alert-dot')).toBeVisible();
  await alerts.click();
  await expect(history).toBeHidden();
  await expect(alerts.locator('.ops-nav-alert-dot')).toBeVisible();
  await page.screenshot({path:info.outputPath('alert-navigation.png'),animations:'disabled'});
  await page.setViewportSize({width:900,height:900});
  await expect(sidebar.locator('.ops-nav-alert-icon .ops-nav-alert-dot')).toBeVisible();
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/managed?incident=visitor-demo-ridge-checkout-incident');
  await expect(history).toBeVisible();
  await expect(page.getByText('5 条探针样本',{exact:true})).toBeVisible();
  await expect(page.getByText(/application · 2 行 · 模拟业务日志/)).toBeVisible();
  await page.goto('/nodes?site=visitor-example-site');
  await expect(page.getByText('主机监控样本',{exact:true})).toBeVisible();
  await page.goto('/managed?view=operations&site=visitor-example-site');
  await page.getByRole('combobox',{name:'站点任务类别'}).click();
  await page.locator('.ant-select-dropdown:visible').getByText('定时任务',{exact:true}).click();
  await expect(page.getByText('每日 00:00 生成最近一日的巡检报告',{exact:true})).toBeVisible();
  await page.goto('/aiops/audit');
  await expect(page.getByRole('row').filter({hasText:'演示'}).first()).toBeVisible();

  await page.setViewportSize({width:390,height:844});
  await page.goto('/alerts/rules?site=visitor-demo-site-billing');
  await expect(page.getByText('小报表排队时间（秒） ≥ 120',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'打开功能导航'}).click();
  const mobile=page.getByRole('dialog',{name:'功能导航'});
  await expect(mobile.getByRole('menuitem',{name:/告警规则/})).toBeVisible();
  await page.screenshot({path:info.outputPath('mobile-navigation.png'),animations:'disabled'});
  await mobile.getByText('系统',{exact:true}).click();
  await mobile.getByRole('menuitem',{name:/备份管理/}).click();
  await expect(page.getByText('站点备份记录',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'立即备份',exact:true})).toHaveCount(0);
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBe(390);

  await page.route('**/api/managed/control',async route=>{
    const response=await route.fetch();
    await route.fulfill({json:{...await response.json(),active_alerts:0,pending_approvals:0}});
  });
  await page.evaluate(()=>window.dispatchEvent(new Event('opspilot:workspace-changed')));
  await page.getByRole('button',{name:'打开功能导航'}).click();
  await expect(mobile.locator('.ops-nav-alert-dot')).toHaveCount(0);
});

for(const width of [1440,1024,390]){
  test(`${width}px 访客直接登录、查看示例和只读操作`,async({page,request},info)=>{
    await page.setViewportSize({width,height:900});await page.goto('/home');
    const panel=page.getByLabel('访客体验账号');await expect(panel.getByRole('button',{name:'访客直接进入',exact:true})).toBeVisible();
    await page.getByRole('button',{name:'访客直接进入',exact:true}).click();
    await expect(page.getByLabel('站点 SLA 脉冲条')).toContainText('山岚户外商城');
    await expect(page.getByText('访客只读体验 · 当前是独立教学示例，不是你的真实网站数据',{exact:true})).toHaveCount(0);
    await expect(page.getByRole('button',{name:'接入新服务器',exact:true})).toHaveCount(0);
    await page.screenshot({path:info.outputPath('visitor-home.png'),fullPage:true});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
    await page.goto('/issues');
    await expect(page.getByRole('row').filter({hasText:'小额对账单排队八分钟'})).toBeVisible();
    await expect(page.getByRole('row').filter({hasText:'晚高峰结算等待数据库连接'})).toContainText('服务已恢复');
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await page.goto('/websites/visitor-example-site');
    await expect(page.getByText('山岚户外商城',{exact:true}).first()).toBeVisible();
    await page.goto('/knowledge?tab=private');
    await expect(page.getByRole('button',{name:'上传文档',exact:true})).toBeEnabled();
    await page.goto('/knowledge?tab=retrieval');
    await page.getByLabel('检索测试问题').fill('QueuePool 超时');
    await expect(page.getByRole('button',{name:'测试检索',exact:true})).toBeEnabled();
    await page.goto('/investigation');
    await expect(page).toHaveURL(/\/demo\/replay$/);
    await expect(page.getByText('订单接口 503 · 受控修复闭环回放')).toBeVisible();
    await expect(page.getByRole('tab',{name:'测试沙箱'})).toHaveCount(0);
    if(width===1440){
      await page.goto('/operations');
      const pending=page.getByRole('row').filter({hasText:'小额对账单排队八分钟跟进'}).filter({hasText:'待审批'});
      await expect(pending).toContainText('待审批');
      await pending.getByRole('button',{name:'查看',exact:true}).click();
      await expect(page.getByRole('link',{name:'查看关联问题'})).toBeVisible();
      await expect(page.getByLabel('本次审批意见')).toHaveCount(0);
      await page.goto('/evaluation?run=visitor-eval-2026-12');
      await expect(page.getByText('三站业务案例复核（模拟）',{exact:true})).toBeVisible();
      await expect(page.getByRole('table')).toContainText('门店导出 218 行账单');
    }
    if(width===390){
      await page.goto('/operations');
      await expect(page.getByText('示例审批记录 · 3',{exact:true})).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
      await page.goto('/evaluation');
      await expect(page.getByText('3 条逐题记录',{exact:true})).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
    }
    await expect(page.getByRole('button',{name:/^账号：/})).toBeVisible();
    await page.getByRole('button',{name:/^账号：/}).click();
    await page.getByRole('menuitem',{name:/退出访客$/}).click();
    await expect(page.getByRole('button',{name:'访客直接进入',exact:true})).toBeVisible();
  });
}

test('访客从产品演示播放视频和回放案例，兼容旧链接',async({page,request})=>{
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/demo');
  await page.getByRole('button',{name:'访客直接进入',exact:true}).click();
  const video=page.locator('video.drill-video');
  await expect(video).toHaveAttribute('src','/media/drill-demo.mp4');
  await expect.poll(()=>video.evaluate((element:HTMLVideoElement)=>element.duration>0)).toBe(true);
  await page.getByRole('tab',{name:'案例回放'}).click();
  const item=page.getByRole('navigation',{name:'案例列表'}).getByRole('link',{name:/晚高峰结算等待数据库连接/});
  const href=await item.getAttribute('href');
  await item.click();
  const record=page.locator('.product-demo-transcript');
  await expect(record).toContainText('取连接 P95 达到 1860ms');
  await expect(record.locator('time')).toHaveCount(6);
  await expect(record).toContainText('未出现重复订单');
  await expect(page.getByLabel('给维护助手发消息')).toHaveCount(0);
  await page.goto('/aiops/chat');
  await expect(page.getByLabel('给维护助手发消息')).toBeEnabled();
  await expect(page.getByText(/演练回放|回放最新演练/)).toHaveCount(0);
  await page.setViewportSize({width:390,height:844});
  await page.goto('/aiops/chat/'+href!.split('/').at(-1));
  await expect(page).toHaveURL(href!);
  await expect(record).toContainText('取连接 P95 达到 1860ms');
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBe(390);
  await page.goto('/investigation');
  await expect(page).toHaveURL(/\/demo\/replay$/);
  await expect(page.getByText('订单接口 503 · 受控修复闭环回放')).toBeVisible();
  await expect(page.locator('.ops-replay-case-card')).toHaveCount(0);
});
