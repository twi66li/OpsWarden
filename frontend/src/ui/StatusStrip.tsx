import { Tooltip } from 'antd';
import StatusTag, { type StatusTone } from '../StatusTag';
import type { ProbePoint } from '../types';

export type StripTone = 'ok' | 'warn' | 'err' | 'empty';

export interface StatusStripSlot {
  tone: StripTone;
  label?: string;
  uptime?: number;
  avgMs?: number;
  tooltip?: string;
}

const SLOT_COUNT = 24;

function formatHourRange(iso?: string): string {
  if (!iso) return '近期时段';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  const end = new Date(d.getTime() + 3_600_000);
  return `${pad(d.getHours())}:00～${pad(end.getHours())}:00`;
}

// 复用现有探针点数组生成最近 24 格状态条数据（不新增接口）
export function probesToStripSlots(points: ProbePoint[]): StatusStripSlot[] {
  return points.slice(-SLOT_COUNT).map(point => {
    const tone: StripTone =
      point.state === 'abnormal' || point.timed_out
        ? 'err'
        : point.state === 'normal'
          ? typeof point.elapsed_ms === 'number' && point.elapsed_ms >= 1200
            ? 'warn'
            : 'ok'
          : 'empty';
    const label = formatHourRange(point.collected_at);
    const uptime = tone === 'err' ? 0 : tone === 'empty' ? undefined : 100;
    const avgMs = typeof point.elapsed_ms === 'number' ? Math.round(point.elapsed_ms) : undefined;
    return { tone, label, uptime, avgMs };
  });
}

function buildTooltip(slot: StatusStripSlot): string {
  if (slot.tooltip) return slot.tooltip;
  if (slot.tone === 'empty') return '暂无巡检数据';
  const parts = [slot.label || '采样时段'];
  if (typeof slot.uptime === 'number') parts.push(`可用率 ${slot.uptime.toFixed(1)}%`);
  if (typeof slot.avgMs === 'number') parts.push(`平均 ${slot.avgMs}ms`);
  return parts.join(' · ');
}

// 24 格站点状态条：不足 24 格时左侧以 --rule 补齐；每格悬停显示时段与可用率
export default function StatusStrip({
  slots,
  name,
  status,
  statusLabel,
  statusTone,
  selected,
  onSelect,
  ariaLabel,
  className,
}: {
  slots: StatusStripSlot[];
  name?: string;
  status?: string;
  statusLabel?: string;
  statusTone?: StatusTone;
  selected?: boolean;
  onSelect?: () => void;
  ariaLabel?: string;
  className?: string;
}) {
  const recent = slots.slice(-SLOT_COUNT);
  const padCount = Math.max(0, SLOT_COUNT - recent.length);
  const padded: StatusStripSlot[] = [
    ...Array.from({ length: padCount }, () => ({ tone: 'empty' as const })),
    ...recent,
  ];
  const hasAnyData = recent.some(slot => slot.tone !== 'empty');

  const bars = (
    <span className="status-strip-bars" role="img" aria-label={ariaLabel || (name ? `${name}最近 24 小时状态` : '最近 24 小时状态')}>
      {padded.map((slot, idx) => (
        <Tooltip key={idx} title={buildTooltip(slot)} mouseEnterDelay={0.08}>
          <span className={`status-strip-cell is-${slot.tone}`} />
        </Tooltip>
      ))}
    </span>
  );

  if (!name && !status) {
    return (
      <span className={`status-strip-inline ${className || ''}`.trim()}>
        {bars}
        {!hasAnyData && <span className="status-strip-empty">暂无巡检数据</span>}
      </span>
    );
  }

  return (
    <div className={`status-strip-row ${selected ? 'is-selected' : ''} ${className || ''}`.trim()}>
      {name && (
        onSelect ? (
          <button type="button" className="status-strip-name is-clickable" onClick={onSelect}>
            {name}
          </button>
        ) : (
          <span className="status-strip-name">{name}</span>
        )
      )}
      {bars}
      {!hasAnyData ? (
        <span className="status-strip-empty">暂无巡检数据</span>
      ) : (
        status && <StatusTag status={status} label={statusLabel} tone={statusTone} />
      )}
    </div>
  );
}
