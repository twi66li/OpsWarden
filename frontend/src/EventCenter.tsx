import { useEffect, useState } from 'react';
import { Alert, Button, Descriptions, Drawer, Empty, Input, Select, Space, Spin } from 'antd';
import { RobotOutlined } from '@ant-design/icons';
import { Link, useSearchParams } from 'react-router-dom';
import { api, formatTime, savedAuth } from './api';
import { useAssistant } from './assistantContext';
import PageHeader from './ui/PageHeader';
import StatusTag from './StatusTag';
import type { Site } from './types';

const lanes = [
  ['site_change', '站点变更'],
  ['probe', '外部探针'],
  ['container', '容器与 Agent'],
  ['webhook', 'Webhook 告警'],
  ['remediation', '自愈审批'],
] as const;

type EventItem = {
  id: string;
  site_id: string;
  site_name: string;
  category: string;
  title: string;
  at: string;
  status: string;
  detail: Record<string, string>;
  incident_id?: string;
};

type WindowData = { items: EventItem[]; from: string; until: string };
const results: Record<string, string> = { normal: '恢复或正常', abnormal: '异常', unknown: '未知', recorded: '已记录' };
const detailLabels: Record<string, string> = {
  version: '版本 / 批次',
  actor: '操作人',
  change_kind: '变更类型',
  source: '记录来源',
  note: '备注说明',
  label: '摘要',
  endpoint: '接口路径',
  status: '状态',
};

function eventTone(status: string) {
  if (status === 'normal') return 'ok';
  if (status === 'abnormal') return 'err';
  if (status === 'unknown') return 'warn';
  return 'info';
}

export default function EventCenter() {
  const [params, setParams] = useSearchParams();
  const site = params.get('site') || undefined;
  const incident = params.get('incident');
  const [sites, setSites] = useState<Site[]>([]);
  const [hours, setHours] = useState(savedAuth()?.is_guest ? 720 : 24);
  const [outcome, setOutcome] = useState<string>();
  const [query, setQuery] = useState('');
  const [focus, setFocus] = useState<string>();
  const [data, setData] = useState<WindowData>();
  const [selected, setSelected] = useState<EventItem>();
  const [error, setError] = useState('');
  const { open } = useAssistant();

  useEffect(() => {
    const run = new AbortController();
    void api<Site[]>('/api/support/sites', { signal: run.signal })
      .then(setSites)
      .catch(() => {});
    return () => run.abort();
  }, []);

  useEffect(() => {
    const run = new AbortController();
    const filters = new URLSearchParams({ hours: String(hours) });
    if (site) filters.set('site_id', site);
    if (outcome) filters.set('outcome', outcome);
    if (query) filters.set('q', query);
    setError('');
    setData(undefined);
    setSelected(undefined);
    const endpoint = incident
      ? `/api/managed/incidents/${encodeURIComponent(incident)}/snapshot`
      : '/api/managed/events?' + filters;
    void api<WindowData>(endpoint, { signal: run.signal })
      .then(setData)
      .catch(e => {
        if (!run.signal.aborted) setError(e.message);
      });
    return () => run.abort();
  }, [site, hours, outcome, query, incident]);

  const start = Date.parse(data?.from || '');
  const end = Date.parse(data?.until || '');
  const items = (data?.items || []).filter(
    row =>
      !incident ||
      ((!outcome || row.status === outcome) &&
        (!query || `${row.title} ${row.site_name} ${JSON.stringify(row.detail)}`.toLowerCase().includes(query.toLowerCase()))),
  );

  function ask(item: EventItem) {
    const notes = items
      .filter(row => row.site_id === item.site_id)
      .slice(-30)
      .map(row => `${row.at} ${row.title} ${row.status}`)
      .join('\n');
    setSelected(undefined);
    open({
      siteId: item.site_id,
      incidentId: incident || item.incident_id,
      snapshotId: incident || undefined,
      telemetry: true,
      question: `请分析 ${item.site_name} 在所选时间窗内的事件关联和下一步排查方向。`,
      evidence: incident ? undefined : notes,
    });
  }

  return (
    <div className="page-stack sys-page">
      <PageHeader title="事件中心" description="按时间比对站点变更、外部探针异常与修复记录。" />

      {incident && (
        <Alert
          type="info"
          title="故障证据快照"
          action={<Link to={`/managed?incident=${encodeURIComponent(incident)}`}>返回告警</Link>}
        />
      )}

      <div className="sys-filter-bar">
        <Select
          aria-label="筛选事件站点"
          value={site}
          disabled={!!incident}
          allowClear
          placeholder="全部站点"
          className="sys-filter-select"
          onChange={value => setParams(value ? { site: value } : {})}
          options={sites.map(row => ({ value: row.id, label: row.name }))}
        />
        {!incident && (
          <Select
            aria-label="事件时间窗口"
            value={hours}
            className="sys-filter-select"
            onChange={setHours}
            options={[
              [1, '最近 1 小时'],
              [24, '最近 24 小时'],
              [168, '最近 7 天'],
              [720, '最近 30 天'],
            ].map(([value, label]) => ({ value: Number(value), label }))}
          />
        )}
        <Select
          aria-label="事件结果"
          allowClear
          placeholder="全部结果"
          value={outcome}
          className="sys-filter-select"
          onChange={setOutcome}
          options={Object.entries(results).map(([value, label]) => ({ value, label }))}
        />
        <Input.Search
          aria-label="搜索事件"
          maxLength={100}
          allowClear
          placeholder="搜索事件"
          className="sys-filter-search"
          onSearch={setQuery}
        />
      </div>

      {error && <Alert type="error" title={error} />}

      <section className="sys-section" aria-label="站点事件时间线">
        <div className="sys-sec-head">
          <h3>站点事件时间线</h3>
          <span className="muted mono">{items.length} 条事件</span>
        </div>

        {!data && !error && <Spin size="small" />}
        {data && !items.length && <Empty description="所选时间窗暂无事件" />}
        {data && !!items.length && (
          <div className="lane-axis mono">
            <span>{formatTime(data.from)}</span>
            <span>{formatTime(data.until)}</span>
          </div>
        )}

        <div className="event-lanes">
          {lanes.map(([key, label]) => {
            const rows = items.filter(item => item.category === key);
            return (
              <div className={`event-lane ${focus && focus !== key ? 'is-muted' : ''}`} key={key}>
                <button
                  aria-pressed={focus === key}
                  type="button"
                  className="lane-label"
                  onClick={() => setFocus(focus === key ? undefined : key)}
                >
                  {label} <span className="mono">{rows.length}</span>
                </button>
                <div className="lane-track">
                  {rows.map((item, index) => {
                    const position = 3 + 94 * Math.min(1, Math.max(0, (Date.parse(item.at) - start) / (end - start || 1)));
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`lane-point is-${item.status}`}
                        aria-label={`${item.title} · ${item.site_name} · ${formatTime(item.at)}`}
                        title={`${item.title} · ${item.site_name}`}
                        style={{ left: `${position}%`, top: 8 + (index % 4) * 13 }}
                        onClick={() => setSelected(item)}
                      />
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        {focus && (
          <ul className="sys-timeline-list focused-events">
            {items
              .filter(item => item.category === focus)
              .slice()
              .reverse()
              .map(item => (
                <li key={item.id} className="sys-timeline-row">
                  <button type="button" className="sys-timeline-btn" onClick={() => setSelected(item)}>
                    <span className="sys-tl-time mono">{formatTime(item.at)}</span>
                    <span className="sys-tl-title">{item.title}</span>
                    <span className="sys-tl-site">{item.site_name}</span>
                  </button>
                </li>
              ))}
          </ul>
        )}
      </section>

      <Drawer title="事件详情" open={!!selected} onClose={() => setSelected(undefined)} size="large">
        {selected && (
          <div className="page-stack sys-event-drawer">
            <h2 className="sys-event-title">{selected.title}</h2>
            <div className="sys-event-meta">
              <span>{selected.site_name}</span>
              <span className="mono">{formatTime(selected.at)}</span>
              <StatusTag status={eventTone(selected.status)} label={results[selected.status] || selected.status} />
            </div>
            {(() => {
              const entries = Object.entries(selected.detail || {}).filter(
                ([k, v]) => Boolean(v) && k !== 'incident_id' && !(k === 'title' && v === selected.title),
              );
              return entries.length > 0 ? (
                <Descriptions
                  size="small"
                  column={1}
                  bordered
                  items={entries.map(([k, v]) => ({
                    key: k,
                    label: detailLabels[k] || k,
                    children: String(v),
                  }))}
                />
              ) : null;
            })()}
            <Space wrap>
              <Button icon={<RobotOutlined />} onClick={() => ask(selected)}>
                交给助手分析
              </Button>
              {selected.incident_id && <Link to={`/managed?incident=${selected.incident_id}`}>查看告警与审批</Link>}
            </Space>
          </div>
        )}
      </Drawer>
    </div>
  );
}
