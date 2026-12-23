import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { App, Button, Empty, Input, Select, Segmented, Tabs } from 'antd';
import { ExportOutlined, FilterOutlined, UnorderedListOutlined } from '@ant-design/icons';
import { api } from './api';
import type { Hit, SupportEntry } from './types';
import Knowledge from './Knowledge';
import PageHeader from './ui/PageHeader';
import AssistantMarkdown from './AssistantMarkdown';
import ScenarioGuides from './ScenarioGuides';
import RetrievalLab from './RetrievalLab';
import HybridDebug from './HybridDebug';
import WikiTopics from './WikiTopics';

interface Article {
  doc_id: string;
  title: string;
  product: string;
  category?: string;
  applicable_version: string;
  checked_at: string;
  url: string;
  content: string;
}

const CATEGORY_LABELS: Record<string, string> = {
  cascade: '跨组件级联故障',
  database: '数据库',
  gateway: '网关与代理',
  runtime: '应用运行时',
  container: '容器与编排',
  cache: '缓存与搜索',
  os: '操作系统与网络',
};

export default function OfficialLibrary({
  onSource,
  assist,
}: {
  onSource: (hit: Hit) => void;
  assist: (entry: SupportEntry) => void;
}) {
  const { message } = App.useApp();
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const docId = location.pathname.split('/')[2];
  const [articles, setArticles] = useState<Article[]>([]);
  const [query, setQuery] = useState('');
  const [product, setProduct] = useState<string>();
  const [category, setCategory] = useState<string>();
  const [activeDocId, setActiveDocId] = useState<string>('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [dirOpen, setDirOpen] = useState(false);

  useEffect(() => {
    api<Article[]>('/api/support/library')
      .then(setArticles)
      .catch(e => message.error(e.message));
  }, [message]);

  const tab = params.get('tab') || (docId ? 'private' : 'official');
  const guides = tab === 'scenarios' || tab === 'official';
  const categories = [...new Set(articles.map(a => a.category).filter((v): v is string => Boolean(v)))];
  const filtered = articles.filter(
    a =>
      (!category || a.category === category) &&
      (!product || a.product === product) &&
      (a.title + a.product + (CATEGORY_LABELS[a.category || ''] || '') + a.content)
        .toLowerCase()
        .includes(query.toLowerCase()),
  );

  const selectedArticle = filtered.find(a => a.doc_id === activeDocId) || filtered[0] || null;

  useEffect(() => {
    if (selectedArticle && selectedArticle.doc_id !== activeDocId) {
      setActiveDocId(selectedArticle.doc_id);
    }
  }, [selectedArticle, activeDocId]);

  const description = articles.length
    ? `内置 ${articles.length} 篇官方排障指南，支持查阅原文、管理私有手册与调试检索。`
    : '查阅官方排障指南、管理私有手册与调试知识检索。';

  return (
    <div className="page-stack kb-page">
      <PageHeader title="知识库" description={description} />

      <Tabs
        className="kb-tabs"
        activeKey={guides ? 'guides' : tab === 'hybrid' ? 'retrieval' : tab}
        onChange={key => setParams({ tab: key === 'guides' ? 'official' : key })}
        items={[
          {
            key: 'guides',
            label: '排障指南',
            children: (
              <div className="kb-guides-wrap">
                <div className="kb-toolbar">
                  <div className="kb-toolbar-main">
                    <Segmented
                      size="small"
                      value={tab === 'scenarios' ? 'scenarios' : 'official'}
                      onChange={val => setParams({ tab: String(val) })}
                      options={[
                        { value: 'official', label: `官方指南${articles.length ? `（${articles.length}）` : ''}` },
                        { value: 'scenarios', label: '按场景查找' },
                      ]}
                    />
                    {tab !== 'scenarios' && (
                      <div className="kb-mobile-controls">
                        <Button
                          size="small"
                          type={filtersOpen || query || category || product ? 'primary' : 'default'}
                          ghost={Boolean(filtersOpen || query || category || product)}
                          icon={<FilterOutlined aria-hidden="true" />}
                          aria-expanded={filtersOpen}
                          onClick={() => setFiltersOpen(v => !v)}
                        >
                          筛选
                        </Button>
                        <Button
                          size="small"
                          type={dirOpen ? 'primary' : 'default'}
                          ghost={dirOpen}
                          icon={<UnorderedListOutlined aria-hidden="true" />}
                          aria-expanded={dirOpen}
                          onClick={() => setDirOpen(v => !v)}
                        >
                          目录（{filtered.length}）
                        </Button>
                      </div>
                    )}
                  </div>
                  {tab !== 'scenarios' && (
                    <div className={`kb-filters${filtersOpen ? ' is-open' : ''}`}>
                      <Input.Search
                        size="small"
                        aria-label="搜索内置资料"
                        placeholder="搜索连接池、502、Redis、K8s…"
                        value={query}
                        allowClear
                        onChange={e => setQuery(e.target.value)}
                        className="kb-search-input"
                      />
                      <Select
                        size="small"
                        aria-label="按故障域筛选资料"
                        allowClear
                        value={category}
                        onChange={setCategory}
                        placeholder="全部故障域"
                        className="kb-filter-select"
                        options={categories.map(c => ({ value: c, label: CATEGORY_LABELS[c] || c }))}
                      />
                      <Select
                        size="small"
                        aria-label="按技术组件筛选资料"
                        allowClear
                        value={product}
                        onChange={setProduct}
                        placeholder="全部组件"
                        className="kb-filter-select"
                        options={[...new Set(articles.map(a => a.product))].map(p => ({ value: p, label: p }))}
                      />
                      <span className="kb-count mono">{filtered.length} 篇</span>
                    </div>
                  )}
                </div>

                {tab === 'scenarios' ? (
                  <ScenarioGuides onSource={onSource} assist={assist} />
                ) : filtered.length ? (
                  <div className="kb-split">
                    {/* 左侧目录（桌面常显，移动端默认折叠以将首屏留给指南正文） */}
                    <aside className={`kb-dir${dirOpen ? ' is-open' : ''}`} aria-label="官方指南目录">
                      <ul className="kb-dir-list">
                        {filtered.map(a => {
                          const active = selectedArticle?.doc_id === a.doc_id;
                          return (
                            <li key={a.doc_id}>
                              <button
                                type="button"
                                className={`kb-dir-item${active ? ' is-selected' : ''}`}
                                aria-current={active ? 'true' : undefined}
                                onClick={() => {
                                  setActiveDocId(a.doc_id);
                                  setDirOpen(false);
                                }}
                              >
                                <span className="kb-dir-title">{a.title}</span>
                                <span className="kb-dir-meta">
                                  {a.product}
                                  {a.applicable_version ? ` · ${a.applicable_version}` : ''}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </aside>

                    {/* 右侧 76ch 宋体标题文档阅读区 */}
                    <article className="kb-reader" aria-label="指南阅读区">
                      {selectedArticle && (
                        <>
                          <header className="kb-reader-head">
                            <h2 className="kb-reader-title">{selectedArticle.title}</h2>
                            <div className="kb-reader-meta">
                              {selectedArticle.category && (
                                <span>{CATEGORY_LABELS[selectedArticle.category] || selectedArticle.category}</span>
                              )}
                              <span>{selectedArticle.product}</span>
                              <span>{selectedArticle.applicable_version}</span>
                              <span className="mono">核对 {selectedArticle.checked_at}</span>
                              {selectedArticle.url && (
                                <a href={selectedArticle.url} target="_blank" rel="noreferrer" className="kb-ext-link">
                                  官方文档 <ExportOutlined aria-hidden="true" />
                                </a>
                              )}
                            </div>
                            <div className="kb-reader-actions">
                              <Button
                                size="small"
                                type="primary"
                                onClick={() =>
                                  assist({
                                    workflow: 'consult',
                                    question: `请解释「${selectedArticle.title}」（适用版本：${selectedArticle.applicable_version}）的关键检查方法和适用条件。我还未提交本次故障证据。`,
                                  })
                                }
                              >
                                就这份资料提问
                              </Button>
                              <Button
                                size="small"
                                onClick={() =>
                                  onSource({
                                    chunk_id: '',
                                    doc_id: selectedArticle.doc_id,
                                    doc_title: selectedArticle.title,
                                    text: selectedArticle.content,
                                    parent_text: selectedArticle.content,
                                    source: selectedArticle.url,
                                    source_kind: 'official',
                                    applicable_version: selectedArticle.applicable_version,
                                    checked_at: selectedArticle.checked_at,
                                  })
                                }
                              >
                                查看原文出处
                              </Button>
                            </div>
                          </header>

                          <div className="kb-reader-body">
                            <AssistantMarkdown content={selectedArticle.content} onSource={onSource} />
                          </div>
                        </>
                      )}
                    </article>
                  </div>
                ) : (
                  <div className="kb-empty">
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的排障指南" />
                  </div>
                )}
              </div>
            ),
          },
          {
            key: 'wiki',
            label: '故障 Wiki',
            children: <WikiTopics articles={articles} openGuide={id => {
              setQuery('');
              setProduct(undefined);
              setCategory(undefined);
              setActiveDocId(id);
              setDirOpen(false);
              setParams({ tab: 'official' });
            }} />,
          },
          {
            key: 'private',
            label: '我的手册',
            children: (
              <Knowledge
                onSource={onSource}
                canWrite
                personal
                initialId={docId}
                opened={id => navigate('/knowledge/' + id + '?tab=private')}
              />
            ),
          },
          {
            key: 'retrieval',
            label: '搜索',
            children: (
              <div className="page-stack">
                <RetrievalLab onSource={onSource} />
                <details
                  className="kb-debug-fold"
                  open={tab === 'hybrid'}
                  onToggle={event => {
                    const open = event.currentTarget.open;
                    if (open !== (tab === 'hybrid')) setParams({ tab: open ? 'hybrid' : 'retrieval' }, { replace: true });
                  }}
                >
                  <summary>高级检索调试</summary>
                  {tab === 'hybrid' && (
                    <div className="kb-debug-fold-body">
                      <HybridDebug />
                    </div>
                  )}
                </details>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}
