import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Collapse, Descriptions, Drawer, Empty, Input, Popconfirm, Space } from 'antd';
import { api, formatTime, post } from './api';
import { Link, Navigate } from 'react-router-dom';
import StatusTag from './StatusTag';
import type { PreflightResult, Run } from './types';

type Detail = {
  kind: string;
  record: Record<string, unknown>;
  run: Run | null;
  preflight?: PreflightResult | null;
  impact: string;
  verification_scope: string;
};

const statusNames: Record<string, string> = {
  pending: '待审批',
  approved: '已批准',
  rejected: '已拒绝',
  cancelled: '已取消',
  running: '执行中',
  succeeded: '样本验证通过',
  failed: '执行或验证失败',
  interrupted: '执行中断，需核对',
  open: '待跟进',
  resolved: '已解决',
};

const preflightLabels: Record<string, string> = { pass: '通过', warn: '提示', fail: '阻断' };

export default function OperationDetail({
  id,
  close,
  changed,
  readOnly = false,
  sandbox = false,
}: {
  id: string;
  close: () => void;
  changed: () => void;
  readOnly?: boolean;
  sandbox?: boolean;
}) {
  const { message } = App.useApp();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError('');
    try {
      setDetail(await api<Detail>('/api/maintenance/operations/' + id));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [id]);

  useEffect(() => {
    setDetail(null);
    void load();
  }, [load]);

  async function decide(approved: boolean) {
    if (!detail) return;
    setBusy(true);
    try {
      await post(
        detail.kind === 'remediation' ? `/api/remediations/${id}/decide` : `/api/agent/approvals/${id}/decide`,
        { approved, comment },
      );
      await load();
      changed();
      message.success('审批决定已保存');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const r = detail?.record;
  const result = detail?.run?.data.result;
  const pf = detail?.preflight;
  const blockedByPreflight = !!pf && !pf.passed;

  if (detail?.kind === 'remediation' && !sandbox) {
    return <Navigate to={'/demo/repairs/' + encodeURIComponent(id)} replace />;
  }
  if (detail && detail.kind !== 'remediation' && sandbox) {
    return <Navigate to={'/operations/' + encodeURIComponent(id)} replace />;
  }

  return (
    <Drawer open title="审批、证据与执行详情" size="large" onClose={close}>
      {error && <Alert type="error" title={error} />}
      {!detail && !error && <Empty description="正在读取详情" />}
      {detail && r && (
        <div className="page-stack work-drawer">
          <div className="work-drawer-status">
            <StatusTag status={String(r.status)} label={statusNames[String(r.status)] || String(r.status)} />
          </div>

          <Descriptions
            column={1}
            size="small"
            items={[
              {
                key: 'action',
                label: '申请动作',
                children:
                  detail.kind === 'remediation'
                    ? '关闭演练故障注入'
                    : detail.kind === 'ticket_approval'
                      ? '创建跟进工单'
                      : '查看跟进工单',
              },
              { key: 'requester', label: '申请人', children: String(r.requested_by || r.created_by || '未记录') },
              {
                key: 'time',
                label: '申请时间',
                children: <span className="mono">{r.created_at ? formatTime(String(r.created_at)) : '未记录'}</span>,
              },
              { key: 'approver', label: '处理人', children: String(r.decided_by || r.approver || '待处理') },
            ]}
          />

          <Alert type="warning" title="影响范围" description={detail.impact} />

          {pf && (
            <section className="work-drawer-sec" aria-label="变更前预检">
              <div className="work-drawer-sec-head">
                <h4>变更前预检（Preflight）</h4>
                <StatusTag status={pf.passed ? 'ok' : 'err'} label={pf.summary} />
              </div>
              <div className="work-preflight-list">
                {pf.checks.map(item => (
                  <div key={item.key} className="work-preflight-item">
                    <StatusTag
                      status={item.status === 'pass' ? 'ok' : item.status === 'warn' ? 'warn' : 'err'}
                      label={preflightLabels[item.status] || item.status}
                    />
                    <strong>{item.label}：</strong>
                    <span>{item.detail}</span>
                  </div>
                ))}
                <small className="work-rollback-hint">回滚与恢复说明：{pf.rollback_hint}</small>
              </div>
            </section>
          )}

          <section className="work-drawer-sec" aria-label="问题与申请理由">
            <div className="work-drawer-sec-head">
              <h4>问题与申请理由</h4>
            </div>
            <p>{String(r.reason || r.description || (r.ticket_draft as Record<string, unknown>)?.description || '见调查结论')}</p>
            {readOnly && r.session_id ? (
              <Link to={(detail.kind === 'remediation' ? '/demo/sandbox/' : '/issues/') + String(r.session_id)}>
                {detail.kind === 'remediation' ? '返回沙箱回放' : '查看关联问题'}
              </Link>
            ) : (
              <div className="message-body">{result?.answer || '没有关联的调查回答，请核对原始记录。'}</div>
            )}
          </section>

          {readOnly && !!r.ticket_draft && (
            <section className="work-drawer-sec" aria-label="变更范围与验收">
              <div className="work-drawer-sec-head">
                <h4>变更范围与验收</h4>
              </div>
              <Descriptions
                size="small"
                column={1}
                items={(
                  [
                    ['impact', '影响范围'],
                    ['change_window', '变更窗口'],
                    ['rollback', '回退方案'],
                    ['acceptance', '验收条件'],
                  ] as const
                )
                  .filter(([key]) => !!(r.ticket_draft as Record<string, unknown>)[key])
                  .map(([key, label]) => ({
                    key,
                    label,
                    children: String((r.ticket_draft as Record<string, unknown>)[key]),
                  }))}
              />
            </section>
          )}

          <section className="work-drawer-sec" aria-label="执行与验证">
            <div className="work-drawer-sec-head">
              <h4>执行与验证</h4>
            </div>
            <p>{detail.verification_scope}</p>
            <p className="work-meta-note">{String(r.comment || r.decision_comment || '尚无审批意见')}</p>
            {(!readOnly || detail.kind === 'remediation') && (
              <Collapse
                items={[
                  {
                    key: 'verification',
                    label: '执行前后请求证据',
                    children: <pre className="mono-pre">{JSON.stringify(r.result || {}, null, 2)}</pre>,
                  },
                  ...(!readOnly
                    ? [
                        {
                          key: 'citations',
                          label: '调查引用资料',
                          children: <pre className="mono-pre">{JSON.stringify(result?.hits || [], null, 2)}</pre>,
                        },
                      ]
                    : []),
                ]}
              />
            )}
          </section>

          <section className="work-drawer-sec" aria-label="处理记录">
            <div className="work-drawer-sec-head">
              <h4>处理记录</h4>
            </div>
            <ul className="work-timeline">
              <li>
                <span className="work-tl-time mono">{r.created_at ? formatTime(String(r.created_at)) : '—'}</span>
                <span>提交申请</span>
              </li>
              {!!r.decided_at && (
                <li>
                  <span className="work-tl-time mono">{formatTime(String(r.decided_at))}</span>
                  <span>
                    {String(r.decided_by || r.approver || '')} · {statusNames[String(r.status)] || String(r.status)}
                  </span>
                </li>
              )}
            </ul>
          </section>

          {!readOnly && r.status === 'pending' && detail.kind !== 'ticket' && (
            <section className="work-drawer-sec work-approval-box" aria-label="审批操作">
              <div className="work-drawer-sec-head">
                <h4>审批操作</h4>
              </div>
              <Input.TextArea
                aria-label="本次审批意见"
                value={comment}
                onChange={e => setComment(e.target.value)}
                maxLength={600}
                placeholder="核对证据、影响和风险后填写审批意见"
              />
              <Space>
                <Popconfirm
                  title={detail.kind === 'remediation' ? '确认执行固定测试恢复动作？' : '确认创建跟进工单？'}
                  description={detail.impact}
                  onConfirm={() => decide(true)}
                  okText="确认批准"
                  cancelText="取消"
                  disabled={blockedByPreflight}
                >
                  <Button type="primary" loading={busy} disabled={blockedByPreflight}>
                    {detail.kind === 'remediation' ? '批准并执行' : '批准创建工单'}
                  </Button>
                </Popconfirm>
                <Button disabled={busy} onClick={() => decide(false)}>
                  拒绝
                </Button>
              </Space>
              {blockedByPreflight && <Alert type="error" title="预检未通过，已阻断批准" description={pf?.summary} />}
            </section>
          )}
        </div>
      )}
    </Drawer>
  );
}
