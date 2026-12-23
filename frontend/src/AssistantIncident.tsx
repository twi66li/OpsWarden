import { useEffect, useRef, useState } from 'react';
import { App, Button, Space } from 'antd';
import { Link } from 'react-router-dom';
import { api, post } from './api';
import { useControl } from './controlState';
import { RunbookButton } from './IncidentWorkflow';
import StatusTag from './StatusTag';
import { MANAGED_ACTIONS, approvalNotice, managedStateLabel, type ManagedIncident, type ManagedTicket } from './managedTypes';

export default function AssistantIncident({ id, siteId, readOnly }: { id: string; siteId: string; readOnly: boolean }) {
  const { modal, message } = App.useApp();
  const readonlyGuard = useControl().global_readonly;
  const [incident, setIncident] = useState<ManagedIncident>();
  const activeIncident = useRef<{ id: string; revision: number; writing: boolean } | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const current = { id, revision: 0, writing: false };
    activeIncident.current = current;
    const controller = new AbortController();
    let timer: number | undefined;
    const refresh = async () => {
      const revision = current.revision;
      try {
        if (current.writing) return;
        const result = await api<ManagedIncident>(`/api/managed/incidents/${id}`, { signal: controller.signal });
        if (controller.signal.aborted || revision !== current.revision) return;
        setIncident(result);
        setError('');
      } catch (err) {
        if (!controller.signal.aborted && revision === current.revision) setError((err as Error).message);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 5000);
      }
    };
    setIncident(undefined);
    void refresh();
    return () => {
      activeIncident.current = null;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [id]);

  const ticket = incident?.ticket;

  async function decide(approved: boolean) {
    const current = activeIncident.current;
    if (!ticket || !current || current.writing || current.id !== id || incident?.id !== id) return;
    current.writing = true;
    current.revision++;
    try {
      const result = await post<ManagedTicket>(`/api/managed/approvals/${ticket.id}/decision`, { approved });
      if (activeIncident.current !== current) return;
      setIncident(previous => previous?.id === id && previous.ticket?.id === ticket.id
        ? { ...previous, ticket: result } : previous);
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
      message.open(approvalNotice(result.status));
    } catch (err) {
      if (activeIncident.current === current) message.error((err as Error).message);
    } finally {
      current.writing = false;
    }
  }

  if (error) return <p role="alert">{error}</p>;
  if (!incident || incident.id !== id || incident.site_id !== siteId) return null;
  const locked = readOnly || !!incident.demo;
  const tone =
    ticket?.status === 'succeeded' ? 'ok' : ticket?.status === 'failed' ? 'err' : ticket ? 'warn' : 'muted';

  return (
    <section className={`approval-card is-${tone}`} aria-label="关联告警与审批">
      <div className="approval-card-head">
        <div className="approval-card-title-group">
          <strong className="approval-card-title">{incident.site_name}</strong>
          {ticket && (
            <StatusTag
              status={ticket.status === 'succeeded' ? 'healthy' : ticket.status}
              label={managedStateLabel(ticket.status)}
            />
          )}
        </div>
        <Link className="approval-card-link" to={`/managed?incident=${id}`}>
          告警详情
        </Link>
      </div>

      <p className="approval-card-reason">{incident.report?.summary || incident.classification}</p>

      {ticket && (
        <>
          <div className="approval-card-cmd">
            <code className="mono">{MANAGED_ACTIONS[ticket.action] || ticket.action}</code>
            <span className="approval-card-hash mono" title={ticket.expected_state_hash}>
              指纹 {ticket.expected_state_hash.slice(0, 14)}…
            </span>
          </div>
          {ticket.status === 'pending' && (
            <div className="approval-card-body">
              {readonlyGuard ? (
                <div className="approval-card-locked">
                  <span>全局只读已开启，远程变更暂时锁定。</span>
                  {!locked && (
                    <Button size="small" onClick={() => void decide(false)}>
                      拒绝
                    </Button>
                  )}
                </div>
              ) : (
                <Space wrap size={8}>
                  <Button
                    size="small"
                    type="primary"
                    disabled={locked}
                    onClick={() =>
                      modal.confirm({
                        title: '批准执行此操作？',
                        content: [incident.site_name, MANAGED_ACTIONS[ticket.action] || ticket.action, ticket.params.target]
                          .filter(Boolean).join(' · '),
                        okText: '批准执行',
                        onOk: () => decide(true),
                      })
                    }
                  >
                    批准执行
                  </Button>
                  <Button size="small" disabled={locked} onClick={() => void decide(false)}>
                    拒绝
                  </Button>
                </Space>
              )}
            </div>
          )}
          {!!ticket.result?.trace?.length && (
            <details className="approval-card-trace">
              <summary>查看复测与回滚轨迹（{ticket.result.trace.length} 步）</summary>
              <pre className="mono">{JSON.stringify(ticket.result.trace, null, 2)}</pre>
            </details>
          )}
        </>
      )}

      {incident.status === 'resolved' && (
        <div className="approval-card-body">
          <RunbookButton id={id} readOnly={locked} sop />
        </div>
      )}
    </section>
  );
}
