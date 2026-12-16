import { test, expect } from '@playwright/test';
import { signInWorkspace } from './workspace-account';

test.beforeAll(()=>{
  expect(process.env.OPSPILOT_E2E_ISOLATED,'浏览器流程只允许在明确标记的隔离测试环境运行').toBe('1');
});

test('预开通账号登录、问题深链接和日志预览',async({page,request})=>{
  const password='browser-pass-123';
  const {username}=await signInWorkspace(request,'browser',password);
  await page.addInitScript(()=>{
    Object.defineProperty(crypto,'randomUUID',{value:undefined,configurable:true});
    Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true});
  });
  await page.goto('/home');
  await expect(page.getByRole('tab',{name:'注册',exact:true})).toHaveCount(0);
  await page.getByLabel('用户名',{exact:true}).fill(username);
  await page.getByLabel('密码',{exact:true}).fill(password);
  await page.getByRole('button',{name:/^登\s*录$/}).click();
  await page.getByRole('button',{name:'账号：'+username,exact:true}).click();
  await expect(page.locator('.account-identity')).toContainText('普通用户');
  await page.keyboard.press('Escape');
  const sidebar=page.locator('.main-sidebar');
  await sidebar.getByText('站点',{exact:true}).click();
  await sidebar.getByText('问题中心',{exact:true}).click();
  await page.getByRole('button',{name:'新建问题'}).click();
  await page.getByLabel('问题标题').fill('浏览器验收样例');
  await page.getByRole('dialog',{name:'新建问题记录'}).getByRole('button',{name:'新建问题',exact:true}).click();
  await page.getByRole('button',{name:'继续处理'}).first().click();
  await expect(page).toHaveURL(/\/issues\/[a-f0-9]+/);
  await page.reload();
  await page.getByRole('button',{name:'证据收集向导'}).click();
  await page.getByRole('combobox',{name:'实际部署方式'}).click();
  await page.getByText('Docker',{exact:true}).click();
  await page.getByRole('textbox',{name:'实际容器或服务名'}).fill('nginx');
  await page.getByRole('button',{name:'生成采集步骤'}).click();
  await page.getByRole('button',{name:'复制命令',exact:true}).first().click();
  await expect(page.getByText('已复制只读命令',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'去提交证据'}).click();
  await page.getByLabel('上传日志片段',{exact:true}).setInputFiles({name:'sample.log',mimeType:'text/plain',buffer:Buffer.from('GET /orders HTTP 500\npassword=browser-private')});
  await expect(page.getByRole('button',{name:'提交并分析'})).toBeEnabled();
  const streamed=page.waitForRequest(request=>request.url().endsWith('/api/agent/chat/stream')&&request.method()==='POST');
  await page.getByRole('button',{name:'提交并分析'}).click();
  expect((await streamed).postDataJSON().request_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  if(process.env.OPSPILOT_TEST_OFFLINE==='1') {
    // 隔离离线环境会明确拒绝真实诊断；验证错误状态，不能把它当成成功。
    await expect(page.locator('.support-phase.failed')).toHaveText('本次分析未完成，已有证据保留',{timeout:30000});
    await expect(page.getByText('本次分析已完成',{exact:true})).toHaveCount(0);
    await page.getByRole('button',{name:'查看排障对话'}).click();
    await expect(page.getByText('当前为离线模型模式。请配置真实聊天模型后开始排障；文档和背景仍可准备。',{exact:true})).toBeVisible();
  } else {
    await expect(page.getByText('本次分析已完成',{exact:true})).toBeVisible({timeout:30000});
  }
});

test('390px导航和提问区可见',async({page,request},testInfo)=>{
  const auth=await signInWorkspace(request,'mobile','mobile-pass-123');
  await page.addInitScript(value=>sessionStorage.setItem('opspilot.auth',JSON.stringify(value)),auth);
  await page.setViewportSize({width:390,height:844});
  await page.goto('/support?mode=diagnose');
  const box=await page.getByLabel('网站排障问题').boundingBox();
  expect(box?.y).toBeLessThan(844);
  await expect(page.locator('.support-suggestions button')).toHaveCount(4);
  for(const button of await page.locator('.support-suggestions button').all()){if(await button.isVisible()){const bounds=await button.boundingBox();expect((bounds?.x||0)+(bounds?.width||0)).toBeLessThanOrEqual(390);}}
  await page.screenshot({path:testInfo.outputPath('mobile-assistant.png'),animations:'disabled'});
  await page.getByRole('button',{name:'打开功能导航'}).click();
  const navigation=page.getByRole('dialog',{name:'功能导航'});
  await navigation.getByText('站点',{exact:true}).click();
  await expect(navigation.getByText('纳管站点',{exact:true})).toBeInViewport({ratio:0.9});
  await page.screenshot({path:testInfo.outputPath('mobile-navigation.png'),animations:'disabled'});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
});

test('普通用户在自己的租户核对审批并创建工单',async({page,request})=>{
  const auth=await signInWorkspace(request,'approval_browser','approval-browser-123');
  const headers={Authorization:'Bearer '+auth.access_token};
  const session=await (await request.post('/api/sessions',{headers,data:{title:'审批浏览器验收（非生产）'}})).json();
  const result=await request.post('/api/agent/chat',{headers,data:{session_id:session.id,message:'订单服务ERR_5003连接池耗尽，请创建工单'}});
  expect(result.ok()).toBeTruthy();const answer=await result.json();expect(answer.approval?.approval_id).toBeTruthy();
  await page.addInitScript(value=>sessionStorage.setItem('opspilot.auth',JSON.stringify(value)),auth);
  await page.goto('/operations/'+answer.approval.approval_id);
  await expect(page.getByText('影响范围',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'批准创建工单',exact:true}).click();
  await page.getByRole('button',{name:'确认批准',exact:true}).click();
  await expect(page.getByText('已批准',{exact:true}).first()).toBeVisible();
  const tickets=await (await request.get('/api/tickets',{headers})).json();
  expect(tickets.filter((t:{session_id:string})=>t.session_id===session.id)).toHaveLength(1);
});
