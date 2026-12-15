import { useEffect, useState } from 'react';
import { Alert, Button, Descriptions, Drawer, Empty, Segmented, Select, Space, Table, Tag } from 'antd';
import { Link, useSearchParams } from 'react-router-dom';
import { api, formatTime } from './api';
import { MANAGED_ACTIONS, managedStateLabel } from './managedTypes';
import PageHeader from './ui/PageHeader';
import StatusTag from './StatusTag';
import type { Site } from './types';

type Kind = 'run' | 'approval';
type AuditRecord = {
  id: string;
  kind: Kind;
  mode: string;
  phase?: string;
  status: string;
  at: string;
  site_id?: string;
  site_name?: string;
  incident_id?: string;
  session_id?: string;
  approver?: string;
  target?: string;
  expected_state_hash?: string;
  tokens?: number;
  tools?: number;
  demo?: boolean;
  trace?: { kind?: string; phase?: string; name?: string; at?: string; status?: string; duration_ms?: number; tokens?: number; message?: string }[];
};

const runStatus: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  completed: '已完成',
  answered: '已回答',
  failed: '失败',
  cancelled: '已中止',
  cancel_requested: '正在停止',
  interrupted: '已中断',
  budget_refused: '预算拒绝',
  awaiting_approval: '待审批',
};

const phases: Record<string, string> = {
  precheck: '现场重检',
  execution: '执行',
  retest: '复测',
  rollback: '回滚',
  stale: '拦截过期工单',
  phase: '处理阶段',
  tool: '工具调用',
  model_call: '模型调用',
  agent_end: '运行结束',
  error: '执行异常',
};

const stateLabel = (kind: Kind, state: string) => (kind === 'run' ? runStatus[state] || state : managedStateLabel(state));

export default function AIOpsAudit() {
  const [url, setUrl] = useSearchParams();
  const kind: Kind = url.get('kind') === 'approval' ? 'approval' : 'run';
  const [sites, setSites] = useState<Site[]>([]);
  const [site, setSite] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<AuditRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<AuditRecord>();
  const [error, setError] = useState('');
  const [detailError, setDetailError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api<Site[]>('/api/support/sites', { signal: controller.signal })
      .then(setSites)
      .catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ kind, page: String(page), page_size: '20' });
    if (site) params.set('site_id', site);
    if (status) params.set('status', status);
    setLoading(true);
    setError('');
    void api<{ items: AuditRecord[]; total: number }>('/api/managed/audit?' + params, { signal: controller.signal })
      .then(result => {
        setRows(result.items);
        setTotal(result.total);
      })
      .catch(e => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [kind, page, site, status]);

  useEffect(() => {
    setDetail(undefined);
    setDetailError('');
    if (!selected) return;
    const controller = new AbortController();
    void api<AuditRecord>(`/api/managed/audit/${kind}/${selected}`, { signal: controller.signal })
      .then(setDetail)
      .catch(e => {
        if (!controller.signal.aborted) setDetailError(e.message);
      });
    return () => controller.abort();
  }, [kind, selected]);

  const statusOptions =
    kind === 'run'
      ? Object.keys(runStatus)
      : ['pending', 'queued', 'running', 'succeeded', 'stale', 'rolled_back', 'failed', 'rejected', 'uncertain'];

  return (
    <div className="page-stack sys-page">
      <PageHeader title="智能体审计" description="查阅智能体运行、受控审批与故障处置轨迹。" />

      <div className="sys-filter-bar">
        <Segmented<Kind>
          className="sys-segmented"
          value={kind}
          options={[
            { label: '智能体运行', value: 'run' },
            { label: '自愈审批', value: 'approval' },
          ]}
          onChange={value => {
            setSelected(undefined);
            setStatus(undefined);
            setPage(1);
            setUrl({ kind: value });
          }}
        />
        <Select
          aria-label="审计站点"
          allowClear
          placeholder="全部站点"
          value={site}
          className="sys-filter-select"
          onChange={value => {
            setSite(value);
            setPage(1);
          }}
          options={sites.map(item => ({ value: item.id, label: item.name }))}
        />
        <Select
          aria-label="审计状态"
          allowClear
          placeholder="全部状态"
          value={status}
          className="sys-filter-select"
          onChange={value => {
            setStatus(value);
            setPage(1);
          }}
          options={statusOptions.map(value => ({ value, label: stateLabel(kind, value) }))}
        />
      </div>

      {error && <Alert type="error" title={error} />}

      <section className="sys-section" aria-label="审计记录">
        <Table<AuditRecord>
          className="case-table"
          size="small"
          rowKey="id"
          loading={loading}
          dataSource={rows}
          scroll={{ x: 650 }}
          locale={{ emptyText: '暂无记录' }}
          pagination={{ current: page, pageSize: 20, total, onChange: setPage, showSizeChanger: false }}
          columns={[
            { title: '时间', dataIndex: 'at', width: 170, render: (value: string) => <span className="mono">{formatTime(value)}</span> },
            {
              title: kind === 'run' ? '模式' : '动作',
              dataIndex: 'mode',
              render: (value, row) => <>
                {MANAGED_ACTIONS[value] ||
                  ({ site_assist: '站点实时排查', chat: '助手对话', diagnose: '故障诊断' } as Record<string, string>)[value] ||
                  value}
                {row.phase && <div className="muted">{row.phase}</div>}
              </>,
            },
            {
              title: '状态',
              render: (_, row) => (
                <Space size={6} wrap>
                  <StatusTag status={row.status} label={stateLabel(row.kind, row.status)} />
                  {row.demo && <StatusTag status="info" label="演示" />}
                </Space>
              ),
            },
            ...(kind === 'run'
              ? [
                  {
                    title: '工具 / Token',
                    render: (_: unknown, row: AuditRecord) => (
                      <span className="mono">
                        {row.tools ?? 0} 次 · {row.tokens?.toLocaleString() ?? '—'} tok
                      </span>
                    ),
                  },
                ]
              : [
                  {
                    title: '站点 / 审批人',
                    render: (_: unknown, row: AuditRecord) => `${row.site_name || '—'} / ${row.approver || '—'}`,
                  },
                ]),
            {
              title: '详情',
              width: 100,
              render: (_, row) => (
                <Button type="link" size="small" onClick={() => setSelected(row.id)}>
                  查看轨迹
                </Button>
              ),
            },
          ]}
        />
      </section>

      <Drawer
        title="审计轨迹"
        size="large"
        open={!!selected}
        onClose={() => setSelected(undefined)}
        loading={!!selected && !detail && !detailError}
      >
        {detailError && <Alert type="error" title={detailError} />}
        {detail && (
          <div className="page-stack">
            {detail.demo && <StatusTag status="info" label="演示轨迹 · 只读" />}
            <Descriptions
              size="small"
              column={1}
              items={[
                { key: 'time', label: '时间', children: <span className="mono">{formatTime(detail.at)}</span> },
                {
                  key: 'state',
                  label: '状态',
                  children: <StatusTag status={detail.status} label={stateLabel(detail.kind, detail.status)} />,
                },
                ...(detail.kind === 'approval'
                  ? [
                      { key: 'target', label: '执行目标', children: detail.target || detail.site_name || '—' },
                      { key: 'approver', label: '审批人', children: detail.approver || '—' },
                      {
                        key: 'hash',
                        label: '现场 Hash',
                        children: <code className="assistant-state-hash mono">{detail.expected_state_hash}</code>,
                      },
                    ]
                  : []),
              ]}
            />
            {detail.incident_id && (
              <Space wrap>
                <Link to={`/managed?incident=${detail.incident_id}`}>查看关联告警</Link>
                {detail.site_id && <Link to={`/websites/${detail.site_id}`}>{detail.site_name || '查看站点'}</Link>}
                {detail.demo && detail.session_id && <Link to={`/demo/cases/${detail.session_id}`}>查看关联对话</Link>}
              </Space>
            )}
            {detail.trace?.length ? (
              <ol className="sys-timeline-list">
                {detail.trace.map((step, index) => (
                  <li key={index} className="sys-timeline-item">
                    <div className="sys-timeline-head">
                      <strong>{phases[step.phase || step.kind || ''] || step.phase || step.kind}</strong>
                      {step.name && <Tag className="mono">{step.name}</Tag>}
                      {step.at && <span className="muted mono">{formatTime(step.at)}</span>}
                    </div>
                    <Space wrap size={8}>
                      {step.status && <span>{({ok:'成功', timeout:'超时', no_samples:'未找到匹配记录'} as Record<string,string>)[step.status] || runStatus[step.status] || step.status}</span>}
                      {step.duration_ms != null && <span>{step.duration_ms} ms</span>}
                      {step.tokens != null && <span>{step.tokens} Token</span>}
                      {step.message && <span>{step.message}</span>}
                    </Space>
                    <details>
                      <summary>查看原始记录</summary>
                      <pre className="mono-pre">{JSON.stringify(step, null, 2)}</pre>
                    </details>
                  </li>
                ))}
              </ol>
            ) : (
              <Empty description="暂无执行轨迹" />
            )}
          </div>
        )}
      </Drawer>
    </div>
  );
}
