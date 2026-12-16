import type { ReactNode } from 'react';

export type CaseStepStatus = 'done' | 'active' | 'failed' | 'pending';

export interface CaseHypothesis {
  text: string;
  status: 'confirmed' | 'ruled_out' | 'pending';
  note?: string;
}

export interface CaseThreadItem {
  key?: string;
  label: string;
  status: CaseStepStatus;
  time?: string;
  summary?: ReactNode;
  hypotheses?: CaseHypothesis[];
  detail?: ReactNode;
}

// 案卷时间线：full 用于详情页垂直证据链（含假设成立与删除线排除），mini 用于列表行横向进度点
export default function CaseThread({
  items,
  size = 'full',
  className,
}: {
  items: CaseThreadItem[];
  size?: 'full' | 'mini';
  className?: string;
}) {
  if (size === 'mini') {
    const summaryText = items.map(item => `${item.label}:${item.status}`).join('，');
    return (
      <span className={`case-thread-mini ${className || ''}`.trim()} role="img" aria-label={`排查进度：${summaryText}`}>
        {items.map((item, idx) => (
          <span key={item.key || `${item.label}-${idx}`} className="case-thread-mini-seg" title={item.label}>
            <i className={`case-node is-${item.status}`} aria-hidden="true" />
            {idx < items.length - 1 && <i className="case-thread-mini-link" aria-hidden="true" />}
          </span>
        ))}
      </span>
    );
  }

  return (
    <ol className={`case-thread ${className || ''}`.trim()}>
      {items.map((item, idx) => (
        <li key={item.key || `${item.label}-${idx}`} className={`case-thread-item is-${item.status}`}>
          <span className="case-thread-rail" aria-hidden="true">
            <i className={`case-node is-${item.status}`} />
          </span>
          <div className="case-thread-body">
            <div className="case-thread-head">
              <strong className="case-thread-label">{item.label}</strong>
              {item.time && <time className="case-thread-time">{item.time}</time>}
              {item.summary && <div className="case-thread-summary">{item.summary}</div>}
            </div>
            {!!item.hypotheses?.length && (
              <ul className="case-hypotheses">
                {item.hypotheses.map((h, hIdx) => (
                  <li key={`${h.text}-${hIdx}`} className={`case-hypothesis is-${h.status}`}>
                    <div className="case-hypothesis-line">
                      {h.status === 'confirmed' && (
                        <span className="case-hypothesis-mark" aria-hidden="true">✓</span>
                      )}
                      <span className="case-hypothesis-text">{h.text}</span>
                      {h.status === 'ruled_out' && <span className="case-hypothesis-tag">已排除</span>}
                      {h.status === 'pending' && <span className="case-hypothesis-tag">待验证</span>}
                    </div>
                    {h.note && <div className="case-hypothesis-note">{h.note}</div>}
                  </li>
                ))}
              </ul>
            )}
            {item.detail && <div className="case-thread-detail">{item.detail}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}
