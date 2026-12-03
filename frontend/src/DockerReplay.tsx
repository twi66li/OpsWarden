import { useEffect, useState } from 'react';
import { Alert, Button, Card, Space, Spin, Steps, Table, Tag } from 'antd';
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
  const steps = [
    {
      title: '捕获 503 异常',
      description: `${formatTime(r.opened)} · ${r.path} 连续 ${r.samples} 次 HTTP ${r.before}`,
    },
    {
      title: '人工核对审批',
      description: `${formatTime(r.approved)} · 授权 ${MANAGED_ACTIONS[r.action] || r.action} (${r.target})`,
    },
    {
      title: '校验指纹并执行',
      description: `${formatTime(r.executed)} · Node Agent 核对状态指纹后受控重启`,
    },
    {
      title: '双次外部复测',
      description: `${formatTime(r.retested)} · 连续两次返回 HTTP ${r.after.join(' / ')}，容器健康`,
    },
    {
      title: '告警自动闭环',
      description: `${formatTime(r.resolved)} · 告警恢复关闭，保留全链路审计证据`,
    },
  ];

  const activeStep = choice === 'approved' ? 4 : 0;

  return (
    <div className="page-stack ops-replay-page">
      {/* 独立打开时（如产品演示页），直接展示 2x2 实测采样曲线 */}
      {!embedded && (
        <MetricMonitorPanel
          siteId="visitor-demo-docker-replay"
          siteName="Docker 靶站（实测回放）"
          onAskCopilot={q =>
            openAssistant({
              siteId: 'visitor-demo-docker-replay',
              telemetry: true,
              question: q,
            })
          }
        />
      )}

      {/* 1. 受控自愈闭环交互卡片 */}
      <Card
        size="small"
        className="ops-replay-hero-card"
        title={
          <Space size={8} wrap>
            <ExperimentOutlined />
            <span>订单接口 503 · 受控修复闭环回放</span>
            <Tag color="cyan">{record.source}</Tag>
          </Space>
        }
        extra={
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
                  question: `请复盘 Docker 靶站 ${r.path} 连续 ${r.samples} 次 HTTP ${r.before} 后通过 ${r.action} 恢复为 ${r.after.join('/')} 的完整因果链与改进建议。`,
                })
              }
            >
              AI 复盘此次自愈
            </Button>
          </Space>
        }
      >
        <div className="ops-replay-kpi-strip">
          <div className="ops-replay-kpi">
            <span>异常业务路径</span>
            <strong className="mono">GET {r.path}</strong>
          </div>
          <div className="ops-replay-kpi is-err">
            <span>触发窗口错误率</span>
            <strong className="mono">{r.error_percent.toFixed(0)}% ({r.samples}/{r.samples} HTTP {r.before})</strong>
          </div>
          <div className="ops-replay-kpi">
            <span>受控执行动作</span>
            <strong className="mono">{MANAGED_ACTIONS[r.action] || r.action} · {r.target}</strong>
          </div>
          <div className="ops-replay-kpi is-ok">
            <span>修复后双次复测</span>
            <strong className="mono">HTTP {r.after.join(' → ')} · 容器全绿</strong>
          </div>
        </div>

        {choice === 'paused' && (
          <Alert
            style={{ marginBottom: 14 }}
            type="info"
            showIcon
            title="当前停留在审批拦截态：未向目标节点下发任何写操作，可继续核对下方请求证据。"
          />
        )}

        <Steps
          size="small"
          current={activeStep}
          status={choice === 'paused' ? 'wait' : 'finish'}
          items={steps}
          className="ops-replay-steps"
        />

        <div className="ops-replay-evidence-bar">
          <span className="muted">
            观测窗口：{formatTime(trend.from)} 至 {formatTime(trend.until)} · 共采集 {record.observations.host.length} 条宿主机指标与 {record.observations.probes.length} 条探针
          </span>
          <Button size="small" type="link" onClick={() => setShowRequests(v => !v)}>
            {showRequests ? '收起故障窗口请求明细' : `查看 ${r.log_samples} 条故障窗口请求明细`}
          </Button>
        </div>

        {showRequests && (
          <Table
            size="small"
            pagination={false}
            rowKey={(_, idx) => String(idx)}
            dataSource={r.requests}
            style={{ marginTop: 10 }}
            columns={[
              { title: '时间', dataIndex: 'at', render: (v: string) => <span className="mono">{formatTime(v)}</span> },
              { title: '接口', render: () => <code>GET {r.path}</code> },
              { title: 'HTTP 状态', dataIndex: 'status', render: (v: number) => <Tag color={v >= 500 ? 'red' : 'green'} className="mono">{v}</Tag> },
              { title: '总耗时', dataIndex: 'elapsed_ms', render: (v: number) => <span className="mono">{v} ms</span> },
              { title: '上游耗时', dataIndex: 'upstream_ms', render: (v: number) => <span className="mono">{v} ms</span> },
            ]}
          />
        )}
      </Card>

      {/* 2. 同一告警三种不同调查结果 —— 并排可视化对比卡片 */}
      {!guest && !!record.investigations?.length && (
        <Card
          size="small"
          title={
            <Space size={8}>
              <CheckCircleOutlined />
              <span>同一种 503 告警，AI 按现场证据给出三种不同决策</span>
            </Space>
          }
          extra={<span className="muted">避免盲目重启：按日志、镜像指纹与采样比例分流</span>}
        >
          <div className="ops-replay-compare-grid">
            {record.investigations.map((item, idx) => {
              const hasWrite = Boolean(item.action);
              return (
                <div key={item.opened} className={`ops-replay-case-card ${hasWrite ? 'is-action' : 'is-safe'}`}>
                  <div className="ops-replay-case-head">
                    <Tag color={idx === 0 ? 'volcano' : idx === 1 ? 'blue' : 'gold'}>场景 {idx + 1}</Tag>
                    <strong>{item.title}</strong>
                  </div>
                  <div className="ops-replay-case-meta mono">
                    <code>{item.path}</code> · HTTP {item.status} · {item.samples} 条样本 · {formatTime(item.opened)}
                  </div>
                  <div className="ops-replay-case-tools">
                    <span className="muted">只读取证：</span>
                    {item.tools.map(t => (
                      <Tag key={t} className="mono" style={{ marginInlineEnd: 0 }}>
                        {t}
                      </Tag>
                    ))}
                  </div>
                  <p className="ops-replay-case-conclusion">{item.conclusion}</p>
                  <div className={`ops-replay-case-verdict ${hasWrite ? 'is-ok' : 'is-hold'}`}>
                    {hasWrite ? (
                      <>
                        <CheckCircleOutlined />
                        <span>
                          批准 <strong>{MANAGED_ACTIONS[item.action!] || item.action}</strong> ({item.target}) → 复测 HTTP{' '}
                          {item.retest?.join(' / ')}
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
        </Card>
      )}

      {/* 3. 安全护栏验证：防漂移拦截 & 复测失败自动回滚 */}
      {!guest && !!record.exceptions?.length && (
        <Card
          size="small"
          title={
            <Space size={8}>
              <SafetyCertificateOutlined />
              <span>安全护栏实测：防漂移拦截与复测失败自动回滚</span>
            </Space>
          }
        >
          <div className="ops-replay-guard-grid">
            {record.exceptions.map(item => {
              const isStale = item.status === 'stale';
              return (
                <div key={item.status} className={`ops-replay-guard-card ${isStale ? 'is-warn' : 'is-err'}`}>
                  <div className="ops-replay-guard-head">
                    <strong>{isStale ? '防漂移拦截（现场已恢复，原方案失效）' : '复测失败保护（容器正常但业务 503 → 自动回滚）'}</strong>
                    <Tag color={isStale ? 'gold' : 'purple'}>{isStale ? 'Stale 中止' : '自动回滚'}</Tag>
                  </div>
                  <div className="ops-replay-case-meta mono">
                    动作：{MANAGED_ACTIONS[item.action] || item.action} · 路径：{item.path} · {formatTime(item.opened)}
                  </div>
                  <div className="ops-replay-trace-list">
                    {item.trace.map((step, sIdx) => {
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
                      return (
                        <div key={step.phase} className="ops-replay-trace-row">
                          <span className="ops-replay-trace-idx">{sIdx + 1}</span>
                          <div>
                            <strong>{phaseTitles[step.phase] || step.phase}</strong>
                            <p>{desc}</p>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}
    </div>
  );
}
