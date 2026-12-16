import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Col, Descriptions, Form, Input, InputNumber, Modal, Row, Select, Space, Switch, Table } from 'antd';
import { Link } from 'react-router-dom';
import { api, downloadFile, formatTime, post } from './api';
import SiteHistoryPanel from './SiteHistoryPanel';
import VisitorSiteOperations from './VisitorSiteOperations';
import StatusTag from './StatusTag';
import { useControl } from './controlState';
import type { ManagedIncident } from './managedTypes';

type Skill = {id: string; title: string; approval: boolean; needs_target: boolean; scheduled: boolean; rule: boolean};
type Rule = {
  id?: string; name: string; metric: string; path: string; threshold: number; recover_below: number;
  window_minutes: number; min_samples: number; enabled: boolean; muted_until?: string | null;
  skill?: string | null; target?: string | null; last_evaluated_at?: string | null;
};
type Schedule = {id?: string; name: string; expression: string; timezone: string; skill: string; enabled: boolean; next_at?: string | null};
type Run = {id: string; status: string; skill: string; scheduled_at: string; finished_at?: string; result: Record<string, unknown>};
type Preview = {status: string; value: number | null; samples: number; from: string; until: string};
const metricLabels = {
  http_5xx: 'HTTP 5xx 比例 (%)', latency_p95: '路由 P95 (ms)', cpu_pct: 'CPU (%)', mem_pct: '内存 (%)', disk_pct: '磁盘 (%)',
};
const ruleStatuses: Record<string, string> = {firing: '将触发', recovered: '达到恢复条件', between: '位于两个阈值之间', insufficient: '样本不足'};
const runStatuses: Record<string, string> = {queued: '待执行', running: '执行中', succeeded: '成功', failed: '失败', interrupted: '已中断', expired: '已过期'};
const defaultRule: Rule = {name: '', metric: 'http_5xx', path: '/orders', threshold: 50, recover_below: 10, window_minutes: 5, min_samples: 3, enabled: true};
const defaultSchedule: Schedule = {name: '', expression: '0 2 * * *', timezone: 'Asia/Shanghai', skill: 'backup', enabled: true};
const put = <T,>(url: string, body: unknown) => api<T>(url, {method: 'PUT', body: JSON.stringify(body)});

function WebhookSettings({root}: {root: string}) {
  const {message} = App.useApp();
  const [enabled, setEnabled] = useState(false), [url, setUrl] = useState(''), [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void api<{enabled: boolean}>(root + '/notification-webhook', {signal: request.signal})
      .then(value => setEnabled(value.enabled)).catch(err => {if (!request.signal.aborted) message.error(err.message);});
    return () => request.abort();
  }, [root, message]);
  async function save() {
    setBusy(true);
    try {
      await put(root + '/notification-webhook', {enabled, url: url.trim() || undefined, token: token || undefined});
      setUrl(''); setToken(''); message.success('出站通知设置已保存');
    } catch (err) { message.error((err as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="site-ops-section" aria-label="出站 Webhook">
    <div className="site-ops-sec-head"><h3>出站 Webhook</h3></div>
    <Space wrap>
      <Switch checked={enabled} aria-label="启用出站 Webhook" onChange={setEnabled}/>
      <Input.Password aria-label="通知 HTTPS 地址" placeholder="HTTPS 地址，留空沿用" value={url} onChange={e => setUrl(e.target.value)}/>
      <Input.Password aria-label="通知令牌" placeholder="可选 Bearer 令牌" value={token} onChange={e => setToken(e.target.value)}/>
      <Button loading={busy} onClick={() => void save()}>保存通知设置</Button>
    </Space>
  </section>;
}

function RuleEditor({root, skills, saved}: {root: string; skills: Skill[]; saved: () => void}) {
  const {message} = App.useApp(), [form] = Form.useForm<Rule>();
  const metric = Form.useWatch('metric', form), skill = Form.useWatch('skill', form);
  const [rows, setRows] = useState<Rule[]>([]), [editing, setEditing] = useState<Rule>(), [editMode, setEditMode] = useState(false);
  const [preview, setPreview] = useState<Preview>(), [end, setEnd] = useState(''), [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<Rule[]>(root + '/rules').then(setRows).catch(err => setError(err.message)), [root]);
  useEffect(() => { void load(); }, [load]);
  const isRoute = metric === 'http_5xx' || metric === 'latency_p95';
  function edit(row: Rule) {
    setEditMode(Boolean(row.id));
    setEditing(row); setPreview(undefined); setEnd('');
    form.resetFields();
    form.setFieldsValue({...row, muted_until: row.muted_until ? toLocalInput(row.muted_until) : undefined});
  }
  async function apply(previewOnly: boolean) {
    let values: Rule;
    try { values = await form.validateFields(); } catch { return; }
    const body = {...values, path: isRoute ? values.path ?? '' : '', skill: values.skill || null,
      target: skills.find(item => item.id === skill)?.needs_target ? values.target : null,
      muted_until: values.muted_until ? new Date(values.muted_until).toISOString() : null};
    setBusy(true);
    try {
      if (previewOnly) {
        const query = end ? '?end=' + encodeURIComponent(new Date(end).toISOString()) : '';
        setPreview(await post<Preview>(root + '/rules/preview' + query, body));
      } else {
        await (editing?.id ? put(root + '/rules/' + editing.id, body) : post(root + '/rules', body));
        setEditing(undefined); await load(); saved(); message.success('告警规则已保存');
      }
    } catch (err) { message.error((err as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="site-ops-section" aria-label="告警规则">
    <div className="site-ops-sec-head">
      <h3>告警规则</h3>
      <Button type="primary" onClick={() => edit(defaultRule)}>新增规则</Button>
    </div>
    {error && <Alert type="error" title={error}/>}
    <Table className="case-table" size="small" scroll={{x: 590}} rowKey={row => row.id!} dataSource={rows} pagination={{pageSize: 8}}
      columns={[
        {title: '规则', dataIndex: 'name'},
        {title: '触发条件', render: (_, row) => (row.path ? row.path + ' · ' : '') + metricLabels[row.metric as keyof typeof metricLabels] + ' ≥ ' + row.threshold},
        {title: '状态', render: (_, row) => <StatusTag status={row.enabled ? 'ok' : 'closed'} label={row.enabled ? '启用' : '停用'}/>},
        {title: '操作', render: (_, row) => <Button type="link" onClick={() => edit(row)}>编辑规则</Button>},
      ]}/>
    <Modal title={editMode ? '编辑告警规则' : '新增告警规则'} open={!!editing} onCancel={() => setEditing(undefined)}
      onOk={() => void apply(false)} confirmLoading={busy} okText="保存规则" forceRender>
      <Form form={form} layout="vertical" initialValues={defaultRule} onValuesChange={() => setPreview(undefined)}>
        <Form.Item name="name" label="规则名称" rules={[{required: true}]}><Input maxLength={100}/></Form.Item>
        <Form.Item name="metric" label="观测指标" rules={[{required: true}]}>
          <Select options={Object.entries(metricLabels).map(([value, label]) => ({value, label}))}/>
        </Form.Item>
        {isRoute && <Form.Item name="path" label="业务路径"><Input placeholder="/orders，留空匹配所有路径"/></Form.Item>}
        <Row gutter={12}>
          <Col span={12}><Form.Item name="threshold" label="触发阈值" rules={[{required: true}]}><InputNumber min={0.01} className="full-width"/></Form.Item></Col>
          <Col span={12}><Form.Item name="recover_below" label="恢复阈值" rules={[{required: true}]}><InputNumber min={0} className="full-width"/></Form.Item></Col>
          <Col span={12}><Form.Item name="window_minutes" label="窗口（分钟）" rules={[{required: true}]}><InputNumber min={1} max={60} className="full-width"/></Form.Item></Col>
          <Col span={12}><Form.Item name="min_samples" label="最少样本" rules={[{required: true}]}><InputNumber min={1} max={10000} className="full-width"/></Form.Item></Col>
        </Row>
        <Form.Item name="skill" label="关联技能">
          <Select allowClear placeholder="不预设动作，由助手调查" options={skills.filter(row => row.rule && (isRoute || !row.approval))
            .map(row => ({value: row.id, label: row.title + (row.approval ? '（需审批）' : '')}))}/>
        </Form.Item>
        {skills.find(row => row.id === skill)?.needs_target && <Form.Item name="target" label="白名单容器名" rules={[{required: true}]}><Input/></Form.Item>}
        <Form.Item name="muted_until" label="静默截止（本地时间）"><Input type="datetime-local"/></Form.Item>
        <Form.Item name="enabled" label="启用规则" valuePropName="checked"><Switch/></Form.Item>
      </Form>
      <Space wrap><label>试算截止 <Input type="datetime-local" aria-label="试算截止" value={end} onChange={e => {setEnd(e.target.value);setPreview(undefined);}}/></label>
        <Button loading={busy} onClick={() => void apply(true)}>历史试算</Button></Space>
      {preview && <Alert className="section-gap" type={preview.status === 'firing' ? 'warning' : 'info'}
        title={ruleStatuses[preview.status]} description={formatTime(preview.from) + ' 至 ' + formatTime(preview.until)
          + ' · ' + preview.samples + ' 条样本 · 实测 ' + (preview.value ?? '—')}/>}
    </Modal>
  </section>;
}

function toLocalInput(value: string) {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function ScheduleEditor({root, skills, refresh}: {root: string; skills: Skill[]; refresh: () => void}) {
  const {message} = App.useApp(), [form] = Form.useForm<Schedule>();
  const [rows, setRows] = useState<Schedule[]>([]), [editing, setEditing] = useState<Schedule>(), [editMode, setEditMode] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const load = useCallback(() => api<Schedule[]>(root + '/schedules').then(setRows).catch(err => setError(err.message)), [root]);
  useEffect(() => { void load(); }, [load]);
  function edit(row: Schedule) { setEditMode(Boolean(row.id)); setEditing(row); form.setFieldsValue(row); }
  async function save() {
    let values: Schedule;
    try { values = await form.validateFields(); } catch { return; }
    setBusy(true);
    try {
      await (editing?.id ? put(root + '/schedules/' + editing.id, values) : post(root + '/schedules', values));
      setEditing(undefined); await load(); message.success('定时任务已保存');
    } catch (err) { message.error((err as Error).message); }
    finally { setBusy(false); }
  }
  async function now(row: Schedule) {
    try { await post(root + '/schedules/' + row.id + '/run'); refresh(); message.success('已加入执行队列'); }
    catch (err) { message.error((err as Error).message); }
  }
  return <section className="site-ops-section" aria-label="定时任务">
    <div className="site-ops-sec-head">
      <h3>定时任务</h3>
      <Button type="primary" onClick={() => edit(defaultSchedule)}>新增定时任务</Button>
    </div>
    {error && <Alert type="error" title={error}/>}
    <Table className="case-table" rowKey={row => row.id!} size="small" scroll={{x: 660}} dataSource={rows} pagination={{pageSize: 8}}
      columns={[
        {title: '计划', render: (_, row) => <>{row.name}<br/><span className="muted mono">{row.expression} · {row.timezone}</span></>},
        {title: '技能', render: (_, row) => skills.find(skill => skill.id === row.skill)?.title ?? row.skill},
        {title: '下次运行', render: (_, row) => row.next_at ? formatTime(row.next_at) : '停用'},
        {title: '操作', render: (_, row) => <Space wrap><Button type="link" onClick={() => edit(row)}>编辑</Button>
          <Button type="link" onClick={() => void now(row)}>立即运行</Button></Space>},
      ]}/>
    <Modal title={editMode ? '编辑定时任务' : '新增定时任务'} open={!!editing} onCancel={() => setEditing(undefined)}
      confirmLoading={busy} okText="保存计划" onOk={() => void save()} forceRender>
      <Form form={form} layout="vertical" initialValues={defaultSchedule}>
        <Form.Item name="name" label="任务名称" rules={[{required: true}]}><Input maxLength={100}/></Form.Item>
        <Form.Item name="skill" label="执行技能" rules={[{required: true}]}>
          <Select options={skills.filter(row => row.scheduled).map(row => ({value: row.id, label: row.title}))}/>
        </Form.Item>
        <Form.Item name="expression" label="Cron 表达式" extra="分钟 小时 日 月 周" rules={[{required: true}]}><Input/></Form.Item>
        <Form.Item name="timezone" label="时区" rules={[{required: true}]}><Input placeholder="Asia/Shanghai"/></Form.Item>
        <Form.Item name="enabled" label="启用计划" valuePropName="checked"><Switch/></Form.Item>
      </Form>
    </Modal>
  </section>;
}

export default function SiteOperationsCenter({siteId, readOnly, incidents, section}: {
  siteId: string; readOnly: boolean; incidents: ManagedIncident[];
  section?: 'history'|'rules'|'skills'|'runs'|'schedules'|'backups';
}) {
  const {global_readonly:locked}=useControl();
  const {message, modal} = App.useApp();
  const root = '/api/managed/sites/' + siteId + '/operations';
  const [tab, setTab] = useState('history');
  const [skills, setSkills] = useState<Skill[]>([]), [runs, setRuns] = useState<Run[]>([]);
  const [days, setDays] = useState(14), [selectedRun, setSelectedRun] = useState<Run>();
  const [mcpToken, setMcpToken] = useState('');
  const [skill, setSkill] = useState<Skill>(), [incidentId, setIncidentId] = useState(''), [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const refresh = useCallback(() => {
    void api<Run[]>(root + '/runs').then(setRuns).catch(err => setError(err.message));
  }, [root]);
  useEffect(() => {
    if (readOnly) return;
    void Promise.all([api<Skill[]>(root + '/skills'), api<{days: number}>(root + '/backups/retention')])
      .then(([list, retention]) => {setSkills(list);setDays(retention.days);}).catch(err => setError(err.message));
    refresh();
    const timer = window.setInterval(refresh, 4000);
    return () => window.clearInterval(timer);
  }, [root, readOnly, refresh]);
  const names = Object.fromEntries(skills.map(row => [row.id, row.title]));
  async function invoke(path: string, body?: unknown) {
    setBusy(true);
    try {
      const result = await post<{incident_id?: string}>(root + path, body);
      setSkill(undefined); refresh();
      if (result.incident_id) {
        const href = '/managed?incident=' + encodeURIComponent(result.incident_id);
        const dialog = modal.info({title: '审批单已生成', content: <Link to={href} onClick={() => dialog.destroy()}>查看告警与审批</Link>});
      } else message.success('已加入执行队列');
    } catch (err) { message.error((err as Error).message); }
    finally { setBusy(false); }
  }
  async function saveRetention() {
    setBusy(true);
    try { await put(root + '/backups/retention', {days}); message.success('备份保留期已保存'); }
    catch (err) { message.error((err as Error).message); }
    finally { setBusy(false); }
  }
  async function saveMcpToken() {
    setBusy(true);
    try {
      await put(root + '/skills/mcp-token', {token: mcpToken});
      setMcpToken(''); message.success('MCP 令牌已保存');
    } catch (err) { message.error((err as Error).message); }
    finally { setBusy(false); }
  }
  function taskSelector(options: {key: string; label: string}[]) {
    return <Select aria-label="站点任务类别" value={tab} onChange={setTab} className="site-ops-task-select"
      options={options.map(({key,label}) => ({value:key,label}))}/>;
  }
  if (readOnly) {
    if (section) return <VisitorSiteOperations siteId={siteId} section={section}/>;
    const choices = [['history','历史与采集'],['rules','告警规则'],['skills','技能'],['runs','操作记录'],
                     ['schedules','定时任务'],['backups','备份与恢复']] as const;
    const selected = choices.find(([key]) => key === tab) || choices[0];
    return <div className="page-stack">{taskSelector(choices.map(([key,label])=>({key,label})))}
      <VisitorSiteOperations siteId={siteId} section={selected[0]}/></div>;
  }
  const backlog = <Table className="case-table" rowKey="id" size="small" scroll={{x: 650}} dataSource={runs} pagination={{pageSize: 8}}
    columns={[
      {title: '运行时间', render: (_, row) => <span className="mono">{formatTime(row.scheduled_at)}</span>},
      {title: '技能', render: (_, row) => names[row.skill] ?? (row.skill === 'restore_check' ? '隔离恢复校验' : row.skill)},
      {title: '状态', render: (_, row) => <StatusTag status={row.status === 'succeeded' ? 'ok' : row.status === 'failed' || row.status === 'interrupted' ? 'err' : 'closed'} label={runStatuses[row.status] || row.status}/>},
      {title: '操作', render: (_, row) => <Space wrap><Button type="link" onClick={() => setSelectedRun(row)}>运行详情</Button>
        {['failed', 'interrupted'].includes(row.status) && <Button type="link" onClick={() => void invoke('/runs/' + row.id + '/retry')}>重试</Button>}
      </Space>},
    ]}/>;
  const sections = [
      {key: 'history', label: '历史与采集', children: <SiteHistoryPanel root={root}/>},
      {key: 'rules', label: '告警规则', children: <div className="page-stack">
        <RuleEditor root={root} skills={skills} saved={refresh}/><WebhookSettings root={root}/>
      </div>},
      {key: 'skills', label: '技能', children: <section className="site-ops-section" aria-label="技能目录">
        <div className="site-ops-sec-head"><h3>技能目录</h3></div>
        {skills.some(row => row.id === 'mcp_read') && <Space wrap className="site-ops-toolbar">
          <Input.Password aria-label="MCP 令牌" placeholder="已登记服务的令牌" value={mcpToken} onChange={e => setMcpToken(e.target.value)}/>
          <Button loading={busy} onClick={() => void saveMcpToken()}>保存 MCP 令牌</Button>
        </Space>}
        <Table className="case-table" rowKey="id" size="small" scroll={{x: 540}} dataSource={skills} pagination={false} columns={[
          {title: '名称', dataIndex: 'title'},
          {title: '执行方式', render: (_, row) => row.approval ? <StatusTag status="warn" label="需故障审批"/> : <StatusTag status="closed" label="独立任务"/>},
          {title: '操作', render: (_, row) => <Button type="link" loading={busy} disabled={row.approval&&locked} onClick={() => {
            if (row.approval) {setIncidentId('');setTarget('');setSkill(row);}
            else void invoke('/runs', {skill: row.id});
          }}>{row.approval ? '发起审批' : '运行技能'}</Button>},
        ]}/>
      </section>},
      {key: 'runs', label: '操作记录', children: <section className="site-ops-section" aria-label="运行历史"><div className="site-ops-sec-head"><h3>运行历史</h3></div>{backlog}</section>},
      {key: 'schedules', label: '定时任务', children: <div className="page-stack">
        <ScheduleEditor root={root} skills={skills} refresh={refresh}/>
        <section className="site-ops-section" aria-label="运行历史"><div className="site-ops-sec-head"><h3>运行历史</h3></div>{backlog}</section>
      </div>},
      {key: 'backups', label: '备份与恢复', children: <section className="site-ops-section" aria-label="站点备份">
        <div className="site-ops-sec-head">
          <h3>站点备份</h3>
          <Button type="primary" loading={busy} onClick={() => void invoke('/runs', {skill: 'backup'})}>立即备份</Button>
        </div>
        <Space wrap className="site-ops-toolbar"><label>保留（天） <InputNumber aria-label="备份保留天数" min={1} max={30} value={days} onChange={value => value && setDays(value)}/></label>
          <Button loading={busy} onClick={() => void saveRetention()}>保存保留期</Button></Space>
        <p className="muted">备份包含站点日志、指标、故障证据及已绑定手册。恢复校验会写入隔离数据库。</p>
        <Table className="case-table" rowKey="id" size="small" scroll={{x: 640}} dataSource={runs.filter(row => ['backup', 'restore_check'].includes(row.skill))}
          pagination={{pageSize: 8}} columns={[
            {title: '时间', render: (_, row) => <span className="mono">{formatTime(row.scheduled_at)}</span>},
            {title: '类型', render: (_, row) => row.skill === 'backup' ? '备份' : '隔离恢复'},
            {title: '状态', render: (_, row) => <StatusTag status={row.status === 'succeeded' ? 'ok' : 'closed'} label={runStatuses[row.status] || row.status}/>},
            {title: '操作', render: (_, row) => <Space wrap>
              <Button type="link" onClick={() => setSelectedRun(row)}>详情</Button>
              {row.skill === 'backup' && row.status === 'succeeded' && <>
                <Button type="link" onClick={() => void downloadFile(root + '/backups/' + row.id + '/download', 'opspilot-' + row.id + '.zip')
                  .catch(err => message.error(err.message))}>下载</Button>
                <Button type="link" onClick={() => void invoke('/backups/' + row.id + '/restore-check')}>恢复校验</Button>
              </>}
            </Space>},
          ]}/>
      </section>},
  ];
  return <div className="page-stack">
    {error && <Alert type="error" title={error} closable onClose={() => setError('')}/>}
    {!section && taskSelector(sections)}
    {sections.find(item=>item.key===(section || tab))?.children}
    <Modal title={skill?.title} open={!!skill} onCancel={() => setSkill(undefined)} okText="提交审批"
      confirmLoading={busy} okButtonProps={{disabled: !incidentId || (skill?.needs_target && !target.trim())}}
      onOk={() => void invoke('/runs', {skill: skill?.id, incident_id: incidentId, target: target.trim() || null})}>
      <Space orientation="vertical" className="full-width">
        <Select aria-label="关联故障" placeholder="选择本站点待处置告警" value={incidentId || undefined} onChange={setIncidentId}
          className="full-width" options={incidents.filter(row => row.site_id === siteId && row.status === 'open')
            .map(row => ({value: row.id, label: row.classification}))}/>
        {skill?.needs_target && <Input aria-label="目标容器" placeholder="白名单容器名" value={target} onChange={e => setTarget(e.target.value)}/>}
      </Space>
    </Modal>
    <Modal title="运维运行详情" open={!!selectedRun} onCancel={() => setSelectedRun(undefined)} footer={null} width={680}>
      {selectedRun && <><Descriptions size="small" items={[
        {key: 'status', label: '状态', children: runStatuses[selectedRun.status]},
        {key: 'start', label: '提交时间', children: formatTime(selectedRun.scheduled_at)},
      ]}/><pre className="mono-pre">{JSON.stringify(selectedRun.result, null, 2)}</pre></>}
    </Modal>
  </div>;
}
