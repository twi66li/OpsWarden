import { useEffect, useState } from 'react';
import { Alert, App, Button, Empty, Input, Modal, Space } from 'antd';
import { Link } from 'react-router-dom';
import { api, formatTime, post } from './api';
import { useAssistant } from './assistantContext';
import StatusTag from './StatusTag';
import type { IncidentSnapshot, ManagedIncident } from './managedTypes';

const phases: Record<string, string> = {
  initial: '首次告警',
  analysis: '研判更新',
  recovery: '恢复通知',
  outcome: '处置结果',
};
const states: Record<string, string> = {
  pending: '待发送',
  sending: '发送中',
  sent: 'SMTP 已接收',
  retry: '等待重试',
  failed: '发送失败',
  skipped: '未配置',
  unknown: '送达待核实',
};
const retryable = ['failed', 'skipped', 'unknown'];
const sources: Record<string, string> = {
  nginx_access: 'Nginx 访问日志',
  nginx_error: 'Nginx 错误日志',
  application: '应用日志',
};

function HttpEvidence({ scope }: { scope: NonNullable<IncidentSnapshot['http_evidence']> }) {
  return (
    <div className="inc-snapshot-body">
      <div className="inc-snapshot-meta mono">
        告警窗口 {formatTime(scope.window.from)} 至 {formatTime(scope.window.until)} · {scope.path || '路由未确认'}
      </div>
      {scope.instance ? (
        <div className="inc-snapshot-meta mono" title={`${scope.instance.instance_id} · ${scope.instance.image_id}`}>
          {scope.instance.name} · 实例 {scope.instance.instance_id.slice(0, 12)} · 镜像{' '}
          {scope.instance.image_id.replace('sha256:', '').slice(0, 12)}
        </div>
      ) : (
        <div className="inc-snapshot-meta">实例未确认</div>
      )}
      <div className="inc-snapshot-rows">
        {([
          ['gateway', '网关统计'],
          ['application', '应用日志'],
          ['containers', '容器状态'],
        ] as const).map(([key, label]) => {
          const row = scope[key];
          return (
            <div className="inc-snapshot-row" key={key}>
              <strong>{label}</strong>
              <span className="mono">{row.samples} 条</span>
              <span className="muted">
                {row.from && row.until ? `${formatTime(row.from)} 至 ${formatTime(row.until)}` : '无可用时间覆盖'}
              </span>
              {row.gaps.length > 0 && <div className="inc-snapshot-gap">{row.gaps.join('；')}</div>}
            </div>
          );
        })}
      </div>
      {scope.gateway.status_codes && Object.keys(scope.gateway.status_codes).length > 0 && (
        <div className="inc-snapshot-codes mono">
          {Object.entries(scope.gateway.status_codes)
            .map(([code, count]) => `HTTP ${code} ${count} 次`)
            .join(' · ')}
          {scope.gateway.p95_ms != null && ` · P95 ${scope.gateway.p95_ms} ms（${scope.gateway.latency_samples} 条样本）`}
        </div>
      )}
    </div>
  );
}

export function RunbookButton({ id, readOnly, sop = false }: { id: string; readOnly: boolean; sop?: boolean }) {
  const { message } = App.useApp();
  const [draft, setDraft] = useState<{ title: string; markdown: string }>();
  const [busy, setBusy] = useState('');
  const [published, setPublished] = useState(false);
  const root = `/api/managed/incidents/${id}/runbook`;

  async function editDraft() {
    setBusy('draft');
    try {
      setDraft(await api(root));
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setBusy('');
    }
  }

  async function publish() {
    if (!draft) return;
    setBusy('publish');
    try {
      await post(root, draft);
      setDraft(undefined);
      setPublished(true);
      message.success('手册版本已提交入库并绑定本站点');
      window.dispatchEvent(new Event('opspilot:workspace-changed'));
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setBusy('');
    }
  }

  return (
    <>
      <Button size="small" disabled={readOnly} loading={busy === 'draft'} onClick={() => void editDraft()}>
        {sop ? '生成 SOP 并入库' : '生成 Runbook 草稿'}
      </Button>
      {published && <Link to="/knowledge?tab=private">查看入库进度</Link>}
      <Modal
        title="编辑 Runbook 草稿"
        open={!!draft}
        onCancel={() => setDraft(undefined)}
        onOk={() => void publish()}
        okText="确认发布"
        confirmLoading={busy === 'publish'}
        okButtonProps={{ disabled: readOnly || !draft?.title.trim() || !draft?.markdown.trim() }}
      >
        {draft && (
          <div className="page-stack">
            <label>
              手册标题
              <Input
                aria-label="手册标题"
                value={draft.title}
                maxLength={200}
                onChange={event => setDraft({ ...draft, title: event.target.value })}
              />
            </label>
            <label>
              Markdown 正文
              <Input.TextArea
                aria-label="手册正文"
                rows={10}
                maxLength={16000}
                value={draft.markdown}
                onChange={event => setDraft({ ...draft, markdown: event.target.value })}
              />
            </label>
          </div>
        )}
      </Modal>
    </>
  );
}

export default function IncidentWorkflow({ incident, readOnly }: { incident: ManagedIncident; readOnly: boolean }) {
  const { message, modal } = App.useApp();
  const { open } = useAssistant();
  const [loadedSnapshot, setSnapshot] = useState<IncidentSnapshot>();
  const snapshot = loadedSnapshot?.incident_id === incident.id ? loadedSnapshot : undefined;
  const [snapshotError, setSnapshotError] = useState('');
  const [busy, setBusy] = useState('');
  const root = `/api/managed/incidents/${incident.id}`;
  const link = `site=${encodeURIComponent(incident.site_id)}&incident=${encodeURIComponent(incident.id)}`;

  useEffect(() => {
    if (!incident.snapshot_available) return;
    const controller = new AbortController();
    void api<IncidentSnapshot>(root + '/snapshot', { signal: controller.signal })
      .then(setSnapshot)
      .catch(error => {
        if (!controller.signal.aborted) setSnapshotError(error.message);
      });
    return () => controller.abort();
  }, [root, incident.snapshot_available]);

  async function resend(phase: string) {
    setBusy(phase);
    try {
      await post(root + `/notifications/${phase}/retry`);
      message.success('已加入通知队列');
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="inc-workflow">
      <section className="inc-section" aria-label="故障证据快照">
        <div className="inc-sec-head">
          <h3 className="inc-sec-title">故障证据快照</h3>
          {snapshot && (
            <Space wrap size={10}>
              <Link className="inc-text-link" to={`/events?${link}`}>
                查看同窗事件
              </Link>
              <Button
                size="small"
                onClick={() =>
                  open({
                    siteId: incident.site_id,
                    incidentId: incident.id,
                    snapshotId: incident.id,
                    question: '请根据本次故障快照说明可确认的异常、证据缺口和下一步检查。',
                  })
                }
              >
                用快照提问
              </Button>
            </Space>
          )}
        </div>
        {snapshotError && <Alert type="error" title={snapshotError} />}
        {!snapshot ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无已固化证据" />
        ) : (
          <div className="inc-snapshot-body">
            {snapshot.http_evidence ? (
              <HttpEvidence scope={snapshot.http_evidence} />
            ) : (
              <div className="inc-snapshot-meta mono">
                {formatTime(snapshot.from)} 至 {formatTime(snapshot.until)} ·{' '}
                {snapshot.probes.length ? `${snapshot.probes.length} 条探针样本` : '缺少探针样本'}
              </div>
            )}
            {snapshot.rule && (
              <div className="inc-snapshot-rule">
                <strong>{(snapshot.rule.path || '主机') + ' · 规则命中'}：</strong>
                <span>
                  {(snapshot.http_evidence ? '触发时汇总 ' : '实测 ') +
                    (snapshot.rule.value ?? '—') +
                    ' · ' +
                    snapshot.rule.samples +
                    ' 条样本'}
                </span>
              </div>
            )}
            {!!snapshot.logs.length && (
              <ul className="inc-snapshot-logs">
                {snapshot.logs.map(log => (
                  <li key={log.source}>
                    <Link to={`/observability/logs?${link}&source=${encodeURIComponent(log.source)}`}>
                      {sources[log.source] ?? log.source}
                    </Link>
                    <span className="mono muted">
                      {log.lines.length} 行{!snapshot.http_evidence && log.reason ? ` · ${log.reason}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      <section className="inc-section" aria-label="告警通知记录">
        <h3 className="inc-sec-title">告警通知记录</h3>
        {!incident.notices?.length ? (
          <p className="muted">{incident.email_sent ? '旧记录已发送邮件' : '暂无通知记录'}</p>
        ) : (
          <ul className="inc-notice-list">
            {incident.notices.map(row => (
              <li className="inc-notice-row" key={row.phase}>
                <strong className="inc-notice-phase">
                  {phases[row.phase.replace(/^webhook_/, '')] || row.phase}
                  {row.phase.startsWith('webhook_') ? ' · Webhook' : ''}
                </strong>
                <StatusTag
                  status={row.status === 'sent' ? 'healthy' : row.status === 'failed' ? 'err' : 'muted'}
                  label={
                    row.phase.startsWith('webhook_') && row.status === 'sent'
                      ? 'Webhook 已接收'
                      : states[row.status] || row.status
                  }
                />
                <span className="muted mono inc-notice-meta">
                  {formatTime(row.updated_at)} · {row.attempts} 次{row.error ? ` · ${row.error}` : ''}
                </span>
                {!readOnly && retryable.includes(row.status) && (
                  <Button
                    size="small"
                    loading={busy === row.phase}
                    onClick={() => {
                      if (row.status === 'unknown') {
                        modal.confirm({
                          title: '重新发送这条通知？',
                          content: '请先核对接收箱。重复发送可能产生两封邮件。',
                          onOk: () => resend(row.phase),
                        });
                      } else {
                        void resend(row.phase);
                      }
                    }}
                  >
                    重试通知
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {incident.status === 'resolved' && (
        <section className="inc-section" aria-label="复盘手册">
          <div className="inc-sec-head">
            <h3 className="inc-sec-title">复盘手册</h3>
            <Space wrap size={10}>
              <Link className="inc-text-link" to="/knowledge?tab=private">
                查看私人手册
              </Link>
              <RunbookButton id={incident.id} readOnly={readOnly} />
            </Space>
          </div>
        </section>
      )}
    </div>
  );
}
