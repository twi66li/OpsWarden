import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Empty,
  Form,
  Select,
  Space,
  Tag,
  Typography,
} from 'antd';
import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  CodeOutlined,
  ExclamationCircleOutlined,
  FileSearchOutlined,
  LoadingOutlined,
  MailOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { formatTime } from './api';
import { useControl } from './controlState';
import {
  MANAGED_ACTIONS,
  managedStateColor,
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
  precheck: { title: 'Pre-check 防漂移重检', tone: 'info' },
  stale: { title: '防漂移拦截（状态变化）', tone: 'warn' },
  execution: { title: '白名单动作执行', tone: 'info' },
  retest: { title: '自动健康复测', tone: 'ok' },
  rollback: { title: '自动快照回滚', tone: 'warn' },
  interrupted: { title: '控制面中断', tone: 'err' },
  error: { title: '执行异常', tone: 'err' },
};

const DANGER_LINE_RE = /(502|503|504|error|oom|oomkilled|exitcode|exited|refused|timeout|failed|killed|critical)/i;

function summarizeTrace(entry: TraceEntry): string {
  const phase = String(entry.phase || 'event');
  if (typeof entry.message === 'string' && entry.message) return entry.message;
  if (phase === 'precheck') {
    const hash = typeof entry.state_hash === 'string' ? entry.state_hash.slice(0, 18) + '…' : '无';
    const probe = (entry.probe || {}) as Record<string, unknown>;
    return `重检探针 ${probe.status || probe.state || '未知'} · 当前 Hash ${hash}`;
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
    const health = entry.health_probe as {status?:number}|undefined;
    const comparison = health ? ` · 对照 ${entry.health_path} HTTP ${health.status || '未知'}` : '';
    const version = typeof entry.image_verified === 'boolean' ? (entry.image_verified ? ' · 稳定镜像已核对' : ' · 镜像未匹配') : '';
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
      title: '双通道异常定性',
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
        summary: `已采集 ${incident.evidence.length} 段受控脱敏观测数据`,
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
        title: 'AI 根因诊断结论',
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
        title: '生成受控自愈审批单',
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
          title: rejected ? '人工拒绝自愈方案' : '人工批准执行自愈',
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
    const last = timeline[timeline.length - 1];
    if (last) {
      setExpandedKeys(prev => (Object.keys(prev).length ? prev : { [last.key]: true }));
    }
  }, [timeline]);

  if (!incident) {
    return (
      <div className="page-stack">
        <Button icon={<ArrowLeftOutlined />} style={{ width: 'fit-content' }} onClick={onBack}>
          返回告警列表
        </Button>
        <Card loading />
      </div>
    );
  }

  // 5 步自愈闭环状态推导
  const hasEvidence = Boolean(incident.evidence?.length);
  const hasReport = Boolean(incident.report?.summary);
  const approvalState = !ticket
    ? incident.status === 'resolved'
      ? 'done'
      : 'idle'
    : ticket.status === 'pending'
      ? 'active'
      : ticket.status === 'rejected' || ticket.status === 'expired'
        ? 'warn'
        : 'done';
  const executionState = !ticket
    ? incident.status === 'resolved'
      ? 'done'
      : 'idle'
    : ticket.status === 'queued' || ticket.status === 'running' || ticket.status === 'awaiting_metric'
      ? 'active'
      : ticket.status === 'succeeded'
        ? 'done'
        : ticket.status === 'stale' || ticket.status === 'rolled_back'
          ? 'warn'
          : ticket.status === 'failed' || ticket.status === 'uncertain'
            ? 'err'
            : 'idle';

  const pipelineSteps = [
    { num: '1', label: '双通道定性', sub: incident.severity, state: 'done' },
    { num: '2', label: '证据脱敏采集', sub: hasEvidence ? `${incident.evidence!.length} 段证据` : '等待采集', state: hasEvidence ? 'done' : 'idle' },
    { num: '3', label: 'AI 根因诊断', sub: hasReport ? '已生成报告' : '分析中', state: hasReport ? 'done' : 'active' },
    {
      num: '4',
      label: '人工审批闸门',
      sub: !ticket
        ? '未发起提案'
        : approvalState === 'done'
          ? '已批准'
          : managedStateLabel(ticket.status),
      state: approvalState,
    },
    {
      num: '5',
      label: '防漂移与复测',
      sub:
        executionState === 'done'
          ? '已恢复 ✓'
          : executionState === 'active'
            ? (ticket?.status==='awaiting_metric'?'等待原指标恢复':'执行中')
            : executionState === 'warn'
              ? managedStateLabel(ticket?.status)
              : executionState === 'err'
                ? '需人工复核'
                : '待触发',
      state: executionState,
    },
  ];

  // 受控自愈执行步进器（基于真实 trace 渲染）
  const precheckTrace = traces.find(t => t.phase === 'precheck');
  const staleTrace = traces.find(t => t.phase === 'stale');
  const execTrace = traces.find(t => t.phase === 'execution');
  const retestTrace = traces.find(t => t.phase === 'retest');
  const rollbackTrace = traces.find(t => t.phase === 'rollback');
  const errorTrace = traces.find(t => t.phase === 'error' || t.phase === 'interrupted');
  const showStepper =
    ticket && !['pending', 'rejected', 'expired'].includes(ticket.status);

  const stepperRows = showStepper
    ? [
        {
          title: 'Pre-check 防漂移重检',
          status: staleTrace ? 'warn' : precheckTrace ? 'done' : 'active',
          detail: staleTrace
            ? String(staleTrace.message || '检测到线上状态 Hash 变化，已中止写操作')
            : precheckTrace
              ? `现场 Hash 校验一致（${String(precheckTrace.state_hash || ticket.expected_state_hash).slice(0, 22)}…）`
              : '正在向 Node Agent 复核现场状态 Hash…',
        },
        ...(!staleTrace
          ? [
              {
                title: `签发短期令牌并执行 ${MANAGED_ACTIONS[ticket.action] || ticket.action}`,
                status: execTrace ? 'done' : precheckTrace && !errorTrace ? 'active' : 'idle',
                detail: execTrace
                  ? `Node Agent 验签执行完成${execTrace.snapshot_id ? ` · 快照 ${String(execTrace.snapshot_id).slice(0, 12)}` : ''}`
                  : '等待执行白名单动作…',
              },
              {
                title: '自动健康复测（双次外部探针 + 容器核验）',
                status:
                  ticket.status === 'succeeded'
                    ? 'done'
                    : retestTrace
                      ? 'warn'
                      : execTrace && !errorTrace
                        ? 'active'
                        : 'idle',
                detail: retestTrace
                  ? summarizeTrace(retestTrace)
                  : '执行完成后将自动连续两次探测健康状态…',
              },
            ]
          : []),
        ...(rollbackTrace
          ? [
              {
                title: '异常自动快照回滚',
                status: rollbackTrace.restored ? 'warn' : 'err',
                detail: summarizeTrace(rollbackTrace),
              },
            ]
          : []),
        ...(errorTrace
          ? [
              {
                title: '执行过程异常中断',
                status: 'err',
                detail: String(errorTrace.message || '请人工核对目标机最终运行状态'),
              },
            ]
          : []),
      ]
    : [];

  return (
    <div className="page-stack ops-incident-detail">
      <div className="ops-detail-topbar">
        <Button icon={<ArrowLeftOutlined />} onClick={onBack}>
          返回告警列表
        </Button>
        <Space wrap size={8}>
          {incident.related_threads?.[0] && <Link to={'/aiops/chat/'+incident.related_threads[0]}>回到关联对话</Link>}
          {incident.case_id && (
            <Link to={`/issues/${incident.case_id}`}>
              <Button icon={<FileSearchOutlined />}>查看诊断报告与引用</Button>
            </Link>
          )}
          <Button type="primary" ghost icon={<RobotOutlined />} onClick={onAskAssistant}>
            交给助手深度分析
          </Button>
        </Space>
      </div>

      {/* 顶部工单头部与 5 步闭环流水线 */}
      <Card className="ops-incident-hero">
        <div className="ops-incident-hero-head">
          <div className="ops-incident-title-block">
            <Space wrap size={8}>
              <Tag color={incident.severity === 'P0' ? 'red' : 'orange'} className="mono">
                {incident.severity}
              </Tag>
              <h2 className="ops-incident-title">
                {incident.site_name} · {incident.classification}
              </h2>
              <Tag color={managedStateColor(incident.status)}>{managedStateLabel(incident.status)}</Tag>
              {incident.demo&&<Tag color="cyan">演示数据 · 只读</Tag>}
              {incident.email_sent && (
                <Tag icon={<MailOutlined />} color="blue">
                  已发 SMTP 通知
                </Tag>
              )}
            </Space>
            <div className="ops-incident-meta mono">
              <span>工单 ID: {incident.id.slice(0, 12)}</span>
              {incident.opened_at && <span>触发时间: {formatTime(incident.opened_at)}</span>}
              {incident.kind && <span>分类通道: {incident.kind}</span>}
            </div>
          </div>
        </div>

        <div className="ops-pipeline-grid" aria-label="自愈闭环流水线">
          {pipelineSteps.map(step => (
            <div key={step.num} className={`ops-pipeline-step is-${step.state}`}>
              <div className="ops-pipeline-label">
                <span className="ops-pipeline-num mono">{step.num}</span>
                <strong>{step.label}</strong>
              </div>
              <div className="ops-pipeline-sub mono">{step.sub}</div>
            </div>
          ))}
        </div>
      </Card>

      {/* 左右双栏主体：左处置证据工作区，右全链路执行时间线 */}
      <div className="ops-incident-split">
        <div className="ops-incident-main">
          {/* 诊断摘要 */}
          <Card size="small" title={incident.status==='resolved'?(incident.metric==='mem_pct'?'内存水位已回落':'服务已恢复'):'AI 诊断摘要与定性结论'}>
            {incident.memory_below_since && <p>{formatTime(incident.memory_below_since)} 起，内存样本低于恢复阈值。
              {incident.status==='resolved'?'已跨过规则观察窗口，内存泄漏的根因仍需结合应用数据核对。':'正在等待后续采样确认。'}</p>}
            {incident.status==='resolved' ? <>
              <p>{ticket?.status==='succeeded'?'处置复测通过':'监控已恢复'}{incident.resolved_at && ' · '+formatTime(incident.resolved_at)}</p>
              {incident.report?.summary && <details><summary>查看此前的 AI 诊断</summary><p>{incident.report.summary}</p></details>}
              {incident.case_id && <Link to={'/issues/'+incident.case_id}>继续根因复盘</Link>}
            </> :
            <p className="ops-diagnosis-text">
              {incident.report?.summary || '系统已完成异常观测收敛，暂未生成文字诊断报告，可结合下方脱敏证据或交由运维助手分析。'}
            </p>}
            {incident.investigation && <>
              <p>{incident.investigation.reason === 'diagnosis_stalled' ? '研判连续三分钟无进展，已停止。已取得的证据可在此查看。'
                : incident.investigation.status === 'running' ? '后台正在调查，关闭页面后仍会继续。'
                : incident.investigation.status === 'failed' ? '本次后台调查未能完成，请查看调查记录。'
                : !ticket && ['answered','completed'].includes(incident.investigation.status) ? '本次调查未生成可执行的审批方案。' : null}</p>
              {!ticket && !!incident.report?.missing_info?.length && <p>还需核对　{incident.report.missing_info.join('；')}</p>}
              {!!incident.investigation.reads.length && <details><summary>查看工具读取记录</summary>
                {incident.investigation.reads.map((r,i)=><div key={i}><p>{formatTime(r.at)} · {r.tool} · {r.message}</p>
                  {r.excerpt && <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{r.excerpt}</pre>}</div>)}</details>}
            </>}
          </Card>

          {/* 受控自愈审批卡片 / 手动发起表单 */}
          {ticket ? (
            <Card
              size="small"
              className="ops-approval-card"
              title={
                <Space size={8}>
                  <SafetyCertificateOutlined />
                  <span>修复审批与防漂移控制</span>
                </Space>
              }
              extra={<Tag color={managedStateColor(ticket.status)}>{managedStateLabel(ticket.status)}</Tag>}
            >
              {ticket.result?.proposal && <div>
                <p><strong>AI 提案依据</strong>　{ticket.result.proposal.reason}</p>
                <p>影响　{ticket.action === 'rollback_container' ? '将重建目标容器并切回稳定镜像' : '将重新启动目标容器'}，期间请求可能中断。</p>
                <p>复测　从站点外部访问 {ticket.result.proposal.path}，并检查目标容器运行状态。</p>
                <details><summary>查看提案引用的现场证据</summary>{ticket.result.proposal.evidence.map((e,i)=>
                  <p key={i}>{e.evidence_id} · {e.quote}</p>)}</details>
              </div>}
              <div className="ops-approval-grid">
                <div className="ops-meta-cell">
                  <span>白名单动作</span>
                  <strong className="mono">
                    {MANAGED_ACTIONS[ticket.action] || ticket.action} ({ticket.action})
                  </strong>
                </div>
                <div className="ops-meta-cell">
                  <span>执行目标</span>
                  <strong className="mono">
                    {ticket.params.target || (ticket.params.use_previous ? '恢复上一版 Nginx 配置' : '站点级动作')}
                  </strong>
                </div>
                <div className="ops-meta-cell is-wide">
                  {incident.metric && <p>复测条件：{incident.metric} · {incident.check_path || '原规则指标窗口'}</p>}
                  <details><summary>核对审批时的状态指纹</summary>
                  <Typography.Text code copyable className="assistant-state-hash">
                    {ticket.expected_state_hash}
                  </Typography.Text></details>
                </div>
                <div className="ops-meta-cell">
                  <span>令牌有效期</span>
                  <strong className="mono">{ticket.expires_at ? formatTime(ticket.expires_at) : '—'}</strong>
                </div>
                <div className="ops-meta-cell">
                  <span>审批人</span>
                  <strong className="mono">{ticket.decided_by || (ticket.status==='pending'?'等待租户确认':'—')}</strong>
                </div>
              </div>

              {ticket.status === 'pending' && (
                <div className="ops-approval-actions">
                  <Button
                    type="primary"
                    disabled={locked}
                    onClick={() =>
                      modal.confirm({
                        title: '批准此修复动作？',
                        content: '执行前系统会重新核对故障和现场版本（expected_state_hash），若已人工修改将自动拦截。',
                        okText: '确认批准',
                        onOk: () => onDecide(ticket, true),
                      })
                    }
                  >
                    批准修复
                  </Button>
                  <Button disabled={readOnly} onClick={() => void onDecide(ticket, false)}>
                    拒绝
                  </Button>
                  <span className="muted">批准后签发 10 分钟单次 HMAC 令牌并下发 Node Agent</span>
                </div>
              )}

              {ticket.status === 'stale' && (
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginTop: 12 }}
                  title="安全拦截：检测到现场环境已变化，已中止写操作"
                  description={
                    <div className="mono ops-drift-box">
                      <div>expected_state_hash: {ticket.expected_state_hash}</div>
                      {typeof precheckTrace?.state_hash === 'string' && (
                        <div>current_state_hash:  {precheckTrace.state_hash} (MISMATCH)</div>
                      )}
                    </div>
                  }
                />
              )}

              {stepperRows.length > 0 && (
                <div className="ops-stepper-box">
                  <div className="ops-stepper-title mono">受控自愈执行流水线</div>
                  <div className="ops-stepper-list">
                    {stepperRows.map((row, idx) => (
                      <div key={idx} className={`ops-stepper-item is-${row.status}`}>
                        <span className="ops-stepper-icon">
                          {row.status === 'done' ? (
                            <CheckCircleOutlined />
                          ) : row.status === 'active' ? (
                            <LoadingOutlined />
                          ) : row.status === 'warn' ? (
                            <ExclamationCircleOutlined />
                          ) : row.status === 'err' ? (
                            <CloseCircleOutlined />
                          ) : (
                            <ClockCircleOutlined />
                          )}
                        </span>
                        <div className="ops-stepper-body">
                          <strong>
                            {idx + 1}. {row.title}
                          </strong>
                          <div className="mono muted">{row.detail}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </Card>
          ) : (
            ['application', 'rule'].includes(incident.kind ?? '') &&
            incident.status === 'open' && (
              <Card size="small" title="手动发起白名单自愈审批">
                <Form
                  form={proposalForm}
                  disabled={locked}
                  layout="inline"
                  initialValues={{ action: 'restart_container' }}
                  onFinish={values => void onPropose(values)}
                  style={{ rowGap: 10 }}
                >
                  <Form.Item name="action" rules={[{ required: true }]}>
                    <Select
                      style={{ minWidth: 220 }}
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
                        <Form.Item name="target" rules={[{ required: true, message: '请选择目标容器' }]}>
                          <Select
                            placeholder="选择目标容器"
                            style={{ minWidth: 180 }}
                            options={containers.map(c => ({ value: c.name, label: `${c.name} (${c.status})` }))}
                          />
                        </Form.Item>
                      );
                    }}
                  </Form.Item>
                  <Form.Item>
                    <Button type="primary" htmlType="submit" loading={proposing}>
                      生成审批单
                    </Button>
                  </Form.Item>
                </Form>
              </Card>
            )
          )}

          {/* 脱敏证据隔离查看盒 */}
          <Card
            size="small"
            title={
              <Space size={8}>
                <CodeOutlined />
                <span>现场脱敏证据（只读沙箱隔离）</span>
              </Space>
            }
            extra={
              <Tag icon={<SafetyCertificateOutlined />} color="cyan">
                &lt;untrusted_log_data&gt;
              </Tag>
            }
          >
            {incident.evidence?.length ? (
              <div className="ops-evidence-stack">
                {incident.evidence.map(item => {
                  const lines = item.text.split(/\r?\n/);
                  return (
                    <div key={item.id} className="ops-sandbox-box">
                      <div className="ops-sandbox-head">
                        <strong>{item.label}</strong>
                        <span className="mono muted">{lines.length} 行 · 出口已脱敏</span>
                      </div>
                      <div className="ops-sandbox-code mono">
                        {lines.map((line, i) => (
                          <div key={i} className={`ops-sandbox-line ${DANGER_LINE_RE.test(line) ? 'is-danger' : ''}`}>
                            <span className="ops-sandbox-ln">{i + 1}</span>
                            <code>{line || ' '}</code>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该告警暂无附带日志证据切片" />
            )}
          </Card>
        </div>

        {/* 右栏：全链路事件与 Trace 时间线 */}
        <Card
          size="small"
          className="ops-trace-panel"
          title="全链路执行与观测时间线"
          extra={<Tag className="mono">{timeline.length} events</Tag>}
        >
          <div className="ops-trace-list">
            {timeline.map(ev => {
              const isOpen = !!expandedKeys[ev.key];
              return (
                <div key={ev.key} className="ops-trace-row">
                  <span className={`ops-trace-dot is-${ev.tone}`} aria-hidden="true" />
                  <button
                    type="button"
                    className={`ops-trace-card ${isOpen ? 'is-open' : ''}`}
                    onClick={() => setExpandedKeys(prev => ({ ...prev, [ev.key]: !prev[ev.key] }))}
                  >
                    <div className="ops-trace-head">
                      <Space size={6} wrap>
                        <span className="mono muted">#{ev.seq}</span>
                        <Tag className="mono" color={ev.tone === 'err' ? 'red' : ev.tone === 'warn' ? 'orange' : ev.tone === 'ok' ? 'green' : 'blue'}>
                          {ev.kind}
                        </Tag>
                      </Space>
                      {ev.at && <span className="mono muted">{formatTime(ev.at)}</span>}
                    </div>
                    <div className="ops-trace-title">{ev.title}</div>
                    <div className="ops-trace-summary">{ev.summary}</div>
                    {isOpen && ev.payload !== undefined && (
                      <pre className="ops-trace-json">{JSON.stringify(ev.payload, null, 2)}</pre>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        </Card>
      </div>
    </div>
  );
}
