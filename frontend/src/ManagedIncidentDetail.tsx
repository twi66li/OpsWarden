import { useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Empty, Form, Select, Skeleton, Space, Typography } from 'antd';
import { ArrowLeftOutlined, FileSearchOutlined, RobotOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { formatTime } from './api';
import { useControl } from './controlState';
import StatusTag, { SeverityTag } from './StatusTag';
import CaseThread, { type CaseHypothesis, type CaseThreadItem } from './ui/CaseThread';
import EvidenceMark from './ui/EvidenceMark';
import CitationRef from './ui/CitationRef';
import {
  MANAGED_ACTIONS,
  managedStateLabel,
  type ManagedContainer,
  type ManagedIncident,
  type ManagedTicket,
} from './managedTypes';

type TraceEntry = Record<string, unknown>;

type TimelineItem = {
  key: string;
  seq: number;
  kind: string;
  title: string;
  summary: string;
  at?: string;
  tone: 'err' | 'warn' | 'ok' | 'info';
  payload?: unknown;
};

const TRACE_META: Record<string, { title: string; tone: TimelineItem['tone'] }> = {
  precheck: { title: '状态核对（防漂移重检）', tone: 'info' },
  stale: { title: '防漂移拦截（状态变化）', tone: 'warn' },
  execution: { title: '白名单动作执行', tone: 'info' },
  retest: { title: '自动健康复测', tone: 'ok' },
  rollback: { title: '自动快照回滚', tone: 'warn' },
  interrupted: { title: '控制面中断', tone: 'err' },
  error: { title: '执行异常', tone: 'err' },
};

const DANGER_LINE_RE = /(502|503|504|error|oom|oomkilled|exitcode|exited|refused|timeout|failed|killed|critical)/i;

function formatDuration(openedAt?: string, resolvedAt?: string) {
  if (!openedAt) return '';
  const start = Date.parse(openedAt);
  if (!Number.isFinite(start)) return '';
  const end = resolvedAt ? Date.parse(resolvedAt) : Date.now();
  const mins = Math.max(1, Math.round((end - start) / 60000));
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`;
}

function summarizeTrace(entry: TraceEntry): string {
  const phase = String(entry.phase || 'event');
  if (typeof entry.message === 'string' && entry.message) return entry.message;
  if (phase === 'precheck') {
    const hash = typeof entry.state_hash === 'string' ? entry.state_hash.slice(0, 14) + '…' : '无';
    const probe = (entry.probe || {}) as Record<string, unknown>;
    return `重检探针 ${probe.status || probe.state || '未知'} · 指纹 ${hash}`;
  }
  if (phase === 'execution') {
    const snap = entry.snapshot_id ? `快照 ${String(entry.snapshot_id).slice(0, 12)}` : '无需快照';
    return `Node Agent 验签并完成动作执行（${snap}）`;
  }
  if (phase === 'retest') {
    const samples = Array.isArray(entry.samples) ? entry.samples : [];
    const statuses = samples
      .map(s => {
        const rec = s as Record<string, unknown>;
        return rec.status ? `HTTP ${rec.status}` : String(rec.state || '未知');
      })
      .join(' / ');
    const health = entry.health_probe as { status?: number } | undefined;
    const comparison = health ? ` · 对照 ${entry.health_path} HTTP ${health.status || '未知'}` : '';
    const version =
      typeof entry.image_verified === 'boolean'
        ? entry.image_verified
          ? ' · 稳定镜像已核对'
          : ' · 镜像未匹配'
        : '';
    return `${entry.path || ''} 双次复测：${statuses || '已完成'} · 容器${entry.containers_healthy ? '运行正常' : '未完全恢复'}${version}${comparison}`;
  }
  if (phase === 'rollback') {
    return entry.restored ? '复测未通过，已自动回滚至变更前快照' : '自动回滚未确认成功，请人工复核';
  }
  return `阶段 ${phase} 已记录`;
}

export default function ManagedIncidentDetail({
  incident,
  containers,
  readOnly,
  proposing,
  onBack,
  onDecide,
  onPropose,
  onAskAssistant,
}: {
  incident?: ManagedIncident;
  containers: ManagedContainer[];
  readOnly: boolean;
  proposing: boolean;
  onBack: () => void;
  onDecide: (ticket: ManagedTicket, approved: boolean) => Promise<void>;
  onPropose: (values: { action: string; target?: string }) => Promise<void>;
  onAskAssistant: () => void;
}) {
  const { modal } = App.useApp();
  const guard = useControl();
  const locked = readOnly || guard.global_readonly;
  const [proposalForm] = Form.useForm();
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});
  const ticket = incident?.ticket;
  const traces: TraceEntry[] = Array.isArray(ticket?.result?.trace) ? ticket.result.trace : [];

  const timeline = useMemo<TimelineItem[]>(() => {
    if (!incident) return [];
    const items: TimelineItem[] = [];
    let seq = 1;
    items.push({
      key: 'opened',
      seq: seq++,
      kind: 'incident_opened',
      title: '告警触发与异常定性',
      summary: `${incident.site_name} · ${incident.classification}（${incident.severity}）`,
      at: incident.opened_at,
      tone: 'err',
      payload: {
        incident_id: incident.id,
        site_id: incident.site_id,
        kind: incident.kind,
        severity: incident.severity,
        probe: incident.probe || null,
      },
    });
    if (incident.evidence?.length) {
      items.push({
        key: 'evidence',
        seq: seq++,
        kind: 'evidence_collected',
        title: '只读采集脱敏证据',
        summary: `已采集 ${incident.evidence.length} 段脱敏观测数据`,
        tone: 'info',
        payload: incident.evidence.map(e => ({
          id: e.id,
          label: e.label,
          source_kind: e.source_kind || 'readonly',
          lines: e.text.split(/\r?\n/).length,
        })),
      });
    }
    if (incident.report?.summary) {
      items.push({
        key: 'diagnosed',
        seq: seq++,
        kind: 'ai_diagnosis',
        title: '根因诊断结论',
        summary: incident.report.summary,
        tone: 'info',
        payload: incident.report,
      });
    }
    if (ticket) {
      items.push({
        key: 'ticket_created',
        seq: seq++,
        kind: 'approval_gate',
        title: '生成受控审批单',
        summary: `${MANAGED_ACTIONS[ticket.action] || ticket.action}${ticket.params.target ? ` (${ticket.params.target})` : ''}`,
        tone: ticket.status === 'pending' ? 'warn' : 'info',
        payload: {
          ticket_id: ticket.id,
          action: ticket.action,
          params: ticket.params,
          expected_state_hash: ticket.expected_state_hash,
          expires_at: ticket.expires_at,
        },
      });
      const decisionAt = (ticket.result as Record<string, unknown> | undefined)?.decision_at;
      if (ticket.decided_by || decisionAt) {
        const rejected = ticket.status === 'rejected';
        items.push({
          key: 'decision',
          seq: seq++,
          kind: rejected ? 'ticket_rejected' : 'ticket_approved',
          title: rejected ? '人工拒绝操作' : '人工批准执行',
          summary: rejected ? '已关闭自动处置并转入人工核查' : '已解除审批挂起，进入防漂移执行队列',
          at: typeof decisionAt === 'string' ? decisionAt : undefined,
          tone: rejected ? 'warn' : 'ok',
          payload: { decided_by: ticket.decided_by, decision_at: decisionAt, status: ticket.status },
        });
      }
      traces.forEach((entry, idx) => {
        const phase = String(entry.phase || 'trace');
        const meta = TRACE_META[phase] || { title: phase, tone: 'info' as const };
        const tone: TimelineItem['tone'] =
          phase === 'retest' && entry.containers_healthy === false ? 'warn' : meta.tone;
        items.push({
          key: `trace_${idx}_${phase}`,
          seq: seq++,
          kind: phase,
          title: meta.title,
          summary: summarizeTrace(entry),
          at: typeof entry.at === 'string' ? entry.at : undefined,
          tone,
          payload: entry,
        });
      });
    }
    return items;
  }, [incident, ticket, traces]);

  useEffect(() => {
    setExpandedKeys({});
  }, [incident?.id]);

  if (!incident) {
    return (
      <div className="page-stack">
        <Button type="text" icon={<ArrowLeftOutlined />} className="inc-back-btn" onClick={onBack}>
          返回告警列表
        </Button>
        <Skeleton active paragraph={{ rows: 6 }} />
      </div>
    );
  }

  const precheckTrace = traces.find(t => t.phase === 'precheck');
  const staleTrace = traces.find(t => t.phase === 'stale');
  const execTrace = traces.find(t => t.phase === 'execution');
  const retestTrace = traces.find(t => t.phase === 'retest');
  const rollbackTrace = traces.find(t => t.phase === 'rollback');
  const errorTrace = traces.find(t => t.phase === 'error' || t.phase === 'interrupted');

  // 构造左栏纵向案卷时间线（告警 → 取证 → 假设 → 结论 → 审批与复测）
  const proposalEvidence = ticket?.result?.proposal?.evidence || [];
  const rawHypotheses = (
    incident.report as
      | (typeof incident.report & {
          hypotheses?: Array<
            | string
            | { cause: string; supporting: unknown[]; contradicting: unknown[]; missing: string[] }
          >;
        })
      | undefined
  )?.hypotheses;
  const hypotheses: CaseHypothesis[] = (rawHypotheses || []).map(h => {
    if (typeof h === 'string') {
      const excludedMatch = h.match(/^(.*?)[（(]\s*(?:已排除|排除)(?:[：:]\s*([^）)]*))?[）)]\s*$/);
      if (excludedMatch) {
        return { text: excludedMatch[1].trim() || h, status: 'ruled_out', note: excludedMatch[2]?.trim() || undefined };
      }
      const confirmedMatch = h.match(/^(.*?)[（(]\s*(?:已证实|证实|成立|确认|高可能)(?:[：:]\s*([^）)]*))?[）)]\s*$/);
      if (confirmedMatch) {
        return { text: confirmedMatch[1].trim() || h, status: 'confirmed', note: confirmedMatch[2]?.trim() || undefined };
      }
      if (/已排除|排除[：:]/.test(h)) return { text: h, status: 'ruled_out' };
      return { text: h, status: 'pending' };
    }
    const status =
      h.contradicting.length > 0 && h.supporting.length === 0
        ? 'ruled_out'
        : h.supporting.length > 0 && h.contradicting.length === 0 && h.missing.length === 0
          ? 'confirmed'
          : 'pending';
    return {
      text: h.cause,
      status,
      note: h.missing.length ? `待补充：${h.missing[0]}` : undefined,
    };
  });

  const hasEvidence = Boolean(incident.evidence?.length);
  const hasReport = Boolean(incident.report?.summary);

  const threadItems: CaseThreadItem[] = [
    {
      key: 'alert',
      label: '告警',
      status: 'done',
      time: incident.opened_at ? formatTime(incident.opened_at) : undefined,
      summary: `${incident.site_name} · ${incident.classification}`,
    },
    {
      key: 'evidence',
      label: '取证',
      status: hasEvidence ? 'done' : 'pending',
      summary: hasEvidence
        ? `已采集 ${incident.evidence!.length} 份只读脱敏日志（${incident.evidence!.map(e => e.label).join('、')}）`
        : '等待采集现场日志与容器状态',
      detail:
        incident.investigation?.reads?.length ? (
          <ul className="inc-reads-list">
            {incident.investigation.reads.map((r, i) => (
              <li key={i}>
                <span className="mono inc-reads-time">{formatTime(r.at)}</span>
                <code className="mono inc-reads-tool">{r.tool}</code>
                <span>{r.message}</span>
                {r.excerpt && (
                  <div className="inc-reads-excerpt mono">
                    <EvidenceMark>{r.excerpt.slice(0, 180)}</EvidenceMark>
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : undefined,
    },
  ];

  if (hypotheses.length > 0) {
    threadItems.push({
      key: 'hypotheses',
      label: '假设',
      status: hypotheses.some(h => h.status === 'confirmed') ? 'done' : 'active',
      summary: `已评估 ${hypotheses.length} 项候选原因`,
      hypotheses,
    });
  }

  threadItems.push({
    key: 'conclusion',
    label: '结论',
    status: hasReport ? 'done' : 'active',
    summary:
      incident.report?.summary ||
      '系统已完成异常观测收敛，暂未生成文字结论，可结合下方现场证据或交给助手深入分析。',
    detail:
      proposalEvidence.length > 0 ? (
        <ul className="inc-quoted-evidence">
          {proposalEvidence.map((ev, idx) => {
            const refId = `E${idx + 1}`;
            return (
              <li key={`${ev.evidence_id}-${idx}`}>
                <EvidenceMark>{ev.quote}</EvidenceMark>{' '}
                <CitationRef id={ev.evidence_id || refId} label={refId} />
              </li>
            );
          })}
        </ul>
      ) : undefined,
  });

  const needsReview = ticket?.status === 'uncertain' || !!errorTrace;
  const verifyStatus: CaseThreadItem['status'] = needsReview
    ? 'failed'
    : incident.status === 'resolved' || ticket?.status === 'succeeded'
      ? 'done'
      : ticket?.status === 'failed'
        ? 'failed'
        : ticket && ['pending', 'queued', 'running', 'awaiting_metric'].includes(ticket.status)
          ? 'active'
          : 'pending';

  function verifySummary() {
    if (needsReview) return String(errorTrace?.message || '执行结果未确认，请人工核对现场');
    if (incident?.status === 'resolved' || ticket?.status === 'succeeded') {
      const at = incident?.resolved_at;
      return `${ticket?.status === 'succeeded' ? '处置复测通过' : '监控已恢复'}${at ? ' · ' + formatTime(at) : ''}`;
    }
    if (!ticket) return '尚未发起自动处置';
    if (ticket.status === 'awaiting_metric') return '动作已执行，等待原告警指标窗口复测。';
    if (staleTrace) return String(staleTrace.message || '现场状态指纹已变化，已中止执行');
    if (rollbackTrace) return summarizeTrace(rollbackTrace);
    if (retestTrace) return summarizeTrace(retestTrace);
    const action = MANAGED_ACTIONS[ticket.action] || ticket.action;
    if (execTrace && ticket.status === 'running') return `已执行 ${action}，等待双次外部复测`;
    if (ticket.status === 'pending') return `等待审批：${action}${ticket.params.target ? `（${ticket.params.target}）` : ''}`;
    return managedStateLabel(ticket.status);
  }

  threadItems.push({
    key: 'retest',
    label: '复测',
    status: verifyStatus,
    time: incident.resolved_at ? formatTime(incident.resolved_at) : undefined,
    summary: verifySummary(),
  });

  const durationText = formatDuration(incident.opened_at, incident.resolved_at || undefined);
  const approvalTone = !ticket
    ? 'muted'
    : ticket.status === 'succeeded'
      ? 'ok'
      : ticket.status === 'failed' || ticket.status === 'uncertain' || ticket.action === 'rollback_container'
        ? 'err'
        : ticket.status === 'rejected' || ticket.status === 'expired'
          ? 'muted'
          : 'warn';

  const commandPreview = ticket
    ? ticket.params.target
      ? `${ticket.action} --target ${ticket.params.target}`
      : ticket.action
    : '';

  return (
    <div className="inc-detail">
      {/* 顶部导航行 */}
      <div className="inc-topbar">
        <Button type="text" size="small" icon={<ArrowLeftOutlined />} className="inc-back-btn" onClick={onBack}>
          返回告警列表
        </Button>
        <div className="inc-topbar-actions">
          {incident.related_threads?.[0] && (
            <Link className="inc-text-link" to={'/aiops/chat/' + incident.related_threads[0]}>
              关联对话
            </Link>
          )}
          {incident.case_id && (
            <Link className="inc-text-link" to={`/issues/${incident.case_id}`}>
              <FileSearchOutlined aria-hidden="true" /> 诊断报告
            </Link>
          )}
          <Button size="small" type="primary" ghost icon={<RobotOutlined />} onClick={onAskAssistant}>
            交给助手分析
          </Button>
        </div>
      </div>

      {/* 告警头部：h2 宋体 + SeverityTag + StatusTag + 元信息 */}
      <header className="inc-header">
        <div className="inc-title-row">
          <h2 className="inc-title">
            {incident.site_name} · {incident.classification}
          </h2>
          <div className="inc-badges">
            <SeverityTag value={incident.severity} />
            <StatusTag status={incident.status} label={managedStateLabel(incident.status)} />
            {incident.demo && <StatusTag status="info" label="演示数据" />}
            {incident.email_sent && <StatusTag status="info" label="已发邮件通知" />}
          </div>
        </div>
        <div className="inc-meta">
          <span>站点：{incident.site_name}</span>
          {incident.opened_at && <span className="mono">首次发生：{formatTime(incident.opened_at)}</span>}
          {durationText && (
            <span className="mono">
              {incident.status === 'resolved' ? `历时 ${durationText}` : `已持续 ${durationText}`}
            </span>
          )}
          <span className="mono" title={incident.id}>
            编号 {incident.demo ? incident.id.replace(/^visitor-demo-/, '').replace(/-incident$/, '').toUpperCase() : incident.id.slice(0, 12)}
          </span>
        </div>
      </header>

      {/* 窄屏置顶待审批提示条：让移动端首屏即可看到待审批动作并直接操作或跳转详情 */}
      {ticket?.status === 'pending' && (
        <div className="inc-mobile-approval-bar" role="region" aria-label="快捷审批入口">
          <div className="inc-mobile-approval-copy">
            <strong>待审批：{MANAGED_ACTIONS[ticket.action] || ticket.action}</strong>
            {ticket.params.target && <code className="mono">{ticket.params.target}</code>}
          </div>
          <div className="inc-mobile-approval-actions">
            <Button
              type="primary"
              size="small"
              disabled={locked}
              onClick={() =>
                modal.confirm({
                  title: '批准执行此操作？',
                  content: '执行前系统会重新核对故障和现场版本指纹，若已人工修改将自动拦截。',
                  okText: '批准执行',
                  onOk: () => onDecide(ticket, true),
                })
              }
            >
              批准执行
            </Button>
            <a className="inc-mobile-approval-jump" href="#inc-approval-card">
              查看详情
            </a>
          </div>
        </div>
      )}

      {/* 主体两栏：左 8/12 案卷主线 + 诊断说明 + 脱敏证据；右 4/12 审批卡片 + 紧凑轨迹 */}
      <div className="inc-grid">
        <div className="inc-main">
          {/* 案卷纵向时间线 */}
          <section className="inc-section" aria-label="案卷排查时间线">
            <h3 className="inc-sec-title">排查脉络</h3>
            <CaseThread items={threadItems} size="full" />
          </section>

          {/* 补充核对与恢复说明（仅在存在补充信息时显示，避免与上方排查脉络重复） */}
          {(incident.memory_below_since ||
            incident.status === 'resolved' ||
            incident.investigation?.reason === 'diagnosis_stalled' ||
            incident.investigation?.status === 'running' ||
            incident.investigation?.status === 'failed' ||
            (!ticket && ['answered', 'completed'].includes(incident.investigation?.status || '')) ||
            (!ticket && !!incident.report?.missing_info?.length)) && (
            <section className="inc-section" aria-label="补充说明与核对要点">
              <h3 className="inc-sec-title">
                {incident.status === 'resolved'
                  ? incident.metric === 'mem_pct'
                    ? '内存水位已回落'
                    : '恢复确认'
                  : '补充核对要点'}
              </h3>
              {incident.memory_below_since && (
                <p className="inc-note-text">
                  {formatTime(incident.memory_below_since)} 起，内存样本低于恢复阈值。
                  {incident.status === 'resolved'
                    ? '已跨过规则观察窗口，内存泄漏的根因仍需结合应用数据核对。'
                    : '正在等待后续采样确认。'}
                </p>
              )}
              {incident.status === 'resolved' && incident.case_id && (
                <Link className="inc-text-link" to={'/issues/' + incident.case_id}>
                  前往问题记录继续复盘 →
                </Link>
              )}
              {incident.investigation && (
                <div className="inc-investigation-status">
                  {incident.investigation.reason === 'diagnosis_stalled' && (
                    <p className="inc-note-text">研判连续三分钟无进展，已停止；已取得的证据见下方。</p>
                  )}
                  {incident.investigation.status === 'running' && (
                    <p className="inc-note-text">后台正在继续调查，离开此页面不会中断。</p>
                  )}
                  {incident.investigation.status === 'failed' && (
                    <p className="inc-note-text">本次后台调查未能完成，请核对下方现场证据。</p>
                  )}
                  {!ticket && ['answered', 'completed'].includes(incident.investigation.status) && (
                    <p className="inc-note-text">本次调查未生成可执行的自动修复提案，建议按结论人工核查。</p>
                  )}
                  {!ticket && !!incident.report?.missing_info?.length && (
                    <p className="inc-note-text">
                      <strong>还需核对：</strong>
                      {incident.report.missing_info.join('；')}
                    </p>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 现场脱敏证据：只读沙箱隔离，高亮关键日志行 */}
          <section className="inc-section" aria-label="现场脱敏证据">
            <div className="inc-sec-head">
              <h3 className="inc-sec-title">现场脱敏证据</h3>
              <span className="inc-sandbox-tag mono">只读隔离 · 出口已脱敏</span>
            </div>
            {incident.evidence?.length ? (
              <div className="inc-evidence-stack">
                {incident.evidence.map(item => {
                  const lines = item.text.split(/\r?\n/);
                  return (
                    <div key={item.id} className="inc-sandbox" data-evidence-id={item.id}>
                      <div className="inc-sandbox-head">
                        <strong>{item.label}</strong>
                        <span className="mono inc-sandbox-meta">{lines.length} 行</span>
                      </div>
                      <div className="inc-sandbox-code mono">
                        {lines.map((line, i) => {
                          const hit = DANGER_LINE_RE.test(line);
                          return (
                            <div key={i} className={`inc-sandbox-line${hit ? ' is-hit' : ''}`}>
                              <span className="inc-sandbox-ln">{i + 1}</span>
                              <span className="inc-sandbox-text">
                                {hit ? <EvidenceMark>{line || ' '}</EvidenceMark> : line || ' '}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该告警暂无附带日志证据切片" />
            )}
          </section>
        </div>

        {/* 右栏 4/12：审批卡片 + 紧凑执行记录 */}
        <aside className="inc-side" id="inc-approval-card">
          {ticket ? (
            <section className={`approval-card is-${approvalTone}`} aria-label="修复审批与防漂移控制">
              <div className="approval-card-head">
                <div className="approval-card-title-group">
                  <strong className="approval-card-title">操作审批</strong>
                  <StatusTag
                    status={ticket.status === 'succeeded' ? 'healthy' : ticket.status}
                    label={managedStateLabel(ticket.status)}
                  />
                </div>
              </div>

              {ticket.result?.proposal && (
                <div className="inc-proposal-summary">
                  <p className="approval-card-reason">
                    <strong>依据：</strong>
                    {ticket.result.proposal.reason}
                  </p>
                  <p className="approval-card-reason">
                    <strong>影响：</strong>
                    {ticket.action === 'rollback_container'
                      ? '将重建目标容器并切回稳定镜像'
                      : '将重新启动目标容器'}
                    ，期间请求可能短暂中断。
                  </p>
                  <p className="approval-card-reason">
                    <strong>复测：</strong>外部访问 <code className="mono">{ticket.result.proposal.path}</code>{' '}
                    并核验容器状态。
                  </p>
                </div>
              )}

              <div className="approval-card-cmd">
                <code className="mono">{commandPreview}</code>
              </div>

              <dl className="inc-approval-kv">
                <div>
                  <dt>操作动作</dt>
                  <dd>{MANAGED_ACTIONS[ticket.action] || ticket.action}</dd>
                </div>
                <div>
                  <dt>执行目标</dt>
                  <dd className="mono">
                    {ticket.params.target || (ticket.params.use_previous ? '恢复上一版 Nginx 配置' : '站点级动作')}
                  </dd>
                </div>
                <div>
                  <dt>审批人</dt>
                  <dd>{ticket.decided_by || (ticket.status === 'pending' ? '等待确认' : '—')}</dd>
                </div>
                <div>
                  <dt>有效期至</dt>
                  <dd className="mono">{ticket.expires_at ? formatTime(ticket.expires_at) : '—'}</dd>
                </div>
              </dl>

              {incident.metric && (
                <p className="inc-approval-cond">
                  复测条件：{incident.metric} · {incident.check_path || '原规则指标窗口'}
                </p>
              )}

              <details className="inc-hash-fold">
                <summary>核对审批时的状态指纹</summary>
                <Typography.Text code copyable className="inc-hash-text mono">
                  {ticket.expected_state_hash}
                </Typography.Text>
              </details>

              {ticket.status === 'pending' && (
                <div className="inc-approval-actions">
                  {guard.global_readonly && (
                    <div className="approval-card-locked">全局只读已开启，远程变更暂时锁定。</div>
                  )}
                  <Space wrap size={8}>
                    <Button
                      type="primary"
                      size="small"
                      disabled={locked}
                      onClick={() =>
                        modal.confirm({
                          title: '批准执行此操作？',
                          content: '执行前系统会重新核对故障和现场版本指纹，若已人工修改将自动拦截。',
                          okText: '批准执行',
                          onOk: () => onDecide(ticket, true),
                        })
                      }
                    >
                      批准执行
                    </Button>
                    <Button size="small" disabled={readOnly} onClick={() => void onDecide(ticket, false)}>
                      拒绝
                    </Button>
                  </Space>
                  <span className="inc-approval-hint">批准后签发单次短期令牌并下发执行</span>
                </div>
              )}

              {ticket.status === 'stale' && (
                <Alert
                  type="warning"
                  showIcon
                  title="现场状态已变化，已中止写操作"
                  description={
                    <div className="mono inc-drift-box">
                      <div>预期指纹：{ticket.expected_state_hash}</div>
                      {typeof precheckTrace?.state_hash === 'string' && (
                        <div>当前指纹：{precheckTrace.state_hash}</div>
                      )}
                    </div>
                  }
                />
              )}
            </section>
          ) : (
            ['application', 'rule'].includes(incident.kind ?? '') &&
            incident.status === 'open' && (
              <section className="approval-card is-muted" aria-label="手动发起审批">
                <strong className="approval-card-title">手动发起白名单操作</strong>
                <Form
                  form={proposalForm}
                  disabled={locked}
                  layout="vertical"
                  initialValues={{ action: 'restart_container' }}
                  onFinish={values => void onPropose(values)}
                >
                  <Form.Item name="action" label="白名单动作" rules={[{ required: true }]}>
                    <Select
                      options={Object.entries(MANAGED_ACTIONS).map(([value, label]) => ({
                        value,
                        label: `${label} (${value})`,
                      }))}
                    />
                  </Form.Item>
                  <Form.Item noStyle shouldUpdate={(a, b) => a.action !== b.action}>
                    {({ getFieldValue }) => {
                      const act = getFieldValue('action');
                      if (act !== 'restart_container' && act !== 'rollback_container') return null;
                      return (
                        <Form.Item name="target" label="目标容器" rules={[{ required: true, message: '请选择目标容器' }]}>
                          <Select
                            placeholder="选择目标容器"
                            options={containers.map(c => ({ value: c.name, label: `${c.name} (${c.status})` }))}
                          />
                        </Form.Item>
                      );
                    }}
                  </Form.Item>
                  <Button type="primary" size="small" htmlType="submit" loading={proposing}>
                    生成审批单
                  </Button>
                </Form>
              </section>
            )
          )}

          {/* 紧凑执行记录列表（非卡片墙） */}
          <section className="inc-trace-sec" aria-label="执行与观测记录">
            <div className="inc-sec-head">
              <h3 className="inc-sec-title">执行记录</h3>
              <span className="mono inc-sandbox-meta">{timeline.length} 条</span>
            </div>
            <ul className="inc-trace-list">
              {timeline.map(ev => {
                const isOpen = !!expandedKeys[ev.key];
                return (
                  <li key={ev.key} className="inc-trace-item">
                    <button
                      type="button"
                      className={`inc-trace-row${isOpen ? ' is-open' : ''}`}
                      aria-expanded={isOpen}
                      onClick={() => setExpandedKeys(prev => ({ ...prev, [ev.key]: !prev[ev.key] }))}
                    >
                      <span className={`inc-trace-dot is-${ev.tone}`} aria-hidden="true" />
                      <div className="inc-trace-content">
                        <div className="inc-trace-head">
                          <span className="inc-trace-title">{ev.title}</span>
                          {ev.at && <time className="inc-trace-time mono">{formatTime(ev.at)}</time>}
                        </div>
                        <div className="inc-trace-summary">{ev.summary}</div>
                      </div>
                    </button>
                    {isOpen && ev.payload !== undefined && (
                      <pre className="inc-trace-json mono">{JSON.stringify(ev.payload, null, 2)}</pre>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        </aside>
      </div>
    </div>
  );
}
