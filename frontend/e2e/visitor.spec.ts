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
  const history=sidebar.getByRole('menuitem',{name:/告警历史与审批/});
  await expect(alerts.locator('.ops-nav-alert-dot')).toBeVisible();
  await expect(history).toBeHidden();
  await alerts.click();
  await expect(history.locator('.ops-nav-alert-dot')).toBeVisible();
  await history.click();
  await expect(page.getByRole('link',{name:'结算接口连续返回 502'})).toBeVisible();
  await expect(page.getByRole('link',{name:'报表导出 P95 超过 800 ms'})).toBeVisible();
  await expect(alerts.locator('.ops-nav-alert-dot')).toBeVisible();
  await alerts.click();
  await expect(history).toBeHidden();
  await expect(alerts.locator('.ops-nav-alert-dot')).toBeVisible();
  await page.screenshot({path:info.outputPath('alert-navigation.png'),animations:'disabled'});
  await page.setViewportSize({width:900,height:900});
  await expect(sidebar.locator('.ops-nav-alert-icon .ops-nav-alert-dot')).toBeVisible();
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/managed?incident=visitor-demo-ops-staging');
  await expect(history).toBeVisible();
  await expect(page.locator('.ops-trace-summary').filter({hasText:/双次健康复测：HTTP 200 \/ HTTP 200/})).toBeVisible();
  await page.getByRole('link',{name:'Nginx 访问日志',exact:true}).click();
  await expect(page.getByText(/GET \/search\/health HTTP\/1\.1/).first()).toBeVisible();
  await page.goto('/observability/collect?site=visitor-example-site');
  await expect(page.getByRole('link',{name:'nginx_error'})).toBeVisible();
  await page.goto('/nodes?site=visitor-demo-site-staging');
  await page.getByRole('tab',{name:'定时巡检'}).click();
  await expect(page.getByText('期末未恢复 0',{exact:true})).toBeVisible();
  await page.goto('/aiops/audit');
  await expect(page.getByRole('row').filter({hasText:'演示'}).first()).toBeVisible();

  await page.setViewportSize({width:390,height:844});
  await page.goto('/alerts/rules?site=visitor-demo-site-billing');
  await expect(page.getByText('请求 P95 ≥ 800 ms',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'打开功能导航'}).click();
  const mobile=page.getByRole('dialog',{name:'功能导航'});
  await expect(mobile.getByRole('menuitem',{name:/告警规则/})).toBeVisible();
  await page.screenshot({path:info.outputPath('mobile-navigation.png'),animations:'disabled'});
  await mobile.getByRole('menuitem',{name:/备份管理/}).click();
  await expect(page.getByText('定时站点备份',{exact:true})).toBeVisible();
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
    await expect(page.getByLabel('站点 SLA 脉冲条')).toContainText('示例商城');
    await expect(page.getByText('访客只读体验 · 当前是独立教学示例，不是你的真实网站数据',{exact:true})).toHaveCount(0);
    await expect(page.getByRole('button',{name:'接入新服务器',exact:true})).toHaveCount(0);
    await page.screenshot({path:info.outputPath('visitor-home.png'),fullPage:true});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
    await page.goto('/issues');
    await expect(page.getByRole('button',{name:/新建问题/})).toBeDisabled();
    await expect(page.getByRole('row').filter({hasText:'大报表导出等待时间过长'})).toBeVisible();
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await page.getByRole('row').filter({hasText:'示例：结算接口返回 502'}).getByRole('button',{name:'查看记录',exact:true}).click();
    await expect(page.getByLabel('网站排障问题')).toBeDisabled();
    await page.getByRole('button',{name:'补充证据',exact:true}).click();
    await expect(page.getByText('登录个人账号后可上传日志并排查',{exact:true})).toBeVisible();
    await expect(page.locator('.support-conversations')).toBeHidden();
    await expect(page.getByRole('button',{name:'删除选中（0）',exact:true})).toHaveCount(0);
    await page.getByRole('button',{name:'证据与资料 · 1',exact:true}).click();
    await page.locator('.ant-drawer-open').getByRole('button',{name:/教学样例日志/}).click();
    await expect(page.getByLabel('日志关键信息')).toContainText('这份日志里有什么');
    await page.screenshot({path:info.outputPath('visitor-evidence.png'),fullPage:true});
    await page.goto('/websites/visitor-example-site');
    await expect(page.getByRole('heading',{name:'示例商城（教学数据）',exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'编辑网站',exact:true})).toBeDisabled();
    await expect(page.getByRole('button',{name:'主动检查HTTP响应',exact:true})).toBeDisabled();
    await page.goto('/knowledge?tab=private');
    await expect(page.getByRole('button',{name:'上传文档',exact:true})).toBeEnabled();
    await page.goto('/knowledge?tab=retrieval');
    await page.getByLabel('检索测试问题').fill('QueuePool 超时');
    await expect(page.getByRole('button',{name:'测试检索',exact:true})).toBeEnabled();
    const {drill_enabled}=await (await request.get('/auth/options')).json();
    await page.goto('/investigation');
    if(drill_enabled){
      await expect(page).toHaveURL(/\/demo\/sandbox\/visitor-demo-drill-pool-recovery$/);
      await expect(page.locator('.chat-history .chat-message')).toHaveCount(6);
      await expect(page.locator('.chat-history')).toContainText('三次同入口复测通过');
      if(width===1440){
        await expect(page.locator('.evidence-panel')).toContainText('知识引用 · 1');
        await page.getByText(/执行过程 · 6 条记录/).click();
        await expect(page.getByText('周宁批准关闭测试注入，范围为 order-service。')).toBeVisible();
        await page.getByRole('link',{name:'查看审批与三次复测'}).click();
        await expect(page.getByRole('link',{name:'返回沙箱回放'})).toBeVisible();
        await expect(page.getByText('样本验证通过',{exact:true}).last()).toBeVisible();
        await page.getByRole('link',{name:'返回沙箱回放'}).click();
        await expect(page).toHaveURL(/\/demo\/sandbox\/visitor-demo-drill-pool-recovery$/);
      }
    }else await expect(page.getByText('当前部署未启用测试沙箱')).toBeVisible();
    await expect(page.getByText('故障演练 · 独立测试环境，未接入你的网站',{exact:true})).toHaveCount(0);
    if(width===1440){
      await page.goto('/operations');
      const pending=page.getByRole('row').filter({hasText:'大报表导出等待时间过长跟进'});
      await expect(pending).toContainText('待审批');
      await pending.getByRole('button',{name:'查看',exact:true}).click();
      await expect(page.getByRole('link',{name:'查看关联问题'})).toBeVisible();
      await expect(page.getByLabel('本次审批意见')).toHaveCount(0);
      await page.goto('/evaluation?run=visitor-eval-2026-08');
      await expect(page.getByText('2026 年 8 月 · 诊断回归（演示）',{exact:true})).toBeVisible();
      await expect(page.getByRole('table')).toContainText('华东同事还看到旧主图');
    }
    if(width===390){
      await page.goto('/operations');
      await expect(page.getByText('示例审批记录 · 12',{exact:true})).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
      await page.goto('/evaluation');
      await expect(page.getByText('12 条逐题记录',{exact:true})).toBeVisible();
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
  const item=page.getByRole('navigation',{name:'案例列表'}).getByRole('link',{name:/商品图片发布后仍显示旧版本/});
  const href=await item.getAttribute('href');
  await item.click();
  const record=page.locator('.product-demo-transcript');
  await expect(record).toContainText('源站返回新 ETag');
  await expect(record.locator('time')).toHaveCount(6);
  await expect(record).toContainText('三个节点的同路径样本一致');
  await expect(page.getByLabel('给维护助手发消息')).toHaveCount(0);
  await page.goto('/aiops/chat');
  await expect(page.getByLabel('给维护助手发消息')).toBeEnabled();
  await expect(page.getByText(/演练回放|回放最新演练/)).toHaveCount(0);
  await page.setViewportSize({width:390,height:844});
  await page.goto('/aiops/chat/'+href!.split('/').at(-1));
  await expect(page).toHaveURL(href!);
  await expect(record).toContainText('源站返回新 ETag');
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBe(390);
  const {drill_enabled}=await (await request.get('/auth/options')).json();
  await page.goto('/investigation');
  if(drill_enabled){
    await expect(page).toHaveURL(/\/demo\/sandbox\/visitor-demo-drill-pool-recovery$/);
    await expect(page.locator('.chat-history')).toContainText('三次同入口复测通过');
    await page.getByRole('link',{name:'查看审批与三次复测'}).click();
    await expect(page).toHaveURL(/\/demo\/repairs\//);
    await expect(page.getByRole('link',{name:'返回沙箱回放'})).toBeVisible();
  }else await expect(page.getByText('当前部署未启用测试沙箱')).toBeVisible();
});
