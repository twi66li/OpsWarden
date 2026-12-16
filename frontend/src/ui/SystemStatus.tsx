import { useState } from 'react';
import { Button, Popover } from 'antd';
import { formatTime } from '../api';
import type { ControlState } from '../controlState';
import type { StatusTone } from '../StatusTag';

// 顶栏单一系统状态入口 + 浮层：收敛 Agent、知识库、依赖服务、只读急停与能力状态
export default function SystemStatus({
  healthy,
  control,
  canWrite,
  onToggleGuard,
  onOpenCapabilities,
  defaultOpen = false,
}: {
  healthy: boolean | null;
  control: ControlState;
  canWrite: boolean;
  onToggleGuard: () => void;
  onOpenCapabilities: () => void;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  const activeAlerts = control.active_alerts ?? 0;
  const pendingApprovals = control.pending_approvals ?? 0;
  const issueCount = activeAlerts + pendingApprovals;

  let tone: StatusTone = 'ok';
  let summaryText = '运行正常';
  if (healthy === false || control.unavailable) {
    tone = 'err';
    summaryText = '服务连接异常';
  } else if (healthy === null) {
    tone = 'info';
    summaryText = '正在连接…';
  } else if (control.global_readonly) {
    tone = 'warn';
    summaryText = '全局只读已开启';
  } else if (issueCount > 0) {
    tone = activeAlerts > 0 ? 'err' : 'warn';
    summaryText = [activeAlerts && `${activeAlerts} 条活跃告警`, pendingApprovals && `${pendingApprovals} 条待审批`]
      .filter(Boolean).join(' · ');
  }

  const agentSummary = `Agent 在线 ${control.online ?? '—'}/${control.total ?? '—'}${control.demo_agents ? '（演示数据）' : ''}`;
  const heartbeatText = control.last_heartbeat_at ? formatTime(control.last_heartbeat_at) : '暂无心跳记录';
  const kbCountText = control.kb_doc_count !== undefined ? `知识库 ${control.kb_doc_count} 篇` : '知识库同步中';
  const kbVersionText = control.kb_version ? `版本指纹 ${control.kb_version}` : '暂无版本指纹';
  const depStateLabel = healthy === false ? '异常' : healthy ? '就绪' : '连接中';
  const isLocked = Boolean(control.global_readonly);

  const content = (
    <div className="sys-status-panel">
      <div className="sys-status-item">
        <div className="sys-status-row">
          <span className="sys-status-k">探针节点</span>
          <strong className="sys-status-v">{agentSummary}</strong>
        </div>
        <div className="sys-status-sub">最近心跳：{heartbeatText}</div>
      </div>

      <div className="sys-status-item">
        <div className="sys-status-row">
          <span className="sys-status-k">排障资料</span>
          <strong className="sys-status-v">{kbCountText}</strong>
        </div>
        <div className="sys-status-sub mono">{kbVersionText}</div>
      </div>

      <div className="sys-status-item">
        <div className="sys-status-row">
          <span className="sys-status-k">依赖服务</span>
          <span className={`sys-status-dep is-${healthy === false ? 'err' : healthy ? 'ok' : 'info'}`}>{depStateLabel}</span>
        </div>
        <div className="sys-status-sub">根据服务就绪检查显示，缓存和索引运行模式见能力状态。</div>
      </div>

      {canWrite && (
        <div className="sys-status-item sys-status-guard">
          <div className="sys-status-row">
            <div>
              <div className="sys-status-k">自动处置</div>
              <div className="sys-status-sub">
                {isLocked ? '已锁定远程变更与自愈审批' : '运行中'}
              </div>
            </div>
            {/* 保留 role=button + aria-label + aria-pressed，兼容现有 e2e 与无障碍规范 */}
            <button
              type="button"
              className={`sys-guard-toggle ${isLocked ? 'is-locked' : ''}`}
              aria-label="全局只读急停"
              aria-pressed={isLocked}
              disabled={control.global_readonly === undefined}
              onClick={onToggleGuard}
            >
              <span className="sys-guard-track" aria-hidden="true">
                <span className="sys-guard-thumb" />
              </span>
              <span>{isLocked ? '解除只读' : '急停'}</span>
            </button>
          </div>
        </div>
      )}

      <div className="sys-status-foot">
        <Button
          type="link"
          size="small"
          className="sys-status-cap-link"
          onClick={() => {
            setOpen(false);
            onOpenCapabilities();
          }}
        >
          查看能力状态
        </Button>
      </div>
    </div>
  );

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      classNames={{ root: 'sys-status-popover' }}
      content={content}
    >
      <button
        type="button"
        className={`sys-status-trigger is-${tone}`}
        aria-label={`系统状态：${summaryText}`}
        aria-expanded={open}
      >
        <i className="sys-status-dot" aria-hidden="true" />
        <span className="sys-status-text">{summaryText}</span>
      </button>
    </Popover>
  );
}
