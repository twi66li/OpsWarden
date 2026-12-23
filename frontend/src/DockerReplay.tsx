import { useEffect, useState } from 'react';
import { Alert, Button, Space, Spin, Table, Tag } from 'antd';
import {
  CheckCircleOutlined,
  ExperimentOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  RedoOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { api, formatTime } from './api';
import { useAssistant } from './assistantContext';
import MetricMonitorPanel from './MetricMonitorPanel';
import StatusTag from './StatusTag';
import CaseThread, { type CaseThreadItem } from './ui/CaseThread';
import { MANAGED_ACTIONS } from './managedTypes';

type Metric = { samples: number; first: number; last: number; peak: number; largest_step: number | null };
type Point = { at: string; cpu_pct?: number; mem_pct?: number; disk_pct?: number; elapsed_ms?: number };
type RecordedException = {
  status: string;
  action: string;
  opened: string;
  path: string;
  trace: {
    phase: string;
    probe?: { status: number };
    samples?: { status: number }[];
    containers_healthy?: boolean;
    restored?: boolean;
  }[];
};
type RecordData = {
  investigations?: {
    title: string;
    opened: string;
    path: string;
    samples: number;
    status: number;
    tools: string[];
    conclusion: string;
    action?: string;
    target?: string;
    retest?: number[];
  }[];
  exceptions?: RecordedException[];
  source: string;
  trend: { from: string; until: string; series: Record<string, Metric> };
  observations: { host: Point[]; probes: Point[] };
  incident: {
    opened: string;
    approved: string;
    executed: string;
    retested: string;
    resolved: string;
    path: string;
    samples: number;
    log_samples: number;
    error_percent: number;
    requests: { at: string; status: number; elapsed_ms: number; upstream_ms: number }[];
    before: number;
    action: string;
    target: string;
    after: number[];
    containers_healthy: boolean;
  };
};

const phaseTitles: Record<string, string> = {
  precheck: '执行前复查',
  stale: '防漂移拦截',
  execution: '授权执行',
  retest: '业务探针复测',
  rollback: '自动配置回滚',
};

export default function DockerReplay({ guest, embedded = false }: { guest: boolean; embedded?: boolean }) {
  const { open: openAssistant } = useAssistant();
  const [choice, setChoice] = useState<'review' | 'approved' | 'paused'>('approved');
  const [showRequests, setShowRequests] = useState(false);
  const [record, setRecord] = useState<RecordData>();
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    api<RecordData>('/api/managed/demo-replay', { signal: controller.signal })
      .then(setRecord)
      .catch(e => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, []);

  if (error) return <Alert type="error" title={error} />;
  if (!record) return <Spin />;

  const { incident: r, trend } = record;
  const approved = choice === 'approved';
  const threadItems: CaseThreadItem[] = [
    {
      key: 'opened',
      label: '捕获 503 异常',
      status: 'done',
      time: formatTime(r.opened),
      summary: `${r.path} 连续 ${r.samples} 次返回 HTTP ${r.before}`,
    },
    {
      key: 'approved',
      label: '人工核对审批',
      status: approved ? 'done' : choice === 'paused' ? 'active' : 'pending',
      time: approved ? formatTime(r.approved) : undefined,
      summary: `授权 ${MANAGED_ACTIONS[r.action] || r.action} (${r.target})`,
    },
    {
      key: 'executed',
      label: '校验指纹并执行',
      status: approved ? 'done' : 'pending',
      time: approved ? formatTime(r.executed) : undefined,
      summary: approved ? 'Node Agent 核对状态指纹后执行受控重启' : '等待人工批准后校验现场指纹并下发动作',
    },
    {
      key: 'retested',
      label: '双次外部复测',
      status: approved ? 'done' : 'pending',
      time: approved ? formatTime(r.retested) : undefined,
      summary: approved ? `连续两次返回 HTTP ${r.after.join(' / ')}，容器状态正常` : '动作执行后自动触发双次业务探针复测',
    },
    {
      key: 'resolved',
      label: '告警自动闭环',
      status: approved ? 'done' : 'pending',
      time: approved ? formatTime(r.resolved) : undefined,
      summary: approved ? '告警恢复关闭，保留全链路审计证据' : '复测通过后自动关闭告警并归档证据',
    },
  ];

  return (
    <div className="page-stack demo-replay-page">
      {!embedded && !approved && (
        <Alert type="info" showIcon title="图表展示完整历史回放，含后续复测。助手仅分析审批前的故障请求。" />
      )}
      {!embedded && (
        <MetricMonitorPanel
          siteId="visitor-demo-docker-replay"
          siteName="Docker 靶站（实测回放）"
          onAskCopilot={q =>
            openAssistant({
              siteId: 'visitor-demo-docker-replay',
              telemetry: true,
              preapproval: !approved,
              question: approved ? q : `仅根据审批前的 ${r.path} 请求分析 HTTP ${r.before} 异常与处置风险，不使用后续回放数据。`,
            })
          }
        />
      )}

      <section className="demo-section" aria-label="订单接口 503 受控修复闭环回放">
        <div className="demo-sec-head">
          <div className="demo-sec-title-group">
            <h3>
              <ExperimentOutlined aria-hidden="true" /> 订单接口 503 · 受控修复闭环回放
            </h3>
            <StatusTag status="info" label={record.source} />
          </div>
          <Space size={6} wrap>
            {choice === 'approved' ? (
              <Button size="small" icon={<RedoOutlined />} onClick={() => setChoice('review')}>
                重置到审批前
              </Button>
            ) : (
              <>
                <Button size="small" type="primary" icon={<PlayCircleOutlined />} onClick={() => setChoice('approved')}>
                  模拟批准并回放闭环
                </Button>
                <Button
                  size="small"
                  icon={<PauseCircleOutlined />}
                  disabled={choice === 'paused'}
                  onClick={() => setChoice('paused')}
                >
                  暂不批准
                </Button>
              </>
            )}
            <Button
              size="small"
              icon={<RobotOutlined />}
              onClick={() =>
                openAssistant({
                  siteId: 'visitor-demo-docker-replay',
                  telemetry: true,
                  preapproval: !approved,
                  question: approved
                    ? `请根据 Docker 历史回放，简述 ${r.path} 连续 ${r.samples} 次 HTTP ${r.before}、审批、${r.action} 和双次复测 ${r.after.join('/')} 的时间线、证据缺口及改进建议。`
                    : `模拟审批尚未通过。仅分析 ${r.path} 连续 ${r.samples} 次 HTTP ${r.before} 的审批前证据和处置风险，不要把后续回放当成本次执行结果。`,
                })
              }
            >
              {approved ? 'AI 复盘此次自愈' : 'AI 分析审批前风险'}
            </Button>
          </Space>
        </div>

        <div className="demo-replay-summary-strip">
          <div className="demo-replay-metric">
            <span>异常业务路径</span>
            <strong className="mono">GET {r.path}</strong>
          </div>
          <div className="demo-replay-metric is-err">
            <span>触发窗口错误率</span>
            <strong className="mono">
              {r.error_percent.toFixed(0)}% ({r.samples}/{r.samples} HTTP {r.before})
            </strong>
          </div>
          <div className="demo-replay-metric">
            <span>受控执行动作</span>
            <strong className="mono">
              {MANAGED_ACTIONS[r.action] || r.action} · {r.target}
            </strong>
          </div>
          <div className={`demo-replay-metric ${approved ? 'is-ok' : ''}`}>
            <span>{approved ? '修复后双次复测' : '当前处置状态'}</span>
            <strong className="mono">
              {approved
                ? `HTTP ${r.after.join(' → ')} · 容器正常`
                : choice === 'paused'
                  ? '已暂缓执行 · 未下发写操作'
                  : '等待人工批准'}
            </strong>
          </div>
        </div>

        {choice === 'paused' && (
          <Alert
            className="demo-replay-alert"
            type="info"
            showIcon
            title="当前停留在审批拦截态：未向目标节点下发任何写操作，可继续核对下方请求证据。"
          />
        )}

        <CaseThread items={threadItems} size="full" className="demo-replay-thread" />

        <div className="demo-replay-evidence-bar">
          <span className="muted mono">
            完整历史观测窗口：{formatTime(trend.from)} 至 {formatTime(trend.until)} · 共采集 {record.observations.host.length}{' '}
            条宿主机指标与 {record.observations.probes.length} 条探针
          </span>
          <Button size="small" type="link" onClick={() => setShowRequests(v => !v)}>
            {showRequests ? '收起故障窗口请求明细' : `查看 ${r.log_samples} 条故障窗口请求明细`}
          </Button>
        </div>

        {showRequests && (
          <Table
            className="case-table demo-replay-table"
            size="small"
            pagination={false}
            rowKey={(_, idx) => String(idx)}
            dataSource={r.requests}
            columns={[
              { title: '时间', dataIndex: 'at', render: (v: string) => <span className="mono">{formatTime(v)}</span> },
              { title: '接口', render: () => <code className="mono">GET {r.path}</code> },
              {
                title: 'HTTP 状态',
                dataIndex: 'status',
                render: (v: number) => <StatusTag status={v >= 500 ? 'err' : 'ok'} label={String(v)} />,
              },
              { title: '总耗时', dataIndex: 'elapsed_ms', render: (v: number) => <span className="mono">{v} ms</span> },
              { title: '上游耗时', dataIndex: 'upstream_ms', render: (v: number) => <span className="mono">{v} ms</span> },
            ]}
          />
        )}
      </section>

      {!guest && !!record.investigations?.length && (
        <section className="demo-section" aria-label="同一种 503 告警的三种决策">
          <div className="demo-sec-head">
            <h3>
              <CheckCircleOutlined aria-hidden="true" /> 同一种 503 告警，AI 按现场证据给出三种不同决策
            </h3>
            <span className="muted">避免盲目重启：按日志、镜像指纹与采样比例分流</span>
          </div>
          <div className="demo-replay-compare-grid">
            {record.investigations.map((item, idx) => {
              const hasWrite = Boolean(item.action);
              return (
                <div key={item.opened} className={`demo-replay-case ${hasWrite ? 'is-action' : 'is-safe'}`}>
                  <div className="demo-replay-case-head">
                    <StatusTag status={hasWrite ? 'ok' : 'warn'} label={`场景 ${idx + 1}`} />
                    <strong>{item.title}</strong>
                  </div>
                  <div className="demo-replay-case-meta mono">
                    <code>{item.path}</code> · HTTP {item.status} · {item.samples} 条样本 · {formatTime(item.opened)}
                  </div>
                  <div className="demo-replay-case-tools">
                    <span className="muted">只读取证：</span>
                    {item.tools.map(t => (
                      <Tag key={t} className="mono">
                        {t}
                      </Tag>
                    ))}
                  </div>
                  <p className="demo-replay-case-conclusion">{item.conclusion}</p>
                  <div className={`demo-replay-case-verdict ${hasWrite ? 'is-ok' : 'is-hold'}`}>
                    {hasWrite ? (
                      <>
                        <CheckCircleOutlined />
                        <span>
                          批准 <strong>{MANAGED_ACTIONS[item.action!] || item.action}</strong> ({item.target}) → 复测
                          HTTP {item.retest?.join(' / ')}
                        </span>
                      </>
                    ) : (
                      <>
                        <WarningOutlined />
                        <span>证据不足，拒绝生成写工单，建议先补充应用日志</span>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {!guest && !!record.exceptions?.length && (
        <section className="demo-section" aria-label="安全护栏实测">
          <div className="demo-sec-head">
            <h3>
              <SafetyCertificateOutlined aria-hidden="true" /> 安全护栏实测：防漂移拦截与复测失败自动回滚
            </h3>
          </div>
          <div className="demo-replay-guard-grid">
            {record.exceptions.map(item => {
              const isStale = item.status === 'stale';
              const guardSteps: CaseThreadItem[] = item.trace.map(step => {
                const desc =
                  step.phase === 'precheck'
                    ? `执行前复查返回 HTTP ${step.probe?.status}`
                    : step.phase === 'stale'
                      ? '现场状态已与审批时不一致，原工单自动作废，未执行任何变更'
                      : step.phase === 'execution'
                        ? 'Node Agent 已按授权范围执行动作'
                        : step.phase === 'retest'
                          ? `业务探针连续返回 HTTP ${step.samples?.map(p => p.status).join(' / ')}（容器${step.containers_healthy ? '运行中' : '异常'}）`
                          : step.restored
                            ? '已自动恢复变更前的配置快照，阻断故障扩大'
                            : '回滚结果待人工核对';
                return {
                  key: step.phase,
                  label: phaseTitles[step.phase] || step.phase,
                  status: step.phase === 'stale' ? 'failed' : 'done',
                  summary: desc,
                };
              });
              return (
                <div key={item.status} className={`demo-replay-guard ${isStale ? 'is-warn' : 'is-err'}`}>
                  <div className="demo-replay-guard-head">
                    <strong>
                      {isStale ? '防漂移拦截（现场已恢复，原方案失效）' : '复测失败保护（容器正常但业务 503 → 自动回滚）'}
                    </strong>
                    <StatusTag status={isStale ? 'warn' : 'err'} label={isStale ? 'Stale 中止' : '自动回滚'} />
                  </div>
                  <div className="demo-replay-case-meta mono">
                    动作：{MANAGED_ACTIONS[item.action] || item.action} · 路径：{item.path} · {formatTime(item.opened)}
                  </div>
                  <CaseThread items={guardSteps} size="mini" />
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
