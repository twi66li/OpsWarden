import { useEffect, useState } from 'react';
import { Alert, App, Button, Checkbox, Input, Select, Space } from 'antd';
import { savedAuth, api, post } from './api';
import AssistantMarkdown from './AssistantMarkdown';
import StatusTag from './StatusTag';
import type { Hit, KnowledgeDoc } from './types';

const routeLabels: Record<string, string> = { dense: 'Dense', bm25: 'BM25', wiki: 'Wiki', hybrid: '混合' };

export default function RetrievalLab({ onSource }: { onSource: (hit: Hit) => void }) {
  const { message } = App.useApp();
  const [query, setQuery] = useState('');
  const [docs, setDocs] = useState<KnowledgeDoc[]>([]);
  const [ids, setIds] = useState<string[]>([]);
  const [official, setOfficial] = useState(true);
  const [wiki, setWiki] = useState(true);
  const [ranks, setRanks] = useState<Record<string, Record<string, number>>>({});
  const [mode, setMode] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [busy, setBusy] = useState(false);
  const [searched, setSearched] = useState(false);

  useEffect(() => {
    api<KnowledgeDoc[]>('/api/support/private-documents')
      .then(setDocs)
      .catch(e => message.error(e.message));
  }, [message]);

  async function search() {
    setBusy(true);
    setHits([]);
    setSearched(false);
    try {
      const r = await post<{ hits: Hit[]; config: { mode: string }; stats?: {ranks: typeof ranks} }>('/api/maintenance/retrieval-test', {
        query,
        doc_ids: ids,
        include_official: official,
        include_wiki: official && wiki,
      });
      setHits(r.hits);
      setRanks(r.stats?.ranks || {});
      setMode(r.config.mode);
      setSearched(true);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page-stack kb-retrieval">
      <p className="kb-retrieval-hint">
        {savedAuth()?.is_guest
          ? '访客使用关键词和可选的 Wiki 关联检索，不调用模型。'
          : '用实际问题检查资料能否被检索，只搜索当前有效版本。'}
      </p>
      <Input.TextArea
        aria-label="检索测试问题"
        value={query}
        disabled={busy}
        maxLength={500}
        rows={3}
        onChange={e => { setQuery(e.target.value); setSearched(false); }}
        placeholder="例如：日志出现 QueuePool 超时，应该检查什么？"
      />
      <Select
        aria-label="参与检索的私人手册"
        mode="multiple"
        maxCount={20}
        value={ids}
        disabled={busy}
        onChange={value => { setIds(value); setSearched(false); }}
        placeholder="可选：选择自己的手册"
        options={docs.map(d => ({ value: d.id, label: d.title }))}
      />
      <Space wrap>
        <Checkbox checked={official} disabled={busy} onChange={e => { setOfficial(e.target.checked); setSearched(false); }}>
          同时搜索内置官方来源指南
        </Checkbox>
        <Checkbox checked={official && wiki} disabled={busy || !official}
          onChange={e => { setWiki(e.target.checked); setSearched(false); }}>
          Wiki 关联召回
        </Checkbox>
        <Button type="primary" loading={busy} disabled={!query.trim() || (!official && !ids.length)} onClick={search}>
          测试检索
        </Button>
      </Space>

      {searched && !hits.length && (
        <Alert type="warning" title="没有命中可用资料" description="检查文档是否已入库并生效，或补充更具体的技术词和报错。" />
      )}

      {searched && !!hits.length && <p className="muted">本次检索 · {mode}，下方显示原文片段在各路中的排名</p>}
      {searched && !!hits.length && (
        <ol className="kb-hit-list">
          {hits.map((h, i) => (
            <li key={h.chunk_id} className="kb-hit-row">
              <div className="kb-hit-head">
                <strong className="kb-hit-title">
                  <span className="mono muted">{i + 1}.</span> {h.doc_title}
                </strong>
                <Button size="small" type="link" onClick={() => onSource(h)}>
                  查看原文 →
                </Button>
              </div>
              <div className="kb-hit-meta">
                <StatusTag status="info" label={h.source_kind === 'official' ? '官方来源指南' : '私人手册'} />
                {Object.entries(ranks[h.chunk_id] || {}).map(([route, rank]) =>
                  <span key={route} className="mono">{routeLabels[route] || route} #{rank}</span>)}
                <span>{h.version ? `v${h.version}` : '结构化父子块'}</span>
                {h.heading_path?.length ? <span>{h.heading_path.slice(-1)[0]}</span> : null}
                {h.page_start && <span>第 {h.page_start} 页</span>}
                <span className="mono">分数 {Number(h.score || 0).toFixed(3)}</span>
              </div>
              <div className="kb-reader-body">
                <AssistantMarkdown content={h.text} onSource={() => {}} />
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
