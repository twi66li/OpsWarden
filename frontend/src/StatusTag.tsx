import { caseStates } from './supportTypes';

export type StatusTone = 'ok' | 'warn' | 'err' | 'info' | 'closed';

const STATUS_TONES: Record<string, StatusTone> = {
  // 正常
  healthy: 'ok',
  normal: 'ok',
  ok: 'ok',
  online: 'ok',
  completed: 'ok',
  resolved: 'ok',
  succeeded: 'ok',
  recovered: 'ok',
  // 警告或待处理
  warn: 'warn',
  warning: 'warn',
  degraded: 'warn',
  needs_information: 'warn',
  awaiting_results: 'warn',
  sample_recovered: 'warn',
  cancel_requested: 'warn',
  pending: 'warn',
  awaiting_approval: 'warn',
  awaiting_metric: 'warn',
  needs_review: 'warn',
  stale: 'warn',
  // 故障
  err: 'err',
  error: 'err',
  failed: 'err',
  interrupted: 'err',
  abnormal: 'err',
  offline: 'err',
  rolled_back: 'err',
  // 排查中或其他中性状态
  info: 'info',
  investigating: 'info',
  evidence_submitted: 'info',
  running: 'info',
  open: 'info',
  queued: 'info',
  // 已结案 / 归档 / 已停止
  user_resolved: 'closed',
  closed: 'closed',
  archived: 'closed',
  cancelled: 'closed',
};

const STATUS_LABELS: Record<string, string> = {
  ...caseStates,
  healthy: '正常',
  normal: '正常',
  warn: '警告',
  warning: '警告',
  degraded: '响应变慢',
  err: '故障',
  error: '故障',
  abnormal: '故障',
  failed: '执行失败',
  interrupted: '执行被中断',
  running: '正在调查',
  open: '排查中',
  awaiting_approval: '待审批',
  awaiting_metric: '待复测',
  needs_review: '待人工核查',
  queued: '已批准，等待执行',
  resolved: '已恢复',
  succeeded: '复测通过',
  stale: '现场已变化',
  rolled_back: '已回滚',
  cancel_requested: '正在停止',
  cancelled: '已停止',
  completed: '调查完成',
  pending: '等待审批',
  closed: '已结案',
  archived: '已归档',
};

export default function StatusTag({
  status,
  label,
  tone,
}: {
  status: string;
  label?: string;
  tone?: StatusTone;
}) {
  const resolvedTone: StatusTone = tone || STATUS_TONES[status] || 'info';
  const text = label || STATUS_LABELS[status] || status;
  return (
    <span className={`status-tag is-${resolvedTone}`}>
      <i className="status-tag-dot" aria-hidden="true" />
      <span>{text}</span>
    </span>
  );
}

export function SeverityTag({ value }: { value?: string }) {
  const tone: StatusTone =
    value === 'P0' || value === 'P1'
      ? 'err'
      : value === 'P2'
        ? 'warn'
        : value === 'P3'
          ? 'info'
          : 'closed';
  return (
    <span className={`status-tag is-severity is-${tone}`}>
      <i className="status-tag-dot" aria-hidden="true" />
      <span>{value || '未设置'}</span>
    </span>
  );
}
