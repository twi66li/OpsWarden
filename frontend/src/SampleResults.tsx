import { Collapse, Table } from 'antd';
import { formatTime } from './api';
import type { SampleChecks } from './types';

export default function SampleResults({ value }: { value?: SampleChecks }) {
  if (!value?.measurements.length) return null;
  const compare = value.comparison;
  const hasStructuredMetrics = value.measurements.some(
    m => m.request_count > 0 || m.failed_requests > 0 || m.pool_error_lines.length > 0 || m.container_states.length > 0,
  );
  if (!compare && !hasStructuredMetrics) return null;
  return (
    <div className="sample-results">
      {compare && (
        <section aria-label="处理前后对照">
          <h4 className="sample-results-title">
            处理前后对照 · <code className="mono">{[compare.method, compare.endpoint].filter(Boolean).join(' ')}</code>
          </h4>
          <div className="sample-comparison">
            <section className="sample-compare-col">
              <strong>处理前</strong>
              <p>
                {compare.before_requests === undefined ? '请求总数未记录' : compare.before_requests + ' 个有效样本'} ·{' '}
                {compare.before_failed_samples} 个失败
              </p>
              {compare.before_from && compare.before_until && (
                <small className="mono">
                  {formatTime(compare.before_from)} 至 {formatTime(compare.before_until)}
                </small>
              )}
            </section>
            <section className="sample-compare-col">
              <strong>处理后</strong>
              <p>
                {compare.after_requests} 个有效样本 · {compare.after_failures} 个失败
              </p>
              <small className="mono">
                {formatTime(compare.after_from)} 至 {formatTime(compare.after_until)}
              </small>
              {!!compare.after_duplicates && <small>合并了 {compare.after_duplicates} 条重复记录</small>}
            </section>
          </div>
        </section>
      )}
      {hasStructuredMetrics && (
        <>
          <Collapse
            size="small"
            items={[
              {
                key: 'samples',
                label: '查看各份证据的统计',
                children: (
                  <Table
                    className="case-table"
                    size="small"
                    pagination={false}
                    rowKey="evidence_id"
                    dataSource={value.measurements}
                    scroll={{ x: 420 }}
                    columns={[
                      { title: '证据', dataIndex: 'evidence_id', render: v => <span className="mono">{v}</span> },
                      { title: '识别记录', dataIndex: 'request_count', render: v => <span className="mono">{v}</span> },
                      { title: 'HTTP 失败', dataIndex: 'failed_requests', render: v => <span className="mono">{v}</span> },
                      {
                        title: '连接池异常行',
                        render: (_, row) => <span className="mono">{row.pool_error_lines.length}</span>,
                      },
                      { title: '容器状态', render: (_, row) => (row.container_states.length ? '已识别' : '未提供') },
                    ]}
                  />
                ),
              },
            ]}
          />
          <p className="muted">{value.scope}。未提供或无法识别的记录不参与统计。</p>
        </>
      )}
    </div>
  );
}
