import { useSearchParams } from 'react-router-dom';
import EvaluationCompare from './EvaluationCompare';
import { useEffect, useState } from 'react';
import { Alert, Checkbox, Collapse, Empty, Input, Select, Space, Spin, Table, Tag } from 'antd';
import { api } from './api';
import PageHeader from './ui/PageHeader';
import StatusTag from './StatusTag';
import NoticeBanner from './NoticeBanner';
import type { EvalQuestion, EvalReport } from './types';

type EvalRun = { id: string; label: string; category: string; question_count: number };
type CompositeCaseSummary = {
  id: string;
  title: string;
  guardrail: string;
  target: string;
  http_status: number;
  required_tools: string[];
  runbook_ids: string[];
};
type EvalOverview = {
  recall_at_5: number | null;
  mrr_at_5: number | null;
  queries: number | null;
  token_reduction: number | null;
  official_kb_count?: number;
  composite_cases?: CompositeCaseSummary[];
  approvals: { succeeded: number; stale: number; rolled_back: number; count: number };
  raw_access: boolean;
};

const evalStatusText: Record<string, string> = {
  answered: '已回答',
  abstained: '已拒答',
  error: '执行异常',
  model_error: '模型错误',
  timeout: '超时',
  tool_timeout: '工具超时',
  budget_exhausted: '预算耗尽',
  ok: '通过',
  passed: '通过',
  failed: '未通过',
};

function evalStatusTone(value: string) {
  if (value === 'ok' || value === 'passed' || value === 'answered') return 'ok';
  if (value === 'abstained' || value === 'timeout' || value === 'tool_timeout' || value === 'budget_exhausted') return 'warn';
  if (value === 'error' || value === 'model_error' || value === 'failed') return 'err';
  return 'closed';
}

export default function Evaluation({ demo = false }: { demo?: boolean }) {
  const [params, setParams] = useSearchParams();
  const [overview, setOverview] = useState<EvalOverview>();
  const [overviewError, setOverviewError] = useState('');
  const [runs, setRuns] = useState<EvalRun[]>([]);
  const [runId, setRunId] = useState(params.get('run') || '');
  const [report, setReport] = useState<(EvalReport & { details?: unknown }) | null>(null);
  const [query, setQuery] = useState('');
  const [development, setDevelopment] = useState(params.get('development') === 'true');
  const [developmentCount, setDevelopmentCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const showRuns = demo || overview?.raw_access === true;

  useEffect(() => {
    const controller = new AbortController();
    void api<EvalOverview>('/api/eval/overview', { signal: controller.signal })
      .then(setOverview)
      .catch(e => {
        if (!controller.signal.aborted) setOverviewError(e.message);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!showRuns) return;
    let active = true;
    setLoading(true);
    setError('');
    api<{ runs: EvalRun[]; default_run: string; development_count: number }>(`/api/eval/runs?include_development=${development}`)
      .then(result => {
        if (active) {
          setRuns(result.runs);
          setDevelopmentCount(result.development_count);
          setRunId(previous => (result.runs.some(r => r.id === previous) ? previous : result.default_run));
        }
      })
      .catch(e => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [development, showRuns]);

  useEffect(() => {
    if (!runId || !showRuns) {
      setReport(null);
      return;
    }
    let active = true;
    setReport(null);
    setLoading(true);
    setError('');
    api<EvalReport & { details?: unknown }>(`/api/eval/results?run=${encodeURIComponent(runId)}`)
      .then(value => {
        if (active) setReport(value);
      })
      .catch(e => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [runId, showRuns]);

  const questions =
    report?.questions.filter(item => `${item.id} ${item.question}`.toLowerCase().includes(query.toLowerCase())) || [];
  const recallPct = overview?.recall_at_5 != null ? `${(overview.recall_at_5 * 100).toFixed(1)}%` : '—';
  const mrrVal = overview?.mrr_at_5 != null ? overview.mrr_at_5.toFixed(3) : '—';
  const reductionText = overview?.token_reduction != null ? `-${overview.token_reduction}%` : '—';

  return (
    <div className="page-stack eval-page">
      <PageHeader
        title="效果评测中心"
        description="查看离线检索基线、复合故障排查评测与历史自愈验证记录。"
      />
      {overviewError && <Alert type="error" title={overviewError} />}

      {/* 方案 6.7 / 12：撤掉大数字 KPI 卡片墙，改为无卡片横排指标条 */}
      <section className="eval-baseline-strip" aria-label="核心评测基线">
        <div className="eval-baseline-item">
          <span className="eval-baseline-label">检索 Recall@5</span>
          <strong className="eval-baseline-val mono">{recallPct}</strong>
          <span className="eval-baseline-sub">v1 · {overview?.queries ?? '—'} 道离线检索测试题</span>
        </div>
        <div className="eval-baseline-item">
          <span className="eval-baseline-label">排序 MRR@5</span>
          <strong className="eval-baseline-val mono">{mrrVal}</strong>
          <span className="eval-baseline-sub">前 5 条内首个相关结果的倒数排名均值</span>
        </div>
        <div className="eval-baseline-item">
          <span className="eval-baseline-label">上下文 Token 估算降幅</span>
          <strong className="eval-baseline-val mono">{reductionText}</strong>
          <span className="eval-baseline-sub">
            {overview?.token_reduction == null
              ? '暂无上下文 Token 基线'
              : `Top 5 命中片段较全文预估节省 ${overview.token_reduction}%`}
          </span>
        </div>
        <div className="eval-baseline-item">
          <span className="eval-baseline-label">近期受控自愈闭环</span>
          <strong className="eval-baseline-val mono">
            {overview?.approvals.succeeded ?? 0} <small>次复测通过</small>
          </strong>
          <span className="eval-baseline-sub">
            {overview?.approvals.count
              ? `防漂移拦截 ${overview.approvals.stale} · 自动回滚 ${overview.approvals.rolled_back}`
              : overview?.official_kb_count
                ? `官方手册 ${overview.official_kb_count} 篇 · 已启用安全处置护栏`
                : '暂无审批执行样本'}
          </span>
        </div>
      </section>

      {!!overview?.composite_cases?.length && (
        <section className="eval-section" aria-label="复合迷惑型故障端到端离线评测">
          <div className="eval-sec-head">
            <h3>复合迷惑型故障端到端离线评测（M7 · 3 场景 / 5 维 Rubric）</h3>
            <span className="eval-sec-meta">多跳纵向取证 · 反盲目重启红线</span>
          </div>
          <Table<CompositeCaseSummary>
            className="case-table"
            size="small"
            rowKey="id"
            pagination={false}
            scroll={{ x: 780 }}
            dataSource={overview.composite_cases}
            columns={[
              {
                title: '迷惑场景',
                dataIndex: 'title',
                width: 260,
                render: (v, row) => (
                  <div>
                    <strong>{v}</strong>
                    <div className="muted mono">
                      HTTP {row.http_status} · {row.target}
                    </div>
                  </div>
                ),
              },
              {
                title: '必查纵向工具',
                dataIndex: 'required_tools',
                render: (items: string[]) => (
                  <Space wrap size={4}>
                    {items.map(t => (
                      <Tag key={t} className="mono">
                        {t}
                      </Tag>
                    ))}
                  </Space>
                ),
              },
              {
                title: '目标官方 SOP',
                dataIndex: 'runbook_ids',
                render: (items: string[]) => (
                  <Space wrap size={4}>
                    {items.map(id => (
                      <Tag key={id} className="mono">
                        {id}
                      </Tag>
                    ))}
                  </Space>
                ),
              },
              { title: '处置红线（反盲目重启）', dataIndex: 'guardrail', width: 240 },
            ]}
          />
        </section>
      )}

      {showRuns && (
        <>
          {demo ? (
            <NoticeBanner>当前展示 8–11 月离线诊断回归演示样本。</NoticeBanner>
          ) : (
            <div className="eval-notice-stack">
              <Alert
                type="warning"
                title="这些结果来自开发与修复案例，不代表独立根因准确率。缺少人工标注或裁判结论时，保留缺失状态。"
              />
              <Checkbox checked={development} onChange={e => setDevelopment(e.target.checked)}>
                显示开发 / 流程验收记录（{developmentCount}）
              </Checkbox>
            </div>
          )}

          <div className="eval-filter-bar">
            <Select
              aria-label="评测运行"
              placeholder="选择评测运行"
              className="eval-run-select"
              value={runId || undefined}
              onChange={value => {
                setRunId(value);
                setParams({ run: value, development: String(development) });
              }}
              options={runs.map(item => ({ value: item.id, title: item.id, label: `${item.label} · ${item.question_count}题` }))}
            />
            <Input
              aria-label="筛选评测问题"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="筛选问题或编号"
              allowClear
              className="eval-query-input"
            />
          </div>

          {error && <Alert type="error" title="评测记录加载失败" description={error} />}
          {loading && (
            <div className="eval-loading-box">
              <Spin tip="正在读取评测记录">
                <div className="eval-loading-spacer" />
              </Spin>
            </div>
          )}
          {!loading && !error && !runs.length && (
            <Empty description="尚无可展示的逐题评测。可勾选上方选项查看已有开发 / 流程验收记录。" />
          )}
          {!!runId && <EvaluationCompare baseline={runId} runs={runs} />}

          {report && (
            <section className="eval-section" aria-label="逐题评测明细">
              <div className="eval-sec-head">
                <h3>
                  {runs.find(r => r.id === runId)?.label || '当前评测批次'} · {report.questions.length} 条逐题记录
                </h3>
                <span className="eval-sec-meta">展开问题可查看回答、依据和用量；历史样本不代表线上准确率</span>
              </div>

              {Object.keys(report.summary || {}).length > 0 && (
                <Collapse
                  className="eval-summary-collapse"
                  items={[
                    {
                      key: 'summary',
                      label: '运行汇总与统计口径',
                      children: <pre className="mono-pre">{JSON.stringify(report.summary, null, 2)}</pre>,
                    },
                  ]}
                />
              )}

              {!report.questions.length ? (
                <div className="page-stack">
                  <Alert
                    type="info"
                    title="这是一份流程验收记录，没有逐题评测明细。"
                    description="它用于检查功能流程，不参与逐题评测对比。可展开查看原始验收结果。"
                  />
                  <Collapse
                    items={[
                      {
                        key: 'details',
                        label: '原始流程验收记录',
                        children: <pre className="mono-pre">{JSON.stringify(report.details, null, 2)}</pre>,
                      },
                    ]}
                  />
                </div>
              ) : (
                <Table<EvalQuestion>
                  className="case-table"
                  rowKey="id"
                  dataSource={questions}
                  pagination={{ pageSize: 10 }}
                  columns={[
                    { title: '编号', dataIndex: 'id', width: 130, responsive: ['sm'], render: v => <span className="mono">{v}</span> },
                    { title: '问题', dataIndex: 'question' },
                    {
                      title: '状态',
                      dataIndex: 'status',
                      width: 110,
                      render: value => (
                        <StatusTag
                          status={evalStatusTone(String(value || ''))}
                          label={evalStatusText[String(value || '')] || String(value || '未记录')}
                        />
                      ),
                    },
                    ...(!demo
                      ? [
                          {
                            title: '耗时',
                            dataIndex: 'elapsed_s',
                            width: 96,
                            render: (value: unknown) => (
                              <span className="mono">{typeof value === 'number' ? `${value.toFixed(1)}s` : '未记录'}</span>
                            ),
                          },
                        ]
                      : []),
                  ]}
                  expandable={{
                    expandedRowRender: item => (
                      <div className="page-stack">
                        <pre className="mono-pre">{item.answer || '尚无回答'}</pre>
                        <Collapse
                          items={[
                            {
                              key: 'checks',
                              label: '程序检查与裁判结果',
                              children: (
                                <pre className="mono-pre">
                                  {JSON.stringify({ program_checks: item.program_checks, judges: item.judges }, null, 2)}
                                </pre>
                              ),
                            },
                            {
                              key: 'usage',
                              label: '模型用量',
                              children: (
                                <pre className="mono-pre">
                                  {JSON.stringify({ usage: item.usage, agent_usage: item.agent_usage }, null, 2)}
                                </pre>
                              ),
                            },
                            {
                              key: 'evidence',
                              label: '依据',
                              children: <pre className="mono-pre">{JSON.stringify(item.evidence, null, 2)}</pre>,
                            },
                          ]}
                        />
                      </div>
                    ),
                  }}
                />
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
