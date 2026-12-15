import { useState } from 'react';
import { Alert, App, Button, Select, Space, Table } from 'antd';
import { api } from './api';

type Pair = {
  question: string;
  regressions: string[];
  improvements: string[];
  missing_checks: string[];
  baseline_elapsed_s?: number;
  candidate_elapsed_s?: number;
  baseline_tokens?: number;
  candidate_tokens?: number;
};

type Comparison = {
  common_questions: number;
  comparable_checks: number;
  regressions: number;
  gate: string;
  scope: string;
  pairs: Pair[];
  failure_clusters: { reason: string; count: number }[];
};

const gateTitles: Record<string, string> = {
  needs_review: '有检查回退或缺失，需要人工复核',
  no_observed_regression: '共有程序检查未发现回退',
  inconclusive: '共同检查不足，无法形成回归结论',
};

export default function EvaluationCompare({ baseline, runs }: { baseline: string; runs: { id: string; label: string }[] }) {
  const { message } = App.useApp();
  const [candidate, setCandidate] = useState('');
  const [result, setResult] = useState<Comparison | null>(null);
  const [busy, setBusy] = useState(false);

  async function compare() {
    setBusy(true);
    try {
      setResult(
        await api<Comparison>(
          `/api/eval/compare?baseline=${encodeURIComponent(baseline)}&candidate=${encodeURIComponent(candidate)}`,
        ),
      );
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="eval-section" aria-label="批次对比与程序回归检查">
      <div className="eval-sec-head">
        <h3>批次对比与程序回归检查</h3>
      </div>
      <Space wrap>
        <span className="eval-sec-meta">以上方当前批次为基线</span>
        <Select
          aria-label="待对比评测批次"
          value={candidate || undefined}
          onChange={value => {
            setCandidate(value);
            setResult(null);
          }}
          placeholder="选择另一批次"
          className="eval-compare-select"
          options={runs
            .filter(r => r.id !== baseline)
            .map(r => ({ value: r.id, label: r.label + ' · ' + r.id }))}
        />
        <Button loading={busy} disabled={!candidate || candidate === baseline} onClick={compare}>
          对比共有问题
        </Button>
      </Space>

      {result && (
        <div className="page-stack section-gap">
          <Alert
            type={result.gate === 'needs_review' ? 'warning' : 'info'}
            title={gateTitles[result.gate] || result.gate}
            description={result.scope}
          />
          <p className="eval-compare-summary mono">
            <span>{result.common_questions} 个共同问题</span>
            <span>{result.comparable_checks} 项共同检查</span>
            <span>{result.regressions} 项回退</span>
          </p>
          <Table
            className="case-table"
            rowKey="question"
            dataSource={result.pairs}
            pagination={{ pageSize: 5 }}
            scroll={{ x: 650 }}
            columns={[
              { title: '共同问题', dataIndex: 'question' },
              {
                title: '程序检查变化',
                render: (_, r: Pair) =>
                  r.regressions.length
                    ? '回退：' + r.regressions.join('、')
                    : r.missing_checks.length
                      ? '缺少：' + r.missing_checks.join('、')
                      : r.improvements.length
                        ? '改善：' + r.improvements.join('、')
                        : '共有检查无回退',
              },
              {
                title: '耗时（基线 → 对比）',
                render: (_, r: Pair) => (
                  <span className="mono">{`${r.baseline_elapsed_s ?? '未记录'} → ${r.candidate_elapsed_s ?? '未记录'}`}</span>
                ),
              },
              {
                title: '记录的 tokens',
                render: (_, r: Pair) => (
                  <span className="mono">{`${r.baseline_tokens ?? '未记录'} → ${r.candidate_tokens ?? '未记录'}`}</span>
                ),
              },
            ]}
          />
          <h4 className="eval-sub-title">对比批次的失败与判分缺口</h4>
          <Table
            className="case-table"
            rowKey="reason"
            dataSource={result.failure_clusters}
            pagination={false}
            columns={[
              { title: '类别', dataIndex: 'reason' },
              { title: '数量', dataIndex: 'count', render: v => <span className="mono">{v}</span> },
            ]}
          />
        </div>
      )}
    </section>
  );
}
