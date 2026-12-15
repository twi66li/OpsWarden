import { useEffect, useState } from 'react';
import { Alert, Empty, Input, Select, Space } from 'antd';
import { api, post, savedAuth } from './api';
import StatusTag from './StatusTag';

type Chunk = {
  chunk_id: string;
  doc_title: string;
  text: string;
  score: number;
  rrf_score?: number;
  matched_text?: string;
  parent_id?: string;
  wiki_topic?: string;
  wiki_signals?: string[];
};
type Result = {
  dense: Chunk[];
  bm25: Chunk[];
  wiki?: Chunk[];
  final: Chunk[];
  kb_version: string;
  vector_backend: string;
  reranked: boolean;
  cache_hit: boolean;
  cache_enabled: boolean;
  latency_ms: number;
};
type Site = { id: string; name: string };

export default function HybridDebug() {
  const guest = !!savedAuth()?.is_guest;
  const [scope, setScope] = useState('official');
  const [sites, setSites] = useState<Site[]>([]);
  const [siteId, setSiteId] = useState<string>();
  const [result, setResult] = useState<Result>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const request = new AbortController();
    void api<Site[]>('/api/support/sites', { signal: request.signal })
      .then(setSites)
      .catch(e => {
        if (!request.signal.aborted) setError(e.message);
      });
    return () => request.abort();
  }, []);

  async function search(value: string) {
    if (!value.trim()) return;
    setBusy(true);
    setError('');
    setResult(undefined);
    try {
      setResult(
        await post<Result>('/api/kb/debug-search', {
          query: value.trim(),
          scope,
          site_id: scope === 'official' || (guest && scope === 'personal') ? undefined : siteId,
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const columns: [string, string, Chunk[]][] = !result
    ? []
    : [
          ['dense', result.vector_backend === 'milvus' ? 'Milvus 向量召回' : '内存向量召回', result.dense],
          ['bm25', 'BM25 关键词召回', result.bm25],
          ['final', result.reranked ? 'RRF + Rerank' : 'RRF 融合', result.final],
        ];
  if (result && scope === 'official') columns.splice(2, 0, ['wiki', 'Wiki 关联召回', result.wiki || []]);

  return (
    <div className="page-stack">
      <div className="kb-debug-toolbar">
        <Select
          aria-label="检索知识域"
          value={scope}
          disabled={busy}
          onChange={value => {
            setScope(value);
            setResult(undefined);
          }}
          options={[
            { value: 'official', label: '官方资料' },
            { value: 'personal', label: '网站手册' },
            { value: 'workspace', label: '工作区资料' },
          ]}
        />
        {scope !== 'official' && !(guest && scope === 'personal') && (
          <Select
            aria-label="限制到站点"
            allowClear
            value={siteId}
            disabled={busy}
            onChange={value => {
              setSiteId(value);
              setResult(undefined);
            }}
            placeholder="全部可见站点"
            options={sites.map(site => ({ value: site.id, label: site.name }))}
          />
        )}
        <Input.Search
          aria-label="检索调试问题"
          placeholder="输入运维报错或关键词，例如 Nginx 502 upstream"
          maxLength={500}
          enterButton={scope === 'official' ? '对比三路结果' : '对比双路结果'}
          loading={busy}
          onSearch={value => void search(value)}
        />
      </div>

      <p className="muted">高级调试会使用已配置的向量模型和可选重排模型。Wiki 仅关联官方原文。</p>
      {error && <Alert type="error" title={error} />}

      {result ? (
        <>
          {!guest && (
            <div className="kb-debug-meta">
              <span className="mono muted">KB {result.kb_version}</span>
              <span className="mono muted">{result.latency_ms} ms</span>
              <StatusTag
                status={result.cache_hit ? 'healthy' : 'muted'}
                label={result.cache_hit ? '缓存命中' : result.cache_enabled ? '未命中缓存' : '缓存未启用'}
              />
            </div>
          )}
          <div className="kb-debug-cols">
            {columns.map(([tone, title, rows], idx) => (
              <section key={title} className="kb-debug-col">
                <div className="kb-debug-col-head">
                  <strong>
                    <span className="mono muted">{idx + 1}.</span> {title}
                  </strong>
                  <span className="mono muted">{rows.length} 条</span>
                </div>
                {rows.length ? (
                  <ul className="kb-debug-list">
                    {rows.map((chunk, rank) => (
                      <li className="kb-debug-hit" key={chunk.chunk_id}>
                        <div className="kb-debug-hit-head">
                          <strong title={chunk.doc_title}>
                            <span className="mono muted">#{rank + 1}</span> {chunk.doc_title}
                          </strong>
                          <Space size={6}>
                            {tone !== 'wiki' && <span className={`kb-debug-score is-${tone} mono`}>{chunk.score.toFixed(4)}</span>}
                            {chunk.rrf_score !== undefined && result.reranked && rows === result.final && (
                              <span className="kb-debug-score mono muted">RRF {chunk.rrf_score.toFixed(4)}</span>
                            )}
                          </Space>
                        </div>
                        {tone === 'wiki' && <div>{chunk.wiki_topic} · {chunk.wiki_signals?.join('、')}</div>}
                        <details className="kb-debug-snippet">
                          <summary>{chunk.matched_text ? '展开命中子块与父块' : '展开命中片段'}</summary>
                          {chunk.matched_text && <pre className="mono">{chunk.matched_text}</pre>}
                          <pre className="mono">{chunk.text}</pre>
                        </details>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前范围无命中" />
                )}
              </section>
            ))}
          </div>
        </>
      ) : (
        <div className="kb-debug-cols kb-debug-guide">
          <div className="kb-debug-guide-item">
            <strong>1. 向量召回</strong>
            <p>语义相似度检索，适合自然语言故障描述与同义表达。</p>
          </div>
          <div className="kb-debug-guide-item">
            <strong>2. BM25 关键词召回</strong>
            <p>精确匹配错误码、状态码与配置指令（如 502 / Exit 137）。</p>
          </div>
          {scope === 'official' && <div className="kb-debug-guide-item">
            <strong>3. Wiki 关联召回</strong>
            <p>按故障线索匹配跨组件主题，回查有效指南中的原文片段。</p>
          </div>}
          <div className="kb-debug-guide-item">
            <strong>RRF 融合与可选重排</strong>
            <p>按原文分块合并各路排名，返回可核对的上下文。</p>
          </div>
        </div>
      )}
    </div>
  );
}
