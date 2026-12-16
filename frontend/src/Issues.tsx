import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Checkbox, Dropdown, Empty, Form, Input, Modal, Segmented, Select, Space, Table } from 'antd';
import { MoreOutlined, PlusOutlined } from '@ant-design/icons';
import { savedAuth, api, formatTime, post } from './api';
import type { PageData, PersonalCase, Site, SupportEntry } from './types';
import { caseStates } from './supportTypes';
import StatusTag, { SeverityTag } from './StatusTag';
import DeleteRecordsButton from './DeleteRecordsButton';
import { useSearchParams } from 'react-router-dom';
import InfoTip from './InfoTip';
import PageHeader from './ui/PageHeader';
import { ReceivedHandoffs } from './CaseHandoff';

function severityKey(value?: string) {
  const level = (value || 'P2').toUpperCase();
  if (level === 'P0' || level === 'P1') return 'err';
  if (level === 'P2') return 'warn';
  return 'info';
}

export default function Issues({ assist }: { assist: (entry: SupportEntry) => void }) {
  const guest = !!savedAuth()?.is_guest;
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [params, setParams] = useSearchParams();
  const [records, setRecords] = useState<PersonalCase[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [site, setSite] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [archive, setArchive] = useState('active');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [severity, setSeverity] = useState<string>();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [selected, setSelected] = useState<PersonalCase | null>(null);
  const [action, setAction] = useState<'create' | 'edit' | 'resolve' | 'archive' | null>(null);
  const [note, setNote] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const query = new URLSearchParams({ case_kind: 'problem', page: String(page), page_size: '10', q: search });
      if (severity) query.set('severity', severity);
      if (site) query.set('site_id', site);
      if (status) query.set('status', status);
      if (archive !== 'all') query.set('archived', String(archive === 'archived'));
      const result = await api<PageData<PersonalCase>>('/api/workspace/cases?' + query);
      setRecords(result.items);
      setTotal(result.total);
    } finally {
      setLoading(false);
    }
  }, [site, status, archive, page, search, severity]);

  useEffect(() => {
    const timer = setTimeout(() => refresh().catch(e => message.error(e.message)), 200);
    return () => clearTimeout(timer);
  }, [refresh, message]);

  useEffect(() => {
    api<Site[]>('/api/support/sites')
      .then(setSites)
      .catch(e => message.error(e.message));
  }, [message]);

  function open(c: PersonalCase, mode: 'edit' | 'resolve' | 'archive') {
    setSelected(c);
    setAction(mode);
    setConfirmed(false);
    setNote(c.solution || '');
    form.resetFields();
    form.setFieldsValue({ title: c.title, ...c.problem });
  }

  function create() {
    setSelected(null);
    setAction('create');
    form.resetFields();
    form.setFieldsValue({ site_id: site });
  }

  useEffect(() => {
    if (!guest && params.get('create') === '1') {
      setSelected(null);
      setAction('create');
      form.resetFields();
      setParams(
        previous => {
          const next = new URLSearchParams(previous);
          next.delete('create');
          return next;
        },
        { replace: true },
      );
    }
  }, [params, guest, form, setParams]);

  async function submit() {
    if (!selected && action !== 'create') return;
    try {
      const values = action === 'edit' || action === 'create' ? await form.validateFields() : null;
      setBusy(true);
      if (action === 'create') {
        await post('/api/support/cases', { ...values, site_id: values.site_id || null, kind: 'problem' });
      }
      if (action === 'edit' && selected) {
        await api(`/api/support/cases/${selected.id}/problem`, { method: 'PUT', body: JSON.stringify(values) });
      }
      if (action === 'resolve' && selected) {
        await post(`/api/support/cases/${selected.id}/status`, {
          status: 'user_resolved',
          note,
          user_confirmed: confirmed,
        });
      }
      if (action === 'archive' && selected) {
        await post(`/api/support/cases/${selected.id}/save`, { solution: note, user_confirmed: confirmed });
      }
      setAction(null);
      await refresh();
      message.success('问题记录已更新');
    } catch (e) {
      if (e instanceof Error) message.error(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function reopen(id: string) {
    setBusy(true);
    try {
      await post(`/api/support/cases/${id}/status`, { status: 'reopen' });
      await refresh();
      message.success('已重新打开，原证据和资料版本保留');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function moreItems(c: PersonalCase) {
    if (guest) return [];
    const items = [];
    if (!c.archived) {
      items.push({ key: 'edit', label: '编辑问题信息' });
      if (c.status !== 'user_resolved') {
        items.push({ key: 'resolve', label: '确认问题已解决' });
      }
      items.push({ key: 'archive', label: '归档记录' });
    }
    if (c.archived || c.status === 'user_resolved') {
      items.push({ key: 'reopen', label: '重新打开问题' });
    }
    return items;
  }

  const openOnPage = records.filter(c => !c.archived && c.status !== 'user_resolved').length;
  const summaryText = loading
    ? '正在读取问题记录…'
    : total > 0
      ? `共 ${total} 条问题记录，当前页有 ${openOnPage} 条待处理。`
      : '当前没有问题记录，遇到线上异常时可以直接新建或粘贴日志排查。';

  return (
    <div className="page-stack issues-page">
      <PageHeader
        title="问题中心"
        description={summaryText}
        actions={
          !guest ? (
            <Space wrap>
              <ReceivedHandoffs />
              <Button type="primary" icon={<PlusOutlined />} onClick={create}>
                新建问题
              </Button>
            </Space>
          ) : undefined
        }
      />

      <div className="issues-filter-bar">
        <Segmented
          aria-label="归档视图"
          value={archive}
          onChange={value => {
            setArchive(String(value));
            setPage(1);
          }}
          options={[
            { value: 'active', label: '未归档' },
            { value: 'archived', label: '已归档' },
            { value: 'all', label: '全部' },
          ]}
        />
        <div className="issues-filter-fields">
          <Input.Search
            aria-label="搜索问题"
            allowClear
            placeholder="搜索标题或异常"
            value={search}
            onChange={e => {
              setSearch(e.target.value);
              setPage(1);
            }}
          />
          <Select
            aria-label="按严重度筛选"
            allowClear
            value={severity}
            placeholder="严重度"
            onChange={v => {
              setSeverity(v);
              setPage(1);
            }}
            options={['P0', 'P1', 'P2', 'P3'].map(value => ({ value, label: value }))}
          />
          <Select
            aria-label="按网站筛选问题"
            allowClear
            placeholder="全部网站"
            value={site}
            onChange={v => {
              setSite(v);
              setPage(1);
            }}
            options={sites.map(s => ({ value: s.id, label: s.name }))}
          />
          <Select
            aria-label="按问题状态筛选"
            allowClear
            placeholder="全部状态"
            value={status}
            onChange={v => {
              setStatus(v);
              setPage(1);
            }}
            options={Object.entries(caseStates).map(([value, label]) => ({ value, label }))}
          />
        </div>
      </div>

      {!!selectedIds.length && (
        <div className="issues-bulk-bar">
          <span>已选择 {selectedIds.filter(id => records.some(c => c.id === id)).length} 项</span>
          <DeleteRecordsButton
            ids={selectedIds.filter(id => records.some(c => c.id === id))}
            disabled={busy}
            label="删除选中"
            onDeleted={async () => {
              setSelectedIds([]);
              await refresh();
            }}
          />
        </div>
      )}

      <Table<PersonalCase>
        className="issues-table"
        rowKey="id"
        loading={loading}
        rowClassName={c => `issues-row is-sev-${severityKey(c.severity)}`}
        rowSelection={
          guest
            ? undefined
            : {
                selectedRowKeys: selectedIds.filter(id => records.some(c => c.id === id)),
                onChange: keys => setSelectedIds(keys.map(String)),
              }
        }
        dataSource={records}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                search || site || status || severity
                  ? '没有符合筛选条件的问题'
                  : archive === 'archived'
                    ? '暂无已归档的问题记录'
                    : '暂无问题记录，可以直接向助手描述异常'
              }
            />
          ),
        }}
        pagination={total ? { current: page, pageSize: 10, total, onChange: setPage, showSizeChanger: false } : false}
        scroll={records.length ? { x: 860 } : undefined}
        onRow={c => ({ onClick: () => assist({ caseId: c.id }) })}
        columns={[
          {
            title: '问题',
            dataIndex: 'title',
            width: 320,
            className: 'issues-first-col',
            render: (_, c) => {
              const title = c.title || '未命名问题';
              const symptom = c.problem?.symptom?.trim();
              const detail =
                symptom && symptom !== title
                  ? symptom
                  : c.summary && c.summary !== title
                    ? c.summary
                    : c.problem?.endpoint || '尚未补充异常描述';
              return (
                <div className="issue-cell">
                  <strong className="issue-cell-title">{title}</strong>
                  <span className="issue-cell-detail">{detail}</span>
                </div>
              );
            },
          },
          {
            title: '严重度',
            dataIndex: 'severity',
            width: 82,
            render: value => <SeverityTag value={value} />,
          },
          {
            title: '站点',
            dataIndex: 'site_name',
            width: 150,
            render: value => value || <span className="muted">未关联</span>,
          },
          {
            title: (
              <span>
                状态{' '}
                <InfoTip label="处理状态说明">
                  检查完成、样本改善、用户确认解决和归档分别记录，归档不会自动标记解决。
                </InfoTip>
              </span>
            ),
            width: 150,
            render: (_, c) => (
              <Space wrap size={4}>
                {c.recovery ? <StatusTag status="healthy" label="服务已恢复" /> : <StatusTag status={c.status} />}
                {c.archived && <StatusTag status="muted" label="已归档" />}
              </Space>
            ),
          },
          {
            title: '最近更新',
            width: 165,
            render: (_, c) => <span className="mono issues-time">{formatTime(c.updated_at || c.created_at)}</span>,
          },
          {
            title: '操作',
            width: 136,
            fixed: 'right',
            render: (_, c) => (
              <Space size={4} onClick={e => e.stopPropagation()}>
                <Button
                  size="small"
                  type="link"
                  onClick={e => {
                    e.stopPropagation();
                    assist({ caseId: c.id });
                  }}
                >
                  {c.recovery ? '查看恢复' : guest ? '查看记录' : c.status === 'user_resolved' ? '查看结果' : '继续处理'}
                </Button>
                {!!moreItems(c).length && (
                  <Dropdown
                    menu={{
                      items: moreItems(c),
                      onClick: ({ key }) =>
                        key === 'reopen' ? void reopen(c.id) : open(c, key as 'edit' | 'resolve' | 'archive'),
                    }}
                  >
                    <Button size="small" type="text" aria-label={`更多操作：${c.title}`} icon={<MoreOutlined />} />
                  </Dropdown>
                )}
              </Space>
            ),
          },
        ]}
      />

      <Modal
        open={!!action}
        title={
          action === 'create'
            ? '新建问题记录'
            : action === 'edit'
              ? '编辑问题信息'
              : action === 'resolve'
                ? '确认问题已解决'
                : '归档处理记录'
        }
        onCancel={() => setAction(null)}
        onOk={submit}
        confirmLoading={busy}
        okText={action === 'create' ? '新建问题' : action === 'edit' ? '保存修改' : action === 'resolve' ? '确认解决' : '归档记录'}
        okButtonProps={{ disabled: action !== 'edit' && action !== 'create' && (!confirmed || !note.trim()) }}
      >
        {action === 'edit' || action === 'create' ? (
          <Form form={form} layout="vertical">
            {action === 'create' && (
              <Form.Item name="site_id" label="所属站点（选填）">
                <Select allowClear options={sites.map(s => ({ value: s.id, label: s.name }))} />
              </Form.Item>
            )}
            <Form.Item name="title" label="问题标题" rules={[{ required: true }]}>
              <Input maxLength={100} placeholder="例如：结算页返回 502" />
            </Form.Item>
            <Form.Item name="symptom" label="异常表现">
              <Input.TextArea rows={3} maxLength={2000} />
            </Form.Item>
            <Form.Item name="endpoint" label="受影响接口">
              <Input placeholder="/orders" maxLength={200} />
            </Form.Item>
            <Form.Item name="started_at" label="发生时间 / 时区">
              <Input maxLength={100} />
            </Form.Item>
            <Form.Item name="impact" label="影响范围">
              <Input maxLength={500} />
            </Form.Item>
            <Form.Item name="recent_changes" label="近期变更">
              <Input.TextArea rows={2} maxLength={1000} />
            </Form.Item>
          </Form>
        ) : (
          <>
            <Alert
              type="info"
              title={
                action === 'resolve'
                  ? '这是你对自己站点的确认，平台不会把它当作自动监控结论。'
                  : '归档不会将问题标记为已解决；未解决的问题也可以暂存并稍后重新打开。'
              }
            />
            <Input.TextArea
              className="section-gap"
              aria-label="处理结局说明"
              rows={5}
              maxLength={2000}
              value={note}
              onChange={e => setNote(e.target.value)}
              placeholder="实际操作、结果、遗留问题或暂停原因"
            />
            <Checkbox className="section-gap" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}>
              我已核对并确认这份处理记录
            </Checkbox>
          </>
        )}
      </Modal>
    </div>
  );
}
