import { useState } from 'react';
import { Button, Select } from 'antd';
import { formatTime } from './api';
import StatusTag from './StatusTag';
import type { TrendEvidence } from './types';

const labels: Record<string, string> = { mem_pct: '内存', cpu_pct: 'CPU', elapsed_ms: '探针延迟', disk_pct: '磁盘' };

export default function TrendEvidenceCard({ record, retry }: { record: TrendEvidence; retry?: () => void }) {
  const [key, setKey] = useState('mem_pct');
  const [chosen, setChosen] = useState<string>();
  const metrics = record.series || {};
  const names = Object.keys(metrics);
  const active = metrics[key] ? key : names[0];
  const metric = metrics[active];
  const points = metric?.points || [];
  const unit = active === 'elapsed_ms' ? ' ms' : '%';
  const unitValue = (n: number) => n + unit;
  const index = Math.max(0, points.findIndex(([at]) => at === (chosen || metric?.peak_at)));
  const sample = points[index];
  const probePoints = metrics.elapsed_ms?.points || [];
  const nearby = sample
    ? probePoints.reduce<[string, number] | undefined>(
        (best, row) =>
          !best || Math.abs(Date.parse(row[0]) - Date.parse(sample[0])) < Math.abs(Date.parse(best[0]) - Date.parse(sample[0]))
            ? row
            : best,
        undefined,
      )
    : undefined;
  const start = Date.parse(record.from || '');
  const end = Date.parse(record.until || '');
  const low = Math.min(...points.map(p => p[1]));
  const high = Math.max(...points.map(p => p[1]));
  const x = (at: string) => 6 + (288 * (Date.parse(at) - start)) / Math.max(1, end - start);
  const y = (n: number) => (high === low ? 36 : 65 - ((n - low) * 58) / (high - low));
  const limited = metric && end > start && Date.parse(metric.last_at) - Date.parse(metric.first_at) < 0.85 * (end - start);

  return (
    <section className="trend-evidence" aria-label="回答所用观测">
      <div className="trend-evidence-head">
        <strong>{record.site || '绑定站点'}</strong> · <span>{record.source}</span>
        {record.offline && <StatusTag status="warn" label="节点离线" />}
      </div>
      {record.from && record.until && (
        <div className="muted mono">
          {formatTime(record.from)} 至 {formatTime(record.until)}
        </div>
      )}
      {metric ? (
        <>
          <div className="trend-evidence-meta">
            <span>
              内存 {metrics.mem_pct?.samples || 0} 条 · HTTP 探针 {metrics.elapsed_ms?.samples || 0} 条
            </span>
            {limited && <StatusTag status="warn" label="仅覆盖部分时段" />}
            {!!metric.gap_starts?.length && <StatusTag status="warn" label="采样有中断" />}
          </div>
          <details className="trend-evidence-details">
            <summary>查看指标曲线与峰值</summary>
            <Select
              aria-label="查看指标"
              value={active}
              onChange={v => {
                setKey(v);
                setChosen(undefined);
              }}
              options={names.map(value => ({ value, label: labels[value] || value }))}
            />
            <p>
              {labels[active]} <span className="mono">{unitValue(metric.first)} → {unitValue(metric.last)}</span> · 峰值{' '}
              <span className="mono">{unitValue(metric.peak)}</span>
              {metric.peak_at && (
                <Button type="link" onClick={() => setChosen(metric.peak_at)}>
                  查看峰值
                </Button>
              )}
            </p>
            {!!points.length && (
              <>
                <svg
                  viewBox="0 0 300 72"
                  className="trend-evidence-svg"
                  role="img"
                  aria-label={(labels[active] || active) + '观测趋势，横轴为采集时间'}
                >
                  <path
                    fill="none"
                    stroke="var(--chart-1)"
                    strokeWidth="1.6"
                    d={points.map(([at, v], i) => (i === 0 || metric.gap_starts?.includes(at) ? 'M' : 'L') + x(at) + ' ' + y(v)).join(' ')}
                  />
                  <circle cx={x(sample[0])} cy={y(sample[1])} r="3" fill="var(--chart-1)" />
                </svg>
                <input
                  className="trend-evidence-range"
                  type="range"
                  aria-label="选择采样时刻"
                  min={0}
                  max={points.length - 1}
                  value={index}
                  onChange={e => setChosen(points[Number(e.target.value)][0])}
                />
                <div className="mono">
                  {formatTime(sample[0])} · {labels[active]} {unitValue(sample[1])}
                </div>
                {active !== 'elapsed_ms' && (
                  <small className="muted">
                    {nearby && Math.abs(Date.parse(nearby[0]) - Date.parse(sample[0])) <= 300000
                      ? '邻近探针 ' + formatTime(nearby[0]) + ' · ' + nearby[1] + ' ms'
                      : '该采样前后五分钟无可对照探针'}
                  </small>
                )}
              </>
            )}
            <p className="muted">
              实收 {metric.samples} 条 · <span className="mono">{formatTime(metric.first_at)} 至 {formatTime(metric.last_at)}</span>
              {!!metric.gap_starts?.length && ' · 中间有 ' + metric.gap_starts.length + ' 段采样中断'}
            </p>
            {active === 'mem_pct' && (
              <p className="muted">这是主机总体占用率。定位内存泄漏还需同一进程的 RSS 或堆内存趋势。</p>
            )}
          </details>
        </>
      ) : (
        <p className="muted">{record.reason || '该窗口没有采样，请检查心跳与定时探针。'}</p>
      )}
      {retry && (
        <Button size="small" onClick={retry}>
          仅重新解读已有采样
        </Button>
      )}
    </section>
  );
}
