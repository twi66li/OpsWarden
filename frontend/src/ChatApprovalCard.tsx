import { useEffect, useState } from 'react';
import { App, Button, Space, Spin } from 'antd';
import { Link } from 'react-router-dom';
import { api, post } from './api';
import { useControl } from './controlState';
import { RunbookButton } from './IncidentWorkflow';
import StatusTag from './StatusTag';
import { MANAGED_ACTIONS, approvalNotice, managedStateLabel, type ManagedIncident, type ManagedTicket } from './managedTypes';
import type { ChatApprovalTicket } from './types';

function approvalTitle(status: string, actionLabel: string, target?: string) {
  const targetText = target ? ` · ${target}` : '';
  if (status === 'pending') return `待审批：${actionLabel}${targetText}`;
  if (status === 'queued' || status === 'running') return `执行中：${actionLabel}${targetText}`;
  if (status === 'succeeded') return `已完成：${actionLabel}${targetText}`;
  if (status === 'stale') return `状态已变化（已拦截）：${actionLabel}${targetText}`;
  if (status === 'rolled_back') return `复测未通过已回滚：${actionLabel}${targetText}`;
  if (status === 'rejected') return `已拒绝：${actionLabel}${targetText}`;
  return `${managedStateLabel(status)}：${actionLabel}${targetText}`;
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
  const [incidentStatus, setIncidentStatus] = useState<string>(
    initial.status === 'succeeded' ? 'resolved' : 'awaiting_approval',
  );
  const [submitting, setSubmitting] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [refresh, setRefresh] = useState(0);

  const inFlight = ticket.status === 'queued' || ticket.status === 'running';
  const awaitingMetric = ticket.status === 'awaiting_metric';

  useEffect(() => {
    setTicket(initial);
  }, [initial.id]);

  useEffect(() => {
    if (submitting || (!inFlight && !awaitingMetric && ticket.status !== 'pending')) return;
    const controller = new AbortController();
    let status = ticket.status;
    let timer: number | undefined;
    let failures = 0;
    const pull = async () => {
      try {
        const inc = await api<ManagedIncident>(`/api/managed/incidents/${encodeURIComponent(initial.incident_id)}`, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        failures = 0;
        setRefreshError(false);
        setIncidentStatus(inc.status);
        if (inc.ticket?.id === initial.id) {
          status = inc.ticket.status;
          setTicket(prev => ({ ...prev, ...inc.ticket, site_name: inc.site_name || prev.site_name }));
        }
      } catch {
        if (controller.signal.aborted) return;
        if (++failures >= 2 || status === 'pending') setRefreshError(true);
      }
      // 上次请求结束后再调度，避免慢响应覆盖更新的复测结果。
      if (status === 'awaiting_metric') timer = window.setTimeout(pull, 10000);
      else if (status === 'queued' || status === 'running') timer = window.setTimeout(pull, 1500);
    };
    void pull();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [initial.id, initial.incident_id, submitting, refresh]);

  async function decide(approved: boolean) {
    setSubmitting(true);
    try {
      const updated = await post<ManagedTicket>(`/api/managed/approvals/${encodeURIComponent(ticket.id)}/decision`, {
        approved,
      });
      setTicket(prev => ({ ...prev, ...updated }));
      setRefreshError(false);
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
      message.open(approvalNotice(updated.status));
    } catch (err) {
      message.error((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  const target = typeof ticket.params?.target === 'string' ? ticket.params.target : undefined;
  const actionLabel = MANAGED_ACTIONS[ticket.action] || ticket.action;
  const trace = ticket.result?.trace || [];
  const riskTone =
    ticket.status === 'succeeded'
      ? 'ok'
      : ticket.status === 'failed' || ticket.status === 'uncertain' || ticket.action === 'rollback_container'
        ? 'err'
        : ticket.status === 'rejected' || ticket.status === 'expired'
          ? 'muted'
          : 'warn';

  const commandPreview = target ? `${ticket.action} --target ${target}` : ticket.action;

  return (
    <section className={`approval-card is-${riskTone}`} aria-label="受控自愈审批工单">
      <div className="approval-card-head">
        <div className="approval-card-title-group">
          <strong className="approval-card-title">{approvalTitle(ticket.status, actionLabel, target)}</strong>
          <StatusTag
            status={ticket.status === 'succeeded' ? 'healthy' : ticket.status === 'pending' ? 'pending' : ticket.status}
            label={managedStateLabel(ticket.status)}
          />
        </div>
        <Link className="approval-card-link" to={`/managed?incident=${encodeURIComponent(ticket.incident_id)}`}>
          查看告警
        </Link>
      </div>

      {ticket.reason && <p className="approval-card-reason">{ticket.reason}</p>}

      <div className="approval-card-cmd">
        <code className="mono">{commandPreview}</code>
        <span className="approval-card-hash mono" title={`现场状态指纹：${ticket.expected_state_hash}`}>
          指纹 {ticket.expected_state_hash.slice(0, 14)}…
        </span>
      </div>

      <div className="approval-card-body">
        {refreshError && (
          <div role="alert">
            工单状态更新失败，当前显示上次结果。
            <Button size="small" onClick={() => setRefresh(value => value + 1)}>重新刷新</Button>
          </div>
        )}
        {ticket.status === 'pending' &&
          (readonlyGuard ? (
            <div className="approval-card-locked">
              <span>全局只读已开启，远程变更暂时锁定。</span>
              {!readOnly && (
                <Button size="small" loading={submitting} onClick={() => void decide(false)}>
                  拒绝
                </Button>
              )}
            </div>
          ) : (
            <Space wrap size={8}>
              <Button
                size="small"
                type="primary"
                disabled={readOnly}
                loading={submitting}
                onClick={() => void decide(true)}
              >
                批准执行
              </Button>
              <Button size="small" disabled={readOnly} loading={submitting} onClick={() => void decide(false)}>
                拒绝
              </Button>
            </Space>
          ))}

        {inFlight && (
          <div className="approval-card-running">
            <Spin size="small" />
            <span>正在核对现场状态、执行操作并复测…</span>
          </div>
        )}

        {awaitingMetric && <div className="approval-card-running">动作已执行，等待原告警指标窗口复测。</div>}
        {ticket.status === 'uncertain' && <div className="approval-card-outcome is-warn">执行结果未确认，请人工核对现场。</div>}

        {ticket.status === 'succeeded' && (
          <div className="approval-card-outcome is-ok">
            <span>已完成状态核对、安全执行与复测。</span>
            {incidentStatus === 'resolved' && <RunbookButton id={ticket.incident_id} readOnly={readOnly} sop />}
          </div>
        )}

        {ticket.status === 'stale' && (
          <div className="approval-card-outcome is-warn">
            <span>现场状态已发生变化，已自动拦截避免误操作。</span>
          </div>
        )}

        {['rolled_back', 'failed', 'blocked', 'rejected', 'expired'].includes(ticket.status) && (
          <div className="approval-card-outcome">
            <span>当前状态：{managedStateLabel(ticket.status)}</span>
          </div>
        )}
      </div>

      {trace.length > 0 && (
        <details className="approval-card-trace">
          <summary>执行与复测轨迹（{trace.length} 步）</summary>
          <pre className="mono">{JSON.stringify(trace, null, 2)}</pre>
        </details>
      )}
    </section>
  );
}
