import InfoTip from './InfoTip';
import { Button } from 'antd';
import { formatTime } from './api';
import { siteEnvironments } from './SiteDependencies';
import StatusTag from './StatusTag';
import EvidenceMark from './ui/EvidenceMark';
import CitationRef from './ui/CitationRef';
import type { EvidenceSpan, Hit, PersonalCase } from './types';

function extractEvidenceLines(text: string, start: number, end: number) {
  const rows = text.split('\n');
  const from = Math.max(1, start);
  const to = Math.min(rows.length, Math.max(from, end));
  return rows.slice(from - 1, Math.min(to, from + 2)).map((line, offset) => ({
    no: from + offset,
    text: line,
  }));
}

export default function ResultCard({
  record,
  hits,
  disabled,
  confirmPlan,
  onEvidence,
  onSource,
  showSummary = true,
  showReferences = true,
}: {
  record: PersonalCase;
  hits: Hit[];
  disabled: boolean;
  confirmPlan: () => void;
  showSummary?: boolean;
  showReferences?: boolean;
  onEvidence: (id: string, start: number, end: number) => void;
  onSource: (hit: Hit) => void;
}) {
  const report = record.report;
  if (!report) return null;

  // 仅为本记录已保存、行范围有效的日志提供依据入口。
  const observations = report.observations.flatMap(observation => {
    const evidence = record.evidence?.find(e => e.id === observation.evidence_id);
    return evidence &&
      observation.line_start >= 1 &&
      observation.line_end >= observation.line_start &&
      observation.line_end <= evidence.text.split('\n').length
      ? [{ observation, evidence }]
      : [];
  });
  const references = hits.filter(hit => hit.citation_id !== undefined && report.references.includes(hit.citation_id));
  const scope = report.evidence_scope;

  const renderSpans = (spans: EvidenceSpan[]) =>
    spans.length ? (
      spans.map(span => {
        const label = record.evidence?.find(item => item.id === span.evidence_id)?.label || '本次证据';
        return (
          <CitationRef
            key={`${span.evidence_id}:${span.line_start}:${span.line_end}`}
            id={`span-${span.evidence_id}-${span.line_start}-${span.line_end}`}
            label={`${label} L${span.line_start}–${span.line_end}`}
            onJump={() => onEvidence(span.evidence_id, span.line_start, span.line_end)}
          />
        );
      })
    ) : (
      <span className="muted">尚无</span>
    );

  return (
    <article className="diag-doc" aria-label="当前判断">
      <div className="diag-doc-head">
        <h3 className="diag-doc-title">当前判断</h3>
        {scope && (
          <div className="diag-scope" aria-label="调查范围">
            <span>
              {scope.site_name || '未关联网站'} · {siteEnvironments[scope.environment || 'unknown'] || '未分类'}
            </span>
            {scope.endpoint && <code className="mono">{scope.endpoint}</code>}
            <span>
              {scope.from && scope.until ? `${formatTime(scope.from)} 至 ${formatTime(scope.until)}` : '样本时间未取得'}
            </span>
            {scope.sources.map(source => (
              <span key={source} className="diag-scope-source">
                {source === 'scheduled_http_probe' ? '定时 HTTP 巡检' : '用户提交证据'}
              </span>
            ))}
          </div>
        )}
      </div>

      {showSummary && (
        <section className="diag-section diag-conclusion-sec" aria-label="发现什么">
          <h4 className="diag-sec-title">结论</h4>
          <p className="diag-conclusion">{report.summary}</p>
        </section>
      )}

      <section className="diag-section" aria-label="依据">
        <h4 className="diag-sec-title">证据</h4>
        {observations.length ? (
          <ul className="diag-evidence-list">
            {observations.map(({ observation: o, evidence }, index) => {
              const snippetLines = extractEvidenceLines(evidence.text, o.line_start, o.line_end);
              const refCode = `E${index + 1}`;
              return (
                <li className="diag-evidence-item" key={index}>
                  <div className="diag-evidence-head">
                    <span className="diag-evidence-meaning">{o.meaning}</span>
                    <CitationRef
                      id={refCode}
                      label={`${refCode} · ${evidence.label} L${o.line_start}–L${o.line_end}`}
                      onJump={() => onEvidence(evidence.id, o.line_start, o.line_end)}
                    />
                  </div>
                  {snippetLines.length > 0 && (
                    <div className="diag-evidence-quote mono">
                      {snippetLines.map(row => (
                        <div className="diag-evidence-line" key={row.no}>
                          <span className="diag-evidence-lineno">L{row.no}</span>
                          <EvidenceMark>{row.text.trim() || ' '}</EvidenceMark>
                        </div>
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="diag-empty-note">当前记录中没有可核对的已提交日志行，不能据此确认日志中的故障原因。</p>
        )}
      </section>

      <section className="diag-section" aria-label="还不确定">
        <h4 className="diag-sec-title">可能原因</h4>
        {!!report.hypotheses.length && (
          <ul className="diag-hypotheses">
            {report.hypotheses.map((value, index) => {
              if (typeof value === 'string') {
                const excludedMatch = value.match(/^(.*?)[（(]\s*(?:已排除|排除)(?:[：:]\s*([^）)]*))?[）)]\s*$/);
                const confirmedMatch = value.match(/^(.*?)[（(]\s*(?:已证实|证实|成立|确认|高可能)(?:[：:]\s*([^）)]*))?[）)]\s*$/);
                const state = excludedMatch || /已排除|排除[：:]/.test(value)
                  ? 'ruled_out'
                  : confirmedMatch
                    ? 'confirmed'
                    : 'pending';
                const causeText = excludedMatch ? excludedMatch[1].trim() : confirmedMatch ? confirmedMatch[1].trim() : value;
                const extraNote = excludedMatch?.[2]?.trim() || confirmedMatch?.[2]?.trim();
                return (
                  <li key={index} className={`diag-hypothesis-row is-${state}`}>
                    <div className="diag-hypothesis-head">
                      <span className="diag-hypothesis-cause">{causeText}</span>
                      <span className="diag-hypothesis-badge">
                        {state === 'confirmed' ? '✓ 成立' : state === 'ruled_out' ? '已排除' : '待验证'}
                      </span>
                    </div>
                    {extraNote && <div className="diag-hypothesis-meta"><span>{extraNote}</span></div>}
                  </li>
                );
              }
              const state =
                value.contradicting.length > 0 && value.supporting.length === 0
                  ? 'ruled_out'
                  : value.supporting.length > 0 && value.contradicting.length === 0 && value.missing.length === 0
                    ? 'confirmed'
                    : 'pending';
              return (
                <li key={index} className={`diag-hypothesis-row is-${state}`}>
                  <div className="diag-hypothesis-head">
                    <span className="diag-hypothesis-cause">{value.cause}</span>
                    <span className="diag-hypothesis-badge">
                      {state === 'confirmed' ? '✓ 成立' : state === 'ruled_out' ? '已排除' : '待验证'}
                    </span>
                  </div>
                  <div className="diag-hypothesis-meta">
                    <span>支持：{renderSpans(value.supporting)}</span>
                    <span>反对：{renderSpans(value.contradicting)}</span>
                    <span>待补充：{value.missing.length ? value.missing.join('、') : '暂无'}</span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {!!report.missing_info.length && (
          <div className="diag-missing">
            <span className="diag-sub-label">下一步需要补充</span>
            <ul>
              {report.missing_info.map((value, index) => (
                <li key={index}>{value}</li>
              ))}
            </ul>
          </div>
        )}
        {!report.hypotheses.length && !report.missing_info.length && (
          <p className="diag-empty-note">暂无其他待验证项。</p>
        )}
      </section>

      <section className="diag-section" aria-label="下一步">
        <div className="diag-sec-head">
          <h4 className="diag-sec-title">
            下一步{' '}
            <InfoTip label="检查步骤说明">
              由你在自己的环境操作；展开或核对每一步的命令、预期现象、影响与回退。
            </InfoTip>
          </h4>
        </div>
        {report.steps.length ? (
          <>
            <ol className="diag-steps">
              {report.steps.map((step, index) => (
                <li className="diag-step-item" key={index}>
                  <div className="diag-step-head">
                    <span className="diag-step-index mono">{index + 1}</span>
                    <strong className="diag-step-loc">{step.location}</strong>
                    <StatusTag status={step.risk === '只读' ? 'healthy' : 'warn'} label={step.risk} />
                  </div>
                  <pre className="diag-step-cmd mono">{step.action}</pre>
                  <div className="diag-step-outcomes">
                    <span>
                      <strong>正常：</strong>
                      {step.normal}
                    </span>
                    <span>
                      <strong>异常：</strong>
                      {step.abnormal}
                    </span>
                    {step.rollback && (
                      <span>
                        <strong>影响与回退：</strong>
                        {step.rollback}
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ol>
            <div className="diag-step-actions">
              <Button
                type="primary"
                size="small"
                disabled={disabled || record.plan?.revision === record.revision}
                onClick={confirmPlan}
              >
                确认检查方案
              </Button>
              <InfoTip label="确认方案说明">确认后可逐项记录检查进展，平台不会代为执行命令。</InfoTip>
            </div>
          </>
        ) : (
          <p className="diag-empty-note">本次没有给出可执行的检查步骤，可先补充上方缺失信息。</p>
        )}
      </section>

      {showReferences && (!!references.length || !!report.references.length) && (
        <section className="diag-section diag-footnotes" aria-label="参考资料">
          <div className="diag-sec-head">
            <h4 className="diag-sec-title">
              参考资料{' '}
              {!!references.length && (
                <InfoTip label="报告参考资料说明">手册是参考依据，不是本次故障的实时证据。</InfoTip>
              )}
            </h4>
          </div>
          {references.length ? (
            <ol className="diag-footnote-list">
              {references.map(hit => (
                <li key={hit.chunk_id}>
                  <button type="button" className="diag-footnote-btn" onClick={() => onSource(hit)}>
                    <span className="mono">[{hit.citation_id}]</span>
                    <span className="diag-footnote-title">{hit.doc_title}</span>
                    <span className="diag-footnote-meta">
                      {hit.source_kind === 'official' ? '官方资料' : '网站手册'}
                      {hit.version ? ` v${hit.version}` : ''}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <p className="diag-empty-note">报告引用的资料出处暂不可回查。</p>
          )}
        </section>
      )}
    </article>
  );
}
