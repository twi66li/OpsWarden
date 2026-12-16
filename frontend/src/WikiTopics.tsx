import { useEffect, useState } from 'react';
import { Alert, Empty, Select, Skeleton, Tag } from 'antd';
import { api } from './api';

type Topic = {
  id: string;
  title: string;
  signals: string[];
  summary: string;
  exclude: string;
  sources: string[];
};

export default function WikiTopics({ articles, openGuide }: {
  articles: {doc_id: string; title: string; checked_at: string}[];
  openGuide: (id: string) => void;
}) {
  const [pages, setPages] = useState<Topic[]>();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    const request = new AbortController();
    api<Topic[]>('/api/support/wiki', { signal: request.signal }).then(setPages)
      .catch(e => { if (!request.signal.aborted) setError(e.message); });
    return () => request.abort();
  }, []);
  if (error) return <Alert type="error" title={error} />;
  if (!pages) return <Skeleton active />;
  const page = pages.find(p => p.id === selected) || pages[0];
  if (!page) return <Empty description="暂无来源有效的 Wiki 主题" />;
  const related = pages.filter(p => p !== page && p.sources.some(id => page.sources.includes(id)));
  const docs = new Map(articles.map(a => [a.doc_id, a]));

  return (
    <div className="page-stack kb-wiki">
      <Select aria-label="选择 Wiki 主题" showSearch optionFilterProp="search" value={page.id}
        onChange={setSelected} options={pages.map(p => ({
          label: p.title, value: p.id, search: [p.title, ...p.signals].join(' '),
        }))} />
      <div className="kb-wiki-grid">
        <article className="kb-reader" aria-label="Wiki 主题">
          <header>
            <div className="kb-reader-meta">LLM Wiki · 基于 {page.sources.length} 篇指南整理，仅供排查参考</div>
            <h2 className="kb-reader-title">{page.title}</h2>
          </header>
          <div>{page.signals.map(s => <Tag key={s}>{s}</Tag>)}</div>
          <section><h3>排查思路</h3><p>{page.summary}</p></section>
          <section><h3>避免误判</h3><p>{page.exclude}</p></section>
          <section aria-label="原文依据">
            <h3>原文依据</h3>
            {page.sources.map(id => {
              const doc = docs.get(id);
              return doc && <button type="button" className="kb-dir-item" key={id} onClick={() => openGuide(id)}>
                <span className="kb-dir-title">{doc.title} ↗</span>
                <span className="kb-dir-meta">原文核对日期 {doc.checked_at}</span>
              </button>;
            })}
          </section>
        </article>
        <aside aria-label="知识关联图">
          <h3>关联主题</h3>
          <p className="muted">按共同引用的原文连接</p>
          <strong className="kb-wiki-root">{page.title}</strong>
          <ul>{related.map(p => {
            const shared = p.sources.find(id => page.sources.includes(id))!;
            return <li key={p.id}><button type="button" className="kb-dir-item" onClick={() => setSelected(p.id)}>
              <span className="kb-dir-title">{p.title}</span>
              <span className="kb-dir-meta" title={docs.get(shared)?.title}>{docs.get(shared)?.title}</span>
            </button></li>;
          })}</ul>
          {!related.length && <p className="muted">暂无共同来源</p>}
        </aside>
      </div>
    </div>
  );
}
