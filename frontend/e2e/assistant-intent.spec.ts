import {expect,test} from '@playwright/test';

test.use({hasTouch:true});

test('访客流式 Markdown、刷新追问、无效站点链接与评测口径',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.addInitScript(()=>sessionStorage.setItem('opspilot.auth',JSON.stringify({
    access_token:'browser-fixture',username:'visitor',tenant_id:'demo',role:'guest',is_guest:true,
  })));
  const posts:{sitePath:string;question:string;history?:{role:string;content:string}[]}[]=[];
  const siteRequests:string[]=[];
  const reply='**结果** [1]\n\n- 首条结论\n\n| 项目 | 值 |\n| --- | --- |\n| HTTP | 200 |\n\n'
    +'<script>blocked</script> [危险链接](javascript:blocked)\n\n```text\n'+ 'long-code-'.repeat(100);
  await page.route('**/auth/**',route=>route.fulfill({json:{username:'visitor',role:'guest',is_guest:true}}));
  await page.route('**/api/**',route=>{
    const path=new URL(route.request().url()).pathname;
    if(['/api/support/sites','/api/managed/overview'].includes(path)) {
      return route.fulfill({json:[{id:'demo',name:'测试站点'},{id:'another',name:'第二站点'}]});
    }
    if(path==='/api/maintenance/todos') return route.fulfill({json:{items:[]}});
    if(['/api/assistant/conversations','/api/managed/incidents'].includes(path)) return route.fulfill({json:[]});
    if(path==='/api/eval/overview') return route.fulfill({json:{
      queries:64,recall_at_5:1,mrr_at_5:.976562,token_reduction:61.67,approvals:{succeeded:0},
    }});
    if(path==='/api/eval/runs') return route.fulfill({json:{runs:[],development_count:0}});
    if(path.startsWith('/api/managed/sites/')) siteRequests.push(path);
    if(path.endsWith('/assist')){
      posts.push({...route.request().postDataJSON(),sitePath:path});
      const events=[
        {type:'retrieval',hits:[{chunk_id:'c1',doc_id:'d1',doc_title:'测试来源',citation_id:1,text:'来源正文',source:''}]},
        {type:'token',text:reply.slice(0,60)},{type:'token',text:reply.slice(60)},{type:'done'},
      ];
      return route.fulfill({contentType:'text/event-stream',body:events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join('')});
    }
    return route.fulfill({json:{}});
  });
  await page.goto('/aiops/chat');
  await expect(page.getByText('测试站点',{exact:true})).toBeVisible();
  const composer=page.getByLabel('给维护助手发消息');
  const send=async(question:string)=>{
    await composer.fill(question);
    await page.getByRole('button',{name:'发送',exact:true}).click();
    await expect(composer).toBeEnabled();
  };
  await send('查询站点状态');
  const rendered=page.getByRole('article').locator('.assistant-markdown').last();
  await expect(rendered.locator('strong')).toHaveText('结果');
  await expect(rendered.locator('li')).toHaveText('首条结论');
  await expect(rendered.locator('table')).toContainText('200');
  await expect(rendered.locator('pre code')).toContainText('long-code-');
  await expect(rendered.locator('script,a')).toHaveCount(0);
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBe(390);
  await page.reload();
  const reference=rendered.getByRole('button',{name:'参考片段 1 测试来源'});
  await reference.click();
  const sourceDrawer=page.getByRole('dialog',{name:'引用来源'});
  await expect(sourceDrawer.getByText('来源正文',{exact:true}).last()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sourceDrawer).toBeHidden();
  await expect(reference).toBeFocused();
  await send('刚才为什么这么说');
  expect(posts[1].history?.[0]).toEqual({role:'user',content:'查询站点状态'});

  const siteTools=page.locator('.chat-site-select');
  await siteTools.getByText('测试站点',{exact:true}).tap();
  await expect(siteTools.getByRole('combobox',{name:'助手绑定站点'})).toHaveAttribute('aria-expanded','true');
  await page.locator('.ant-select-dropdown:visible').getByText('第二站点',{exact:true}).tap();
  await send('查询第二站状态');
  expect(posts[2]).toMatchObject({sitePath:'/api/managed/sites/another/assist',history:[]});
  await page.reload();
  await expect(siteTools.getByText('第二站点',{exact:true})).toBeVisible();
  await send('核对第二站');
  expect(posts[3].sitePath).toBe('/api/managed/sites/another/assist');
  expect(posts[3].history?.filter(message=>message.role==='user')).toEqual([{role:'user',content:'查询第二站状态'}]);

  const mobileWidth=await rendered.evaluate(el=>el.clientWidth);
  await page.setViewportSize({width:1440,height:900});
  // 桌面正文按可读行宽排版，长代码应在代码块内滚动。
  await expect.poll(()=>rendered.evaluate(el=>el.clientWidth)).toBeGreaterThan(mobileWidth);
  expect(await rendered.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy();
  expect((await page.locator('.chat-composer-box').boundingBox())?.height).toBeLessThan(112);
  await expect(page.locator('.chat-shell .chat-sidebar')).toHaveCount(0);
  await expect(page.getByText(/演练回放|回放最新演练/)).toHaveCount(0);
  await page.getByRole('button',{name:'新对话',exact:true}).click();
  await expect(rendered).toHaveCount(0);
  await send('重新提问');
  expect(posts[4].history).toEqual([]);

  const siteCount=siteRequests.length;
  for (const path of ['/observability/logs?site=missing','/nodes?site=missing']){
    await page.goto(path);
    await expect(page.getByText('该站点不可用，请重新选择站点')).toBeVisible();
  }
  expect(siteRequests).toHaveLength(siteCount);
  await page.goto('/evaluation');
  await expect(page.getByText('v1 · 64 道离线检索测试题')).toBeVisible();
  await expect(page.getByText('前 5 条内首个相关结果的倒数排名均值')).toBeVisible();
  await expect(page.getByText('上下文 Token 估算降幅')).toBeVisible();
});
