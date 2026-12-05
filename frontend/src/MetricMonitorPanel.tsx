import { useEffect, useId, useMemo, useState } from 'react';
import { Button, Empty, Modal, Skeleton, Space, Tag } from 'antd';
import {
  BellOutlined,
  ExpandOutlined,
  FileTextOutlined,
  RobotOutlined,
} from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { api } from './api';
import {
  MANAGED_API,
  type MetricPanelData,
  type SiteMetricsSeriesResponse,
} from './managedTypes';

type RangeKey = '30m' | '1h' | '2h' | '24h';

const RANGES: { key: RangeKey; label: string }[] = [
  { key: '30m', label: '30分钟' },
  { key: '1h', label: '1小时' },
  { key: '2h', label: '2小时' },
  { key: '24h', label: '24小时' },
];

function pad2(n: number) {
  return n < 10 ? `0${n}` : String(n);
}

function formatAxisTime(iso: string, range: RangeKey) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(11, 16);
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (range === '24h') return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`;
  return hm;
}

function formatFullTime(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function formatTickValue(value: number, unit: string) {
  if (unit === '%') {
    if (Math.abs(value) < 10) return `${value.toFixed(2)}%`;
    return `${value.toFixed(1)}%`;
  }
  if (unit === 'ms') {
    return value >= 100 ? `${Math.round(value)}` : value.toFixed(1);
  }
  return value >= 10 ? value.toFixed(1) : value.toFixed(2);
}

function formatStatValue(value: number, unit: string) {
  if (unit === '%' || unit.startsWith('%')) return `${value.toFixed(1)}%`;
  if (unit === 'ms') return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ms`;
  return value.toFixed(2);
}

function computeNiceScale(values: number[], unit: string) {
  if (!values.length) return { min: 0, max: 100, ticks: [0, 25, 50, 75, 100] };
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = rawMax - rawMin;

  let min: number;
  let max: number;
  if (span < 1e-6) {
    const pad = Math.max(unit === '%' ? 1.5 : 5, Math.abs(rawMax) * 0.15);
    min = Math.max(0, rawMin - pad);
    max = rawMax + pad;
  } else {
    const pad = span * 0.14;
    min = rawMin > 0 && rawMin - pad > 0 ? rawMin - pad : 0;
    max = rawMax + pad;
  }
  if (unit === '%') {
    max = Math.min(100, max);
    if (max - min < 0.8) {
      min = Math.max(0, min - 0.5);
      max = Math.min(100, max + 0.5);
    }
  }
  const tickCount = 5;
  const step = (max - min) / (tickCount - 1);
  const ticks = Array.from({ length: tickCount }, (_, i) => min + step * i);
  return { min, max, ticks };
}

function SingleMetricChart({
  panel,
  range,
  height = 200,
  onExpand,
  expanded = false,
}: {
  panel: MetricPanelData;
  range: RangeKey;
  height?: number;
  onExpand?: () => void;
  expanded?: boolean;
}) {
  const uid = useId().replace(/:/g, '');
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const visibleSeries = useMemo(
    () => panel.series.filter(s => !hidden[s.name] && s.points.length > 0),
    [panel.series, hidden],
  );

  const allTimestamps = useMemo(() => {
    const set = new Set<string>();
    visibleSeries.forEach(s => s.points.forEach(([at]) => set.add(at)));
    return Array.from(set).sort();
  }, [visibleSeries]);

  const seriesMaps = useMemo(
    () =>
      visibleSeries.map(s => ({
        ...s,
        map: new Map<string, number>(s.points),
        anomalyMap: new Map((s.anomalies || []).map(a => [a.at, a])),
      })),
    [visibleSeries],
  );

  const allValues = useMemo(
    () => visibleSeries.flatMap(s => s.points.map(([, v]) => v)),
    [visibleSeries],
  );

  const primaryStats = useMemo(() => {
    const first = panel.series[0]?.points || [];
    if (!first.length) return null;
    const vals = first.map(([, v]) => v);
    const sum = vals.reduce((acc, v) => acc + v, 0);
    return {
      latest: vals[vals.length - 1],
      peak: Math.max(...vals),
      min: Math.min(...vals),
      avg: sum / vals.length,
      samples: vals.length,
    };
  }, [panel.series]);

  const { min, max, ticks } = useMemo(() => computeNiceScale(allValues, panel.unit), [allValues, panel.unit]);

  const vbW = expanded ? 760 : 480;
  const vbH = height;
  const padL = panel.unit === '%' ? 54 : 48;
  const padR = 16;
  const padT = 14;
  const padB = 28;
  const plotW = vbW - padL - padR;
  const plotH = vbH - padT - padB;

  const xOf = (idx: number) =>
    allTimestamps.length <= 1 ? padL + plotW / 2 : padL + (idx / (allTimestamps.length - 1)) * plotW;
  const yOf = (val: number) => {
    const ratio = (val - min) / Math.max(1e-6, max - min);
    return padT + plotH - Math.max(0, Math.min(1, ratio)) * plotH;
  };

  const xTicks = useMemo(() => {
    const n = allTimestamps.length;
    if (n === 0) return [];
    if (n <= 5) return allTimestamps.map((at, idx) => ({ idx, label: formatAxisTime(at, range) }));
    const count = expanded ? 7 : 5;
    const indices: number[] = [];
    for (let i = 0; i < count; i++) {
      indices.push(Math.round((i * (n - 1)) / (count - 1)));
    }
    return Array.from(new Set(indices)).map(idx => ({ idx, label: formatAxisTime(allTimestamps[idx], range) }));
  }, [allTimestamps, range, expanded]);

  const hoveredTime = hoverIdx !== null ? allTimestamps[hoverIdx] : null;
  const hoveredX = hoverIdx !== null ? xOf(hoverIdx) : 0;

  return (
    <div className={`ops-metric-card ${expanded ? 'is-expanded' : ''}`}>
      <div className="ops-metric-card-head">
        <div className="ops-metric-card-title">
          <strong>{panel.title}</strong>
          {primaryStats && (
            <span className="ops-metric-card-summary mono">
              当前 {formatStatValue(primaryStats.latest, panel.unit)} · 峰值 {formatStatValue(primaryStats.peak, panel.unit)}
            </span>
          )}
        </div>
        {!expanded && onExpand && (
          <button
            type="button"
            className="ops-metric-expand-btn"
            aria-label={`放大查看 ${panel.title}`}
            title="放大查看"
            onClick={onExpand}
          >
            <ExpandOutlined />
          </button>
        )}
      </div>

      {expanded && primaryStats && (
        <div className="ops-metric-stat-bar">
          <div><span>当前值</span><strong className="mono">{formatStatValue(primaryStats.latest, panel.unit)}</strong></div>
          <div><span>平均值</span><strong className="mono">{formatStatValue(primaryStats.avg, panel.unit)}</strong></div>
          <div><span>峰值</span><strong className="mono">{formatStatValue(primaryStats.peak, panel.unit)}</strong></div>
          <div><span>谷值</span><strong className="mono">{formatStatValue(primaryStats.min, panel.unit)}</strong></div>
          <div><span>样本数</span><strong className="mono">{primaryStats.samples}</strong></div>
        </div>
      )}

      {allTimestamps.length === 0 ? (
        <div className="ops-metric-empty">
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前时间窗暂无采样点" />
        </div>
      ) : (
        <div className="ops-metric-svg-box" onMouseLeave={() => setHoverIdx(null)}>
          <svg
            viewBox={`0 0 ${vbW} ${vbH}`}
            className="ops-metric-svg"
            role="img"
            aria-label={`${panel.title}趋势折线图`}
            onMouseMove={event => {
              const rect = event.currentTarget.getBoundingClientRect();
              const relX = ((event.clientX - rect.left) / Math.max(1, rect.width)) * vbW;
              const clamped = Math.max(padL, Math.min(vbW - padR, relX));
              const ratio = (clamped - padL) / Math.max(1, plotW);
              const idx = Math.round(ratio * Math.max(0, allTimestamps.length - 1));
              setHoverIdx(Math.max(0, Math.min(allTimestamps.length - 1, idx)));
            }}
          >
            <defs>
              {seriesMaps.map((s, sIdx) => (
                <linearGradient key={s.name} id={`grad-${uid}-${sIdx}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={s.color} stopOpacity="0.18" />
                  <stop offset="100%" stopColor={s.color} stopOpacity="0.01" />
                </linearGradient>
              ))}
            </defs>

            {/* 水平网格与 Y 轴刻度 */}
            {ticks.map((tickVal, idx) => {
              const y = yOf(tickVal);
              return (
                <g key={idx}>
                  <line
                    x1={padL}
                    y1={y}
                    x2={vbW - padR}
                    y2={y}
                    className={idx === 0 ? 'ops-chart-axis-base' : 'ops-chart-grid-line'}
                  />
                  <text x={padL - 8} y={y + 3.5} textAnchor="end" className="ops-chart-tick">
                    {formatTickValue(tickVal, panel.unit)}
                  </text>
                </g>
              );
            })}

            {/* X 轴时间刻度 */}
            {xTicks.map(tick => (
              <text key={tick.idx} x={xOf(tick.idx)} y={vbH - 8} textAnchor="middle" className="ops-chart-tick">
                {tick.label}
              </text>
            ))}

            {/* 渐变面积 + 折线 + 异常红点 */}
            {seriesMaps.map((s, sIdx) => {
              const coords = allTimestamps
                .map((at, idx) => {
                  const val = s.map.get(at);
                  if (typeof val !== 'number') return null;
                  return { idx, at, val, x: xOf(idx), y: yOf(val) };
                })
                .filter((item): item is { idx: number; at: string; val: number; x: number; y: number } => item !== null);
              if (!coords.length) return null;
              const linePath = coords.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
              const baseY = yOf(min);
              const areaPath =
                coords.length > 1
                  ? `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${baseY.toFixed(1)} L${coords[0].x.toFixed(1)},${baseY.toFixed(1)} Z`
                  : '';
              return (
                <g key={s.name}>
                  {areaPath && <path d={areaPath} fill={`url(#grad-${uid}-${sIdx})`} />}
                  {coords.length > 1 ? (
                    <path
                      d={linePath}
                      fill="none"
                      stroke={s.color}
                      strokeWidth={expanded ? 2.1 : 1.7}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                  ) : (
                    <circle cx={coords[0].x} cy={coords[0].y} r={4} fill={s.color} />
                  )}
                  {coords.map(pt =>
                    s.anomalyMap.has(pt.at) ? (
                      <circle
                        key={`anom-${pt.at}`}
                        cx={pt.x}
                        cy={pt.y}
                        r={4.2}
                        fill="#ef4444"
                        stroke="var(--panel)"
                        strokeWidth={1.6}
                      />
                    ) : null,
                  )}
                </g>
              );
            })}

            {/* 悬浮十字准星与交点高光 */}
            {hoveredTime && (
              <g pointerEvents="none">
                <line x1={hoveredX} y1={padT} x2={hoveredX} y2={padT + plotH} className="ops-chart-crosshair" />
                {seriesMaps.map(s => {
                  const val = s.map.get(hoveredTime);
                  if (typeof val !== 'number') return null;
                  const cy = yOf(val);
                  const isAnom = s.anomalyMap.has(hoveredTime);
                  return (
                    <circle
                      key={`hover-${s.name}`}
                      cx={hoveredX}
                      cy={cy}
                      r={4.5}
                      fill={isAnom ? '#ef4444' : s.color}
                      stroke="var(--panel)"
                      strokeWidth={2}
                    />
                  );
                })}
              </g>
            )}
          </svg>

          {/* 跟随 Tooltip 浮窗 */}
          {hoveredTime && (
            <div
              className={`ops-chart-tooltip ${hoveredX > vbW * 0.6 ? 'is-left' : 'is-right'}`}
              style={{ left: `${(hoveredX / vbW) * 100}%` }}
            >
              <div className="ops-chart-tooltip-time mono">{formatFullTime(hoveredTime)}</div>
              {seriesMaps.map(s => {
                const val = s.map.get(hoveredTime);
                if (typeof val !== 'number') return null;
                const anomaly = s.anomalyMap.get(hoveredTime);
                return (
                  <div key={s.name} className="ops-chart-tooltip-row">
                    <i style={{ background: anomaly ? '#ef4444' : s.color }} />
                    <span>{s.name}</span>
                    <strong className="mono">{val.toFixed(val >= 100 ? 0 : 1)}</strong>
                    {anomaly && <em className="ops-chart-tooltip-anom">{anomaly.label}</em>}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 底部居中圆点图例（点击可显隐曲线） */}
      <div className="ops-metric-legend">
        {panel.series.map(s => {
          const isHidden = Boolean(hidden[s.name]);
          return (
            <button
              key={s.name}
              type="button"
              className={`ops-metric-legend-item ${isHidden ? 'is-off' : ''}`}
              onClick={() => setHidden(prev => ({ ...prev, [s.name]: !prev[s.name] }))}
            >
              <i style={{ background: s.color }} />
              <span>{s.name}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default function MetricMonitorPanel({
  siteId,
  siteName,
  onAskCopilot,
  compact = false,
}: {
  siteId?: string;
  siteName?: string;
  onAskCopilot?: (question: string) => void;
  compact?: boolean;
}) {
  const [range, setRange] = useState<RangeKey>('1h');
  const [data, setData] = useState<SiteMetricsSeriesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [expandedKey, setExpandedKey] = useState<'cpu' | 'memory' | 'latency' | 'disk' | null>(null);

  useEffect(() => {
    if (!siteId) {
      setData(null);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    const load = () =>
      api<SiteMetricsSeriesResponse>(
        `${MANAGED_API}/sites/${encodeURIComponent(siteId)}/metrics-series?range=${range}`,
        { signal: controller.signal },
      )
        .then(res => {
          if (!controller.signal.aborted) setData(res);
        })
        .catch(() => {
          if (!controller.signal.aborted) setData(null);
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    void load();
    const timer = window.setInterval(load, 15000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [siteId, range]);

  const sourceTag =
    data?.source === 'replay'
      ? { color: 'cyan', text: '实测回放样本' }
      : data?.source === 'demo'
        ? { color: 'blue', text: '演示采样曲线' }
        : { color: 'green', text: '实时采集' };

  const panelsOrder: ('cpu' | 'memory' | 'latency' | 'disk')[] = ['cpu', 'memory', 'latency', 'disk'];
  const expandedPanel = expandedKey && data ? data.panels[expandedKey] : null;

  return (
    <section className={`ops-cloud-monitor ${compact ? 'is-compact' : ''}`} aria-label="站点资源与探针监控图表">
      {/* 顶部控制栏：对标图 1 的分段时间窗 + 报警规则与快捷分析入口 */}
      <div className="ops-cloud-monitor-bar">
        <div className="ops-range-group" role="tablist" aria-label="监控时间范围">
          {RANGES.map(item => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={range === item.key}
              className={`ops-range-btn ${range === item.key ? 'is-active' : ''}`}
              onClick={() => setRange(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <Space wrap size={10} className="ops-cloud-monitor-links">
          {data && <Tag color={sourceTag.color} style={{ marginInlineEnd: 0 }}>{sourceTag.text}</Tag>}
          {siteId && (
            <>
              <Link to={`/alerts/rules?site=${encodeURIComponent(siteId)}`} className="ops-monitor-link">
                <BellOutlined /> 管理告警规则
              </Link>
              <Link to={`/observability/logs?site=${encodeURIComponent(siteId)}`} className="ops-monitor-link">
                <FileTextOutlined /> 查看脱敏日志
              </Link>
            </>
          )}
          {onAskCopilot && siteName && (
            <Button
              size="small"
              type="link"
              icon={<RobotOutlined />}
              style={{ paddingInline: 4 }}
              onClick={() =>
                onAskCopilot(
                  `请结合 ${siteName} 最近 ${RANGES.find(r => r.key === range)?.label || range} 的 CPU、内存、HTTP 探针延迟和磁盘趋势曲线，分析是否存在异常波动或潜在瓶颈。`,
                )
              }
            >
              AI 解读走势
            </Button>
          )}
        </Space>
      </div>

      {/* 2x2 等高折线面积图网格 */}
      {loading && !data ? (
        <div className="ops-metric-grid-2x2">
          {panelsOrder.map(key => (
            <div key={key} className="ops-metric-card">
              <Skeleton active paragraph={{ rows: 4 }} />
            </div>
          ))}
        </div>
      ) : data ? (
        <div className="ops-metric-grid-2x2">
          {panelsOrder.map(key => (
            <SingleMetricChart
              key={key}
              panel={data.panels[key]}
              range={range}
              height={compact ? 185 : 210}
              onExpand={() => setExpandedKey(key)}
            />
          ))}
        </div>
      ) : (
        <div className="ops-metric-card">
          <Empty description="暂无可展示的监控趋势数据" />
        </div>
      )}

      {/* 放大全屏看图弹窗 */}
      <Modal
        open={Boolean(expandedPanel)}
        title={expandedPanel ? `${siteName ? `${siteName} · ` : ''}${expandedPanel.title}监控详情` : ''}
        footer={null}
        width={880}
        destroyOnHidden
        onCancel={() => setExpandedKey(null)}
      >
        {expandedPanel && (
          <SingleMetricChart panel={expandedPanel} range={range} height={320} expanded />
        )}
      </Modal>
    </section>
  );
}
