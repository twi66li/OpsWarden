import { useCallback, useEffect, useState } from 'react';
import { App, Button, Input, Space, Table } from 'antd';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, formatTime } from './api';
import PageHeader from './ui/PageHeader';
import StatusTag, { SeverityTag } from './StatusTag';
import type { Approval, PageData, Remediation, Ticket } from './types';
import OperationDetail from './OperationDetail';

type PendingWork = { id: string; kind: 'draft' | 'repair'; title: string; created_at: string };
const ticketStatus: Record<string, string> = { open: '处理中', resolved: '已解决', rejected: '已拒绝' };
const approvalStatus: Record<string, string> = { pending: '待审批', approved: '已批准', rejected: '已拒绝' };
const remediationStatus: Record<string, string> = {
  pending: '待审批',
  succeeded: '样本验证通过',
  cancelled: '已取消',
  rejected: '已拒绝',
  running: '执行中',
  failed: '执行或验证失败',
  interrupted: '执行中断',
};

function ticketRowClass(severity?: string) {
  if (severity === 'P0' || severity === 'P1') return 'work-row-err';
  if (severity === 'P2') return 'work-row-warn';
  return 'work-row-info';
}

function remediationRowClass(status?: string) {
  if (status === 'failed' || status === 'interrupted') return 'work-row-err';
  if (status === 'pending' || status === 'running') return 'work-row-warn';
  if (status === 'succeeded') return 'work-row-ok';
  return 'work-row-info';
}

export default function Operations({ readOnly, sandbox = false }: { readOnly: boolean; sandbox?: boolean }) {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const location = useLocation();
  const base = sandbox ? '/demo/repairs' : '/operations';
  const id = location.pathname.split('/')[sandbox ? 3 : 2];
  const [pending, setPending] = useState<PendingWork[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [repairs, setRepairs] = useState<Remediation[]>([]);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [pages, setPages] = useState({ approvals: 1, remediations: 1, tickets: 1, pending: 1 });
  const [totals, setTotals] = useState({ approvals: 0, remediations: 0, tickets: 0, pending: 0 });
  const [query, setQuery] = useState('');

  const refresh = useCallback(async () => {
    const q = encodeURIComponent(query);
    if (sandbox) {
      const result = await api<PageData<Remediation>>(
        `/api/workspace/remediations?page=${pages.remediations}&page_size=10&q=${q}`,
      );
      setRepairs(result.items);
      setTotals({ approvals: 0, remediations: result.total, tickets: 0, pending: 0 });
      return;
    }
    const [a, t, work] = await Promise.all([
      readOnly
        ? api<PageData<Approval>>(`/api/workspace/approvals?page=${pages.approvals}&page_size=10&q=${q}`)
        : Promise.resolve({ items: [], total: 0 }),
      api<PageData<Ticket>>(`/api/workspace/tickets?page=${pages.tickets}&page_size=10&q=${q}`),
      api<PageData<PendingWork>>(`/api/workspace/pending-work?page=${pages.pending}&page_size=10&q=${q}`),
    ]);
    setPending(work.items);
    setApprovals(a.items);
    setTickets(t.items);
    setTotals({ approvals: a.total, remediations: 0, tickets: t.total, pending: work.total });
  }, [readOnly, sandbox, pages, query]);

  useEffect(() => {
    void refresh().catch(e => message.error(e.message));
  }, [refresh, message]);

  const pagination = (kind: keyof typeof pages) =>
    totals[kind]
      ? {
          current: pages[kind],
          total: totals[kind],
          pageSize: 10,
          onChange: (page: number) => setPages(previous => ({ ...previous, [kind]: page })),
        }
      : false;

  const heading = sandbox ? '沙箱处置记录' : '待我处理';
  const summary = sandbox
    ? `共 ${totals.remediations} 条沙箱演练处置记录。`
    : totals.pending
      ? `${totals.pending} 项待核对审批，${totals.tickets} 条跟进工单。`
      : '查看待批准的现场操作和待创建的跟进工单。';

  return (
    <div className="page-stack work-page">
      <PageHeader
        title={heading}
        description={summary}
        actions={
          <Space wrap>
            <Input.Search
              aria-label={'搜索' + heading}
              placeholder="搜索标题或申请理由"
              onSearch={v => {
                setQuery(v);
                setPages({ approvals: 1, remediations: 1, tickets: 1, pending: 1 });
              }}
            />
            <Button onClick={() => void refresh().catch(e => message.error(e.message))}>刷新</Button>
          </Space>
        }
      />

      {!sandbox && (
        <>
          <section className="work-section" aria-label="待处理事项">
            <div className="work-sec-head">
              <h3>待处理 · {totals.pending}</h3>
            </div>
            <Table<PendingWork>
              className="case-table work-table"
              size="small"
              rowKey={row => row.kind + row.id}
              dataSource={pending}
              pagination={pagination('pending')}
              locale={{ emptyText: '没有待处理的事项。' }}
              rowClassName={row => (row.kind === 'repair' ? 'work-row-warn' : 'work-row-info')}
              columns={[
                {
                  title: '事项',
                  render: (_, row) => (
                    <div className="work-item-cell">
                      <StatusTag
                        status={row.kind === 'repair' ? 'warn' : 'info'}
                        label={row.kind === 'repair' ? '批准执行' : '创建跟进工单'}
                      />
                      <span className="work-item-title">{row.title}</span>
                    </div>
                  ),
                },
                {
                  title: '操作',
                  width: 112,
                  render: (_, row) => (
                    <Button
                      size="small"
                      type={row.kind === 'repair' && !readOnly ? 'primary' : 'default'}
                      onClick={() => navigate(row.kind === 'repair' ? '/managed?incident=' + row.id : '/operations/' + row.id)}
                    >
                      {readOnly ? '查看' : '去核对'}
                    </Button>
                  ),
                },
              ]}
            />
          </section>

          {readOnly && (
            <section className="work-section" aria-label="示例审批记录">
              <div className="work-sec-head">
                <h3>示例审批记录 · {totals.approvals}</h3>
              </div>
              <Table<Approval>
                className="case-table work-table"
                size="small"
                rowKey="approval_id"
                dataSource={approvals}
                locale={{ emptyText: '暂无审批记录' }}
                pagination={pagination('approvals')}
                rowClassName={item => (item.status === 'pending' ? 'work-row-warn' : 'work-row-info')}
                columns={[
                  {
                    title: '工单草稿',
                    render: (_, item) => (
                      <div>
                        <div className="work-item-title">{String(item.ticket_draft.title || '工单申请')}</div>
                        {item.created_at && <small className="work-item-sub mono">{formatTime(item.created_at)}</small>}
                      </div>
                    ),
                  },
                  {
                    title: '状态',
                    width: 100,
                    render: (_: unknown, item: Approval) => (
                      <StatusTag
                        status={item.status || 'info'}
                        label={approvalStatus[item.status || ''] || item.status}
                      />
                    ),
                  },
                  {
                    title: '操作',
                    width: 88,
                    render: (_, item) => (
                      <Button size="small" onClick={() => navigate('/operations/' + item.approval_id)}>
                        查看
                      </Button>
                    ),
                  },
                ]}
              />
            </section>
          )}

          <section className="work-section" aria-label="跟进工单">
            <div className="work-sec-head">
              <h3>跟进工单 · {totals.tickets}</h3>
            </div>
            <Table<Ticket>
              className="case-table work-table"
              size="small"
              rowKey="id"
              dataSource={tickets}
              locale={{ emptyText: '暂无跟进工单' }}
              pagination={pagination('tickets')}
              rowClassName={item => ticketRowClass(item.severity)}
              columns={[
                {
                  title: '标题',
                  dataIndex: 'title',
                  render: (value, item) => (
                    <div>
                      <Button className="operation-ticket-link" type="link" onClick={() => navigate('/operations/' + item.id)}>
                        {value}
                      </Button>
                      {readOnly && <small className="work-item-sub mono">{formatTime(item.created_at)}</small>}
                    </div>
                  ),
                },
                {
                  title: '严重度',
                  dataIndex: 'severity',
                  width: 96,
                  responsive: ['sm'],
                  render: (v: string) => <SeverityTag value={v} />,
                },
                {
                  title: '状态',
                  dataIndex: 'status',
                  width: 100,
                  render: (value: string) => (
                    <StatusTag
                      status={value === 'resolved' ? 'ok' : value === 'rejected' ? 'closed' : 'info'}
                      label={ticketStatus[value] || value}
                    />
                  ),
                },
                ...(!readOnly
                  ? [
                      {
                        title: '创建时间',
                        dataIndex: 'created_at',
                        width: 170,
                        render: (v: string) => <span className="mono">{formatTime(v)}</span>,
                      },
                    ]
                  : []),
              ]}
            />
          </section>
        </>
      )}

      {sandbox && (
        <section className="work-section" aria-label="测试请求">
          <div className="work-sec-head">
            <h3>测试请求 · {totals.remediations}</h3>
          </div>
          <Table<Remediation>
            className="case-table work-table"
            size="small"
            rowKey="id"
            dataSource={repairs}
            locale={{ emptyText: '暂无沙箱处置记录' }}
            pagination={pagination('remediations')}
            rowClassName={item => remediationRowClass(item.status)}
            columns={[
              { title: '固定动作', dataIndex: 'action_label' },
              {
                title: '状态',
                dataIndex: 'status',
                width: 140,
                render: (value: string) => <StatusTag status={value} label={remediationStatus[value] || value} />,
              },
              {
                title: '操作',
                width: 160,
                render: (_, item) => (
                  <Button size="small" onClick={() => navigate(base + '/' + item.id)}>
                    查看证据与审批
                  </Button>
                ),
              },
            ]}
          />
        </section>
      )}

      {id && (
        <OperationDetail
          id={id}
          sandbox={sandbox}
          readOnly={readOnly}
          close={() => navigate(base)}
          changed={() => void refresh().catch(e => message.error(e.message))}
        />
      )}
    </div>
  );
}
