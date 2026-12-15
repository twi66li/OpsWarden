import InfoTip from './InfoTip';
import { useEffect, useState } from 'react';
import { App, Button, Input, Space } from 'antd';
import { post } from './api';
import StatusTag from './StatusTag';
import type { PersonalCase } from './types';

const checkStatusLabel: Record<string, string> = {
  pending: '未检查',
  done: '用户已检查',
  skipped: '暂未执行',
};

export default function PlanChecklist({
  record,
  disabled,
  changed,
  evidence,
}: {
  record: PersonalCase;
  disabled: boolean;
  changed: (record: PersonalCase) => void;
  evidence: (step: number) => void;
}) {
  const { message } = App.useApp();
  const [notes, setNotes] = useState<string[]>([]);
  const [busy, setBusy] = useState<number | null>(null);

  useEffect(() => {
    setNotes((record.plan?.steps || []).map((_, i) => record.plan?.checks?.[i]?.note || ''));
  }, [record.plan]);

  if (!record.plan) return null;
  const plan = record.plan;

  async function save(index: number, status: string) {
    setBusy(index);
    try {
      changed(
        await post<PersonalCase>(`/api/support/cases/${record.id}/plan/steps/${index}`, {
          revision: plan.revision,
          status,
          note: notes[index] || '',
        }),
      );
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="plan-checklist" aria-label="已确认检查方案">
      <div className="plan-checklist-head">
        <h3>
          已确认方案 · 第 {plan.revision} 次分析{' '}
          <InfoTip label="检查标记说明">
            逐项记录自己做过的检查，提交结果仍需单独添加证据；完成标记不会自动确认恢复。
          </InfoTip>
        </h3>
      </div>
      {plan.steps.map((s, i) => {
        const status = plan.checks?.[i]?.status || 'pending';
        return (
          <div className="check-step" key={i}>
            <Space wrap>
              <strong>
                检查 {i + 1} · {s.location}
              </strong>
              <StatusTag
                status={status === 'done' ? 'ok' : status === 'skipped' ? 'warn' : 'closed'}
                label={checkStatusLabel[status] || status}
              />
            </Space>
            <pre className="mono-pre">{s.action}</pre>
            <Input.TextArea
              aria-label={`检查${i + 1}的结果记录`}
              disabled={disabled}
              rows={2}
              value={notes[i] || ''}
              onChange={e => setNotes(previous => previous.map((n, j) => (j === i ? e.target.value : n)))}
              placeholder="我检查到了什么，或为什么暂未执行"
            />
            <Space className="section-gap" wrap>
              <Button size="small" disabled={disabled} loading={busy === i} onClick={() => save(i, 'done')}>
                记录已检查
              </Button>
              <Button size="small" disabled={disabled} onClick={() => save(i, 'skipped')}>
                记录暂未执行
              </Button>
              <Button size="small" disabled={disabled} onClick={() => evidence(i)}>
                提交此步的新证据
              </Button>
            </Space>
          </div>
        );
      })}
    </section>
  );
}
