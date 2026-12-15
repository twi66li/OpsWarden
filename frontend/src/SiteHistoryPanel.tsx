import { useEffect, useState } from 'react';
import { Alert, App, Button, Empty, Input, InputNumber, Select, Space, Table, Tag } from 'antd';
import { api, formatTime } from './api';
import StatusTag from './StatusTag';

type Observation = {
  id: string;
  source: string;
  at: string;
  path: string;
  status: number | null;
  elapsed_ms: number | null;
  text: string;
  kind: 'log' | 'metric' | 'gap';
  data: { cpu_pct?: number | null; mem_pct?: number | null; disk_pct?: number | null; clock?: string };
};
type History = { total: number; items: Observation[] };
type Sources = {
  selected: string[];
  available: string[];
  agent_accessible: boolean;
  retention_days: number;
  unavailable: Record<string, string>;
};

const metrics = [
  ['cpu_pct', 'CPU'],
  ['mem_pct', '内存'],
  ['disk_pct', '磁盘'],
] as const;

export default function SiteHistoryPanel({ root, initial = 'log' }: { root: string; initial?: 'log' | 'metric' }) {
  const { message } = App.useApp();
  const [sources, setSources] = useState<Sources>();
  const [selected, setSelected] = useState<string[]>([]);
  const [kind, setKind] = useState<'log' | 'metric' | 'gap'>(initial);
  const [path, setPath] = useState('');
  const [keyword, setKeyword] = useState('');
  const [source, setSource] = useState('');
  const [status, setStatus] = useState<number | null>(null);
  const [hours, setHours] = useState(2);
  const [until, setUntil] = useState('');
  const [result, setResult] = useState<History>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const abort = new AbortController();
    void api<Sources>(root + '/history/sources', { signal: abort.signal })
      .then(data => {
        setSources(data);
        setSelected(data.selected);
      })
      .catch(err => {
        if (!abort.signal.aborted) setError(err.message);
      });
    return () => abort.abort();
  }, [root]);

  async function search(nextKind = kind) {
    setBusy(true);
    setError('');
    try {
      const end = until ? new Date(until) : new Date();
      const start = new Date(end.getTime() - hours * 3600_000);
      const params = new URLSearchParams({ kind: nextKind, start: start.toISOString(), end: end.toISOString() });
      if (nextKind === 'log') {
        if (path) params.set('path', path.trim());
        if (status) params.set('status', String(status));
        if (keyword) params.set('keyword', keyword.trim());
        if (source) params.set('source', source.trim());
      }
      setResult(await api<History>(root + '/history?' + params));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveSources() {
    setBusy(true);
    try {
      const applied = await api<{ selected: string[] }>(root + '/history/sources', {
        method: 'PUT',
        body: JSON.stringify({ sources: selected }),
      });
      setSources(previous => previous && { ...previous, selected: applied.selected });
      message.success('采集配置已保存');
    } catch (err) {
      message.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const series = result?.items.slice(0, 40).reverse() ?? [];

  return (
    <div className="page-stack site-history-panel">
      <section className="site-panel-sec">
        <div className="site-sec-head">
          <h3 className="site-sec-title">历史采集范围</h3>
          <StatusTag
            status={sources?.agent_accessible ? 'healthy' : 'muted'}
            label={sources?.agent_accessible ? 'Agent 可采集' : 'Agent 不可用'}
          />
        </div>
        <Space wrap>
          <Select
            mode="multiple"
            aria-label="采集日志源"
            placeholder="选择 Agent 白名单日志源"
            value={selected}
            maxCount={4}
            className="site-history-sources-select"
            onChange={setSelected}
            options={Array.from(new Set([...(sources?.available ?? []), ...(sources?.selected ?? [])])).map(name => ({
              value: name,
              label: name,
            }))}
          />
          <Button size="small" onClick={() => void saveSources()} loading={busy} disabled={!sources}>
            保存采集范围
          </Button>
        </Space>
        {sources &&
          Object.entries(sources.unavailable).map(([name, since]) => (
            <p key={name} className="muted">
              {name} · 从 {formatTime(since)} 起采集未确认
            </p>
          ))}
        <p className="muted">日志和主机指标保留 {sources?.retention_days ?? 7} 天。可通过站点接入凭据批量推送应用日志。</p>
      </section>

      <section className="site-panel-sec">
        <h3 className="site-sec-title">站点历史</h3>
        <div className="site-history-filters">
          <Select
            aria-label="历史数据类型"
            value={kind}
            disabled={busy}
            onChange={value => {
              setKind(value);
              setResult(undefined);
              void search(value);
            }}
            options={[
              { value: 'log', label: '日志' },
              { value: 'metric', label: '主机指标' },
              { value: 'gap', label: '采集缺口' },
            ]}
          />
          <Select
            aria-label="历史时间范围"
            value={hours}
            onChange={setHours}
            options={[
              { value: 1, label: '1 小时' },
              { value: 2, label: '2 小时' },
              { value: 24, label: '24 小时' },
              { value: 168, label: '7 天' },
            ]}
          />
          <label className="site-history-until">
            <span>截止时间</span>
            <Input
              type="datetime-local"
              aria-label="历史截止时间"
              value={until}
              onChange={e => setUntil(e.target.value)}
            />
          </label>
          {kind === 'log' && (
            <>
              <Input
                aria-label="历史日志来源"
                placeholder="来源"
                value={source}
                onChange={e => setSource(e.target.value)}
                className="site-history-input-sm"
              />
              <Input
                aria-label="历史日志路由"
                placeholder="/orders"
                value={path}
                onChange={e => setPath(e.target.value)}
                className="site-history-input-sm"
              />
              <InputNumber
                aria-label="HTTP 状态码"
                placeholder="状态码"
                min={100}
                max={599}
                value={status}
                onChange={setStatus}
              />
              <Input
                aria-label="历史日志关键词"
                placeholder="关键字"
                value={keyword}
                onChange={e => setKeyword(e.target.value)}
                className="site-history-input-sm"
              />
            </>
          )}
          <Button type="primary" loading={busy} onClick={() => void search()}>
            查询历史
          </Button>
        </div>

        {error && <Alert className="section-gap" type="error" title={error} />}

        {result ? (
          <div className="section-gap">
            <p className="muted mono">
              命中 {result.total} 条 · 显示最近 {result.items.length} 条
            </p>
            {kind === 'metric' && series.length > 0 && (
              <div className="site-history-bars-stack">
                {metrics.map(([key, label]) => (
                  <div key={key} className="site-history-bar-group">
                    <strong>{label}</strong>
                    <div aria-label={label + '使用率趋势'} className="site-history-bars">
                      {series.map(row => (
                        <span
                          key={row.id}
                          className="site-history-bar"
                          title={`${formatTime(row.at)} · ${row.data[key] ?? '—'}%`}
                          style={{ height: `${Math.max(2, row.data[key] ?? 0)}%` }}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <Table
              rowKey="id"
              size="small"
              scroll={{ x: 650 }}
              dataSource={result.items}
              pagination={{ pageSize: 10 }}
              columns={[
                { title: '时间', width: 155, render: (_, row) => <span className="mono">{formatTime(row.at)}</span> },
                { title: '来源', dataIndex: 'source', width: 145 },
                {
                  title: kind === 'metric' ? '主机使用率' : '记录',
                  render: (_, row) =>
                    kind === 'metric' ? (
                      <span className="mono">
                        {metrics
                          .map(([key, label]) => (row.data[key] == null ? `${label} —` : `${label} ${row.data[key]}%`))
                          .join(' · ')}
                      </span>
                    ) : (
                      <div className="site-history-log-cell mono">
                        {row.status !== null && (
                          <StatusTag status={row.status >= 500 ? 'err' : 'muted'} label={String(row.status)} />
                        )}
                        {row.elapsed_ms !== null && <Tag>{row.elapsed_ms} ms</Tag>}
                        <span>{row.text}</span>
                        {row.data.clock === 'received' && <Tag>按接收时间</Tag>}
                      </div>
                    ),
                },
              ]}
            />
          </div>
        ) : (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择范围后查询历史" />
        )}
      </section>
    </div>
  );
}
