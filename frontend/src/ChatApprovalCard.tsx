import { useEffect, useState } from 'react';
import { App, Button, Space, Spin } from 'antd';
import { CheckCircleOutlined, CloseOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { api, post } from './api';
import { useControl } from './controlState';
import { RunbookButton } from './IncidentWorkflow';
import { MANAGED_ACTIONS, managedStateLabel, type ManagedIncident, type ManagedTicket } from './managedTypes';
import type { ChatApprovalTicket } from './types';

function headerCopy(status: string, action: string, target?: string) {
  const targetSuffix = target ? ` (${target})` : '';
  if (status === 'pending') return `LangGraph interrupt 挂起 · ${action}${targetSuffix}`;
  if (status === 'queued' || status === 'running') return `受控自愈执行中 · ${action}${targetSuffix}`;
  if (status === 'succeeded') return `受控自愈执行成功 · ${action}${targetSuffix}`;
  if (status === 'stale') return `Pre-check 状态漂移拦截 · ${action}${targetSuffix}`;
  if (status === 'rolled_back') return `复测未通过已自动回滚 · ${action}${targetSuffix}`;
  if (status === 'rejected') return `已人工拒绝 · ${action}${targetSuffix}`;
  return `${managedStateLabel(status)} · ${action}${targetSuffix}`;
}

export default function ChatApprovalCard({
  initial,
  readOnly = false,
}: {
  initial: ChatApprovalTicket;
  readOnly?: boolean;
}) {
  const { message } = App.useApp();
  const readonlyGuard = Boolean(useControl().global_readonly);
  const [ticket, setTicket] = useState<ChatApprovalTicket>(initial);
  const [incidentStatus, setIncidentStatus] = useState<string>(initial.status === 'succeeded' ? 'resolved' : 'awaiting_approval');
  const [submitting, setSubmitting] = useState(false);

  const inFlight = ticket.status === 'queued' || ticket.status === 'running';

  useEffect(() => {
    setTicket(initial);
  }, [initial.id]);

  useEffect(() => {
    const controller = new AbortController();
    const pull = () => {
      void api<ManagedIncident>(`/api/managed/incidents/${encodeURIComponent(initial.incident_id)}`, {
        signal: controller.signal,
      })
        .then(inc => {
          if (controller.signal.aborted) return;
          setIncidentStatus(inc.status);
          if (inc.ticket) {
            setTicket(prev => ({
              ...prev,
              ...inc.ticket,
              site_name: inc.site_name || prev.site_name,
            }));
          }
        })
        .catch(() => {});
    };
    pull();
    const timer = inFlight ? window.setInterval(pull, 1500) : undefined;
    return () => {
      controller.abort();
      if (timer) window.clearInterval(timer);
    };
  }, [initial.incident_id, inFlight]);

  async function decide(approved: boolean) {
    setSubmitting(true);
    try {
      const updated = await post<ManagedTicket>(`/api/managed/approvals/${encodeURIComponent(ticket.id)}/decision`, {
        approved,
      });
      setTicket(prev => ({ ...prev, ...updated }));
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
      message.success(approved ? '已同意，正在经 Node Agent 执行与复测…' : '已拒绝该操作工单');
    } catch (err) {
      message.error((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  const target = typeof ticket.params?.target === 'string' ? ticket.params.target : undefined;
  const actionLabel = MANAGED_ACTIONS[ticket.action] || ticket.action;
  const trace = ticket.result?.trace || [];
  const tone =
    ticket.status === 'succeeded'
      ? 'ok'
      : ticket.status === 'stale' || ticket.status === 'rolled_back' || ticket.status === 'blocked'
        ? 'warn'
        : ticket.status === 'failed' || ticket.status === 'uncertain'
          ? 'err'
          : ticket.status === 'rejected' || ticket.status === 'expired'
            ? 'muted'
            : 'pending';

  return (
    <section className={`ops-chat-approval is-${tone}`} aria-label="受控自愈审批工单">
      <div className="ops-chat-approval-head">
        <span className="ops-chat-approval-title">
          {headerCopy(ticket.status, ticket.action, target)}
          <em>{actionLabel}</em>
        </span>
        <code className="ops-chat-approval-hash mono" title={ticket.expected_state_hash}>
          {ticket.expected_state_hash.slice(0, 22)}…
        </code>
      </div>

      {ticket.reason && <div className="ops-chat-approval-reason">{ticket.reason}</div>}

      <div className="ops-chat-approval-body">
        {ticket.status === 'pending' && (
          readonlyGuard ? (
            <div className="ops-chat-approval-locked">
              <span>🛡️ 全局只读急停模式已开启，写操作按钮已硬锁定。</span>
              {!readOnly && (
                <Button size="small" loading={submitting} onClick={() => void decide(false)}>
                  拒绝
                </Button>
              )}
            </div>
          ) : (
            <div className="ops-chat-approval-actions">
              <Space wrap size={8}>
                <Button
                  size="small"
                  type="primary"
                  className="ops-approve-exec-btn"
                  icon={<CheckCircleOutlined />}
                  disabled={readOnly}
                  loading={submitting}
                  onClick={() => void decide(true)}
                >
                  同意并执行自愈
                </Button>
                <Button
                  size="small"
                  icon={<CloseOutlined />}
                  disabled={readOnly}
                  loading={submitting}
                  onClick={() => void decide(false)}
                >
                  拒绝
                </Button>
              </Space>
              <Link className="ops-chat-approval-link" to={`/managed?incident=${encodeURIComponent(ticket.incident_id)}`}>
                工单详情
              </Link>
            </div>
          )
        )}

        {inFlight && (
          <div className="ops-chat-approval-running">
            <Spin size="small" />
            <span>正在经 WSS 隧道执行 Pre-check 防漂移重检、Node Agent 写前快照与健康复测…</span>
          </div>
        )}

        {ticket.status === 'succeeded' && (
          <div className="ops-chat-approval-outcome is-ok">
            <span>✓ 已完成 Pre-check + HMAC 验签 + Node Agent 执行与健康复测</span>
            <Space size={8} wrap>
              {incidentStatus === 'resolved' && <RunbookButton id={ticket.incident_id} readOnly={readOnly} sop />}
              <Link className="ops-chat-approval-link" to={`/managed?incident=${encodeURIComponent(ticket.incident_id)}`}>
                详情
              </Link>
            </Space>
          </div>
        )}

        {ticket.status === 'stale' && (
          <div className="ops-chat-approval-outcome is-warn">
            <span><SafetyCertificateOutlined /> 检测到现场状态 Hash 已变化，已触发防漂移安全拦截。</span>
            <Link className="ops-chat-approval-link" to={`/managed?incident=${encodeURIComponent(ticket.incident_id)}`}>
              查看现场
            </Link>
          </div>
        )}

        {['rolled_back', 'failed', 'blocked', 'rejected', 'expired', 'uncertain'].includes(ticket.status) && (
          <div className="ops-chat-approval-outcome">
            <span>当前状态：{managedStateLabel(ticket.status)}</span>
            <Link className="ops-chat-approval-link" to={`/managed?incident=${encodeURIComponent(ticket.incident_id)}`}>
              查看轨迹
            </Link>
          </div>
        )}
      </div>

      {trace.length > 0 && (
        <details className="ops-chat-approval-trace">
          <summary>查看 Pre-check / 执行 / 复测轨迹（{trace.length} 步）</summary>
          <pre className="mono">{JSON.stringify(trace, null, 2)}</pre>
        </details>
      )}
    </section>
  );
}
