import { useSearchParams } from 'react-router-dom';
import EvaluationCompare from './EvaluationCompare';
import { useEffect, useState } from 'react';
import { Alert, Card, Checkbox, Collapse, Empty, Input, Select, Space, Spin, Table, Tag } from 'antd';
import { api } from './api';
import PageHero from './PageHero';
import type { EvalQuestion, EvalReport } from './types';

type EvalRun = {id: string; label: string; category: string; question_count: number};
type EvalOverview={recall_at_5:number|null;mrr_at_5:number|null;queries:number|null;token_reduction:number|null;
  approvals:{succeeded:number;stale:number;rolled_back:number;count:number};raw_access:boolean};
const evalStatusText: Record<string, string> = {answered: '已回答', abstained: '已拒答', error: '执行异常', model_error: '模型错误', timeout: '超时', tool_timeout: '工具超时', budget_exhausted: '预算耗尽', ok: '通过', passed: '通过', failed: '未通过'};

export default function Evaluation({demo=false}:{demo?:boolean}) {
  const [params,setParams]=useSearchParams();
  const [overview,setOverview]=useState<EvalOverview>();
  const [overviewError,setOverviewError]=useState('');
  const [runs, setRuns] = useState<EvalRun[]>([]), [runId, setRunId] = useState(params.get('run')||''), [report, setReport] = useState<(EvalReport & {details?: unknown}) | null>(null), [query, setQuery] = useState('');
  const [development, setDevelopment] = useState(params.get('development')==='true'), [developmentCount, setDevelopmentCount] = useState(0), [loading, setLoading] = useState(false), [error, setError] = useState('');
  const showRuns=demo||overview?.raw_access===true;
  useEffect(()=>{
    const controller=new AbortController();
    void api<EvalOverview>('/api/eval/overview',{signal:controller.signal}).then(setOverview)
      .catch(e=>{if(!controller.signal.aborted)setOverviewError(e.message);});
    return()=>controller.abort();
  },[]);
  useEffect(() => {
    if(!showRuns)return;
    let active = true;
    setLoading(true); setError('');
    api<{runs: EvalRun[]; default_run: string; development_count: number}>(`/api/eval/runs?include_development=${development}`).then(result => {if (active) {
      setRuns(result.runs); setDevelopmentCount(result.development_count);
      setRunId(previous => result.runs.some(r => r.id === previous) ? previous : result.default_run);
    }}).catch(e => {if (active) setError(e.message);}).finally(() => {if (active) setLoading(false);});
    return () => {active = false;};
  }, [development,showRuns]);
  useEffect(() => {
    if (!runId||!showRuns) {setReport(null); return;} let active = true; setReport(null); setLoading(true); setError('');
    api<EvalReport & {details?: unknown}>(`/api/eval/results?run=${encodeURIComponent(runId)}`).then(value => {if (active) setReport(value);}).catch(e => {if (active) setError(e.message);}).finally(() => {if (active) setLoading(false);});
    return () => {active = false;};
  }, [runId,showRuns]);
  const questions = report?.questions.filter(item => `${item.id} ${item.question}`.toLowerCase().includes(query.toLowerCase())) || [];
  const recallPct = overview?.recall_at_5 != null ? `${(overview.recall_at_5 * 100).toFixed(1)}%` : '—';
  const mrrVal = overview?.mrr_at_5 != null ? overview.mrr_at_5.toFixed(3) : '—';
  const reductionText = overview?.token_reduction != null ? `-${overview.token_reduction}%` : '—';

  return <div className="page-stack v21-page">
    <PageHero title="效果评测中心" description="冻结离线检索基线、上下文 Token 估算与工作区自愈处置验证。" />
    {overviewError&&<Alert type="error" title={overviewError}/>}

    {/* 原型对齐：大号等宽彩色指标 KPI 卡 */}
    <section className="fleet-kpis ops-eval-kpis" aria-label="核心评测基线">
      <Card className="fleet-kpi is-ok" loading={!overview&&!overviewError}>
        <span className="fleet-kpi-label">检索 Recall@5</span>
        <strong className="mono">{recallPct}</strong>
        <span className="fleet-kpi-sub">v1 · {overview?.queries??'—'} 道冻结离线检索测试题</span>
      </Card>
      <Card className="fleet-kpi is-accent" loading={!overview&&!overviewError}>
        <span className="fleet-kpi-label">排序 MRR@5</span>
        <strong className="mono">{mrrVal}</strong>
        <span className="fleet-kpi-sub">前 5 条内首个相关结果的倒数排名均值</span>
      </Card>
      <Card className="fleet-kpi is-indigo" loading={!overview&&!overviewError}>
        <span className="fleet-kpi-label">上下文 Token 估算降幅</span>
        <strong className="mono">{reductionText}</strong>
        <span className="fleet-kpi-sub">
          {overview?.token_reduction==null?'暂无上下文 Token 基线':
            `Top 5 命中片段较全文预估节省 ${overview.token_reduction}%`}
        </span>
      </Card>
      <Card className="fleet-kpi is-accent" loading={!overview&&!overviewError}>
        <span className="fleet-kpi-label">近期受控自愈闭环</span>
        <strong className="mono">{overview?.approvals.succeeded ?? 0} <small>次复测通过</small></strong>
        <span className="fleet-kpi-sub">
          {overview?.approvals.count
            ? `防漂移拦截 ${overview.approvals.stale} · 自动回滚 ${overview.approvals.rolled_back}`
            : '暂无审批执行样本'}
        </span>
      </Card>
    </section>

    {showRuns&&<>
    {demo?<div className="ops-guest-inline"><i className="ops-guest-inline-dot" aria-hidden="true"/><span>当前展示 8–11 月离线诊断回归演示样本。</span></div>:<>
      <Alert type="warning" title="这些结果来自开发与修复案例，不代表独立根因准确率。缺少人工标注或裁判结论时，保留缺失状态。" />
      <Checkbox checked={development} onChange={e => setDevelopment(e.target.checked)}>显示开发 / 流程验收记录（{developmentCount}）</Checkbox>
    </>}
    <Card size="small">
      <Space wrap><Select aria-label="评测运行" placeholder="选择评测运行" style={{minWidth: 320}} value={runId || undefined} onChange={value=>{setRunId(value);setParams({run:value,development:String(development)});}} options={runs.map(item => ({value: item.id, title: item.id, label: `${item.label} · ${item.question_count}题`}))} />
        <Input aria-label="筛选评测问题" value={query} onChange={e => setQuery(e.target.value)} placeholder="筛选问题或编号" allowClear /></Space>
    </Card>
    {error && <Alert type="error" title="评测记录加载失败" description={error} />}
    {loading && <Spin tip="正在读取评测记录"><div style={{height:40}} /></Spin>}
    {!loading && !error && !runs.length && <Empty description="尚无可展示的逐题评测。可勾选上方选项查看已有开发 / 流程验收记录。" />}
    {!!runId&&<EvaluationCompare baseline={runId} runs={runs}/>}
    {report && <>
      <Card size="small"><Space wrap><Tag color="blue">{runs.find(r => r.id === runId)?.label}</Tag><strong>{report.questions.length} 条逐题记录</strong><span className="muted">展开问题可查看回答、依据和用量；这些历史样本不代表当前线上准确率。</span></Space></Card>
      {Object.keys(report.summary || {}).length > 0 && <Collapse items={[{key: 'summary', label: '运行汇总与统计口径', children: <pre>{JSON.stringify(report.summary, null, 2)}</pre>}]} />}
      {!report.questions.length ? <><Alert type="info" title="这是一份流程验收记录，没有逐题评测明细。" description="它用于检查功能流程，不参与逐题评测对比。可展开查看原始验收结果。" /><Collapse items={[{key:'details',label:'原始流程验收记录',children:<pre>{JSON.stringify(report.details, null, 2)}</pre>}]} /></> :
      <Card><Table<EvalQuestion> rowKey="id" dataSource={questions} pagination={{pageSize: 10}} columns={[
        {title: '编号', dataIndex: 'id', width: 130, responsive: ['sm']}, {title: '问题', dataIndex: 'question'},
        {title: '状态', dataIndex: 'status', render: value => <Tag>{evalStatusText[String(value || '')] || value || '未记录'}</Tag>},
        ...(!demo?[{title: '耗时', dataIndex: 'elapsed_s', render: (value: unknown) => typeof value === 'number' ? `${value.toFixed(1)}s` : '未记录'}]:[]),
      ]} expandable={{expandedRowRender: item => <div className="page-stack"><pre className="source-text">{item.answer || '尚无回答'}</pre><Collapse items={[
        {key: 'checks', label: '程序检查与裁判结果', children: <pre>{JSON.stringify({program_checks: item.program_checks, judges: item.judges}, null, 2)}</pre>},
        {key: 'usage', label: '模型用量', children: <pre>{JSON.stringify({usage: item.usage, agent_usage: item.agent_usage}, null, 2)}</pre>},
        {key: 'evidence', label: '依据', children: <pre>{JSON.stringify(item.evidence, null, 2)}</pre>},
      ]} /></div>}} /></Card>}
    </>}
    </>}
  </div>;
}
