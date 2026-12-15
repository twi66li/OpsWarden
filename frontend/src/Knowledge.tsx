import { useCallback, useEffect, useState } from 'react';
import { Alert, App, Button, Checkbox, Empty, Input, Modal, Pagination, Popconfirm, Progress, Select, Space, Table, Tabs, Tag } from 'antd';
import { savedAuth, api, downloadFile, post } from './api';
import type { Hit, KnowledgeDoc, PageData, Version } from './types';
import { useSearchParams } from 'react-router-dom';
import InfoTip from './InfoTip';
import StatusTag from './StatusTag';

const statusText: Record<string, string> = {
  queued: '排队中',
  uploaded: '等待处理',
  parsing: '解析中',
  chunking: '切分中',
  indexing: '索引中',
  ready: '可检索',
  failed: '处理失败',
};

function parsingNotices(version: Version | null) {
  const warnings: string[] = [];
  let imagePages = 0;
  let chartPages = 0;
  for (const warning of version?.warnings ?? []) {
    const kind = /^第\d+页的(header|footer|page_number|image|chart)内容未作为文本索引$/.exec(warning)?.[1];
    if (kind === 'image') imagePages++;
    if (kind === 'chart') chartPages++;
    if (!kind) warnings.push(warning);
  }

  if (version?.parser === 'mineru-content-list') {
    const emptyPages = (version.pages ?? []).filter(page => page.page !== null && !page.text.trim());
    if (emptyPages.length) {
      const pageNumbers = emptyPages.slice(0, 6).map(page => page.page).join('、');
      const more = emptyPages.length > 6 ? '等' : '';
      warnings.push(`有 ${emptyPages.length} 页未提取到可检索文本（第 ${pageNumbers} 页${more}），请查阅原 PDF。`);
    }
  }

  const media = [imagePages ? `图片（${imagePages} 页）` : '', chartPages ? `图表（${chartPages} 页）` : '']
    .filter(Boolean)
    .join('、');
  return { warnings, media };
}

export default function Knowledge({
  onSource,
  canWrite,
  personal = false,
  initialId,
  opened,
}: {
  initialId?: string;
  opened?: (id: string) => void;
  onSource: (hit: Hit) => void;
  canWrite: boolean;
  personal?: boolean;
}) {
  const guest = !!savedAuth()?.is_guest;
  const writable = canWrite && !guest;
  const canUpload = canWrite && (personal || !guest);
  const { message } = App.useApp();
  const [params, setParams] = useSearchParams();
  const [docs, setDocs] = useState<KnowledgeDoc[]>([]);
  const [selected, setSelected] = useState<KnowledgeDoc | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  const [version, setVersion] = useState<Version | null>(null);
  const [versionId, setVersionId] = useState('');
  const [modal, setModal] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [parsed, setParsed] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [uploading, setUploading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState('');
  const [checked, setChecked] = useState<string[]>([]);
  const listPath = personal ? '/api/support/private-documents' : '/api/kb/documents';

  const refresh = useCallback(async () => {
    if (personal) {
      const r = await api<PageData<KnowledgeDoc>>(
        `/api/workspace/documents?page=${page}&page_size=10&q=${encodeURIComponent(query)}`,
      );
      setDocs(r.items);
      setTotal(r.total);
    } else {
      const r = await api<KnowledgeDoc[]>(listPath);
      setDocs(r);
      setTotal(r.length);
    }
  }, [listPath, personal, page, query]);

  useEffect(() => {
    if (initialId && selected?.id !== initialId) {
      api<KnowledgeDoc>(`/api/kb/documents/${initialId}`)
        .then(setSelected)
        .catch(e => message.error(e.message));
    } else if (!initialId) {
      setSelected(null);
    }
  }, [initialId, message]);

  async function remove() {
    if (!selected) return;
    setActionBusy(true);
    try {
      await api(`${personal ? '/api/support' : '/api/kb'}/documents/${selected.id}`, { method: 'DELETE' });
      setSelected(null);
      setVersions([]);
      setVersion(null);
      opened?.('');
      await refresh();
      message.success('文档已移出检索，历史引用保留');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setActionBusy(false);
    }
  }

  async function retryChecked() {
    setActionBusy(true);
    try {
      const r = await post<{ items: { status: string }[] }>('/api/maintenance/documents/retry-failed', { ids: checked });
      message.info(
        `已排队 ${r.items.filter(i => i.status === 'queued').length} 份；其余没有可重试的最新失败版本或正在处理。`,
      );
      setChecked([]);
      await refresh();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setActionBusy(false);
    }
  }

  useEffect(() => {
    refresh().catch(e => message.error(e.message));
  }, [refresh, message]);

  useEffect(() => {
    let active = true;
    setVersion(null);
    setVersionId('');
    setVersions([]);
    if (selected) {
      api<Version[]>(`/api/kb/documents/${selected.id}/versions`)
        .then(items => {
          if (active) {
            setVersions(items);
            setVersionId(items[0]?.id || '');
          }
        })
        .catch(e => {
          if (active) message.error(e.message);
        });
    }
    return () => {
      active = false;
    };
  }, [selected, message]);

  useEffect(() => {
    if (!versionId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    setVersion(null);
    async function poll() {
      try {
        const status = await api<Version>(`/api/kb/versions/${versionId}/status`);
        if (!active) return;
        setVersion(previous => ({ ...previous, ...status }));
        setVersions(previous => previous.map(item => (item.id === status.id ? status : item)));
        if (['ready', 'failed'].includes(status.status)) {
          const details = await api<Version>(`/api/kb/versions/${versionId}`);
          if (active) {
            setVersion(details);
            await refresh();
          }
        } else {
          timer = setTimeout(poll, 1200);
        }
      } catch (error) {
        if (active) message.error((error as Error).message);
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [versionId, refresh, message]);

  function openUpload(update: boolean) {
    setUpdating(update);
    setFile(null);
    setParsed(null);
    setTitle('');
    setModal(true);
  }

  useEffect(() => {
    if (canUpload && params.get('upload') === '1') {
      setUpdating(false);
      setFile(null);
      setParsed(null);
      setTitle('');
      setModal(true);
      setParams(
        previous => {
          const next = new URLSearchParams(previous);
          next.delete('upload');
          return next;
        },
        { replace: true },
      );
    }
  }, [params, canUpload, setParams]);

  async function submit() {
    if (!file) {
      message.warning('请先选择原文件');
      return;
    }
    const body = new FormData();
    body.set('file', file);
    body.set('title', title);
    if (updating && selected) body.set('doc_id', selected.id);
    if (parsed) body.set('parsed_file', parsed);
    setUploading(true);
    try {
      const uploaded = await api<Version & { duplicate?: boolean }>(
        personal ? '/api/support/documents/upload' : '/api/kb/documents/upload',
        { method: 'POST', body },
      );
      const items = await api<KnowledgeDoc[]>(listPath);
      setDocs(items);
      const doc = items.find(item => item.id === uploaded.doc_id)!;
      setSelected(doc);
      setModal(false);
      message.success(uploaded.duplicate ? '相同文件已有入库记录，已打开对应文档' : '已创建入库任务');
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setUploading(false);
    }
  }

  async function versionAction(action: 'retry' | 'activate') {
    if (!version) return;
    setActionBusy(true);
    try {
      await post(`/api/kb/versions/${version.id}/${action}`);
      if (selected) setSelected({ ...selected });
      message.success(action === 'retry' ? '已重新提交入库任务' : '有效版本已切换');
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setActionBusy(false);
    }
  }

  const { warnings, media } = parsingNotices(version);

  return (
    <div className="page-stack">
      <div className="kb-subhead">
        <div className="kb-subhead-copy">
          <h3>{personal ? '我的网站手册' : '运维知识库'}</h3>
          <span className="muted">共 {total} 份文档</span>
        </div>
        <Space size={8}>
          <Button size="small" onClick={() => refresh().catch(e => message.error(e.message))}>
            刷新
          </Button>
          <Button size="small" type="primary" disabled={!canUpload} onClick={() => openUpload(false)}>
            上传文档
          </Button>
        </Space>
      </div>

      <div className="kb-split">
        <aside className="kb-dir" aria-label="文档列表">
          {personal && (
            <div className="kb-dir-tools">
              <Input.Search
                size="small"
                aria-label="搜索私人手册"
                placeholder="搜索手册标题"
                onSearch={v => {
                  setQuery(v);
                  setPage(1);
                }}
              />
              {writable && !!docs.length && (
                <Button size="small" loading={actionBusy} disabled={!checked.length} onClick={retryChecked}>
                  重试选中失败版本
                </Button>
              )}
            </div>
          )}
          {docs.length ? (
            <ul className="kb-dir-list">
              {docs.map(doc => (
                <li key={doc.id} className="kb-dir-check-row">
                  {personal && writable && (
                    <Checkbox
                      aria-label={`选择手册：${doc.title}`}
                      checked={checked.includes(doc.id)}
                      onChange={e =>
                        setChecked(previous =>
                          e.target.checked ? [...previous, doc.id] : previous.filter(id => id !== doc.id),
                        )
                      }
                    />
                  )}
                  <button
                    type="button"
                    className={`kb-dir-item${selected?.id === doc.id ? ' is-selected' : ''}`}
                    onClick={() => {
                      setSelected(doc);
                      opened?.(doc.id);
                    }}
                  >
                    <span className="kb-dir-title">{doc.title}</span>
                    <span className="kb-dir-meta">
                      {doc.source || '正文录入'} · {doc.chunk_count} 个片段
                      {guest && (doc.owned ? ' · 我的上传' : ' · 演示资料')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={canUpload ? '上传第一份运维手册' : '暂无资料'} />
          )}
          {personal && total > 10 && (
            <div className="kb-dir-pager">
              <Pagination simple current={page} total={total} pageSize={10} onChange={setPage} />
            </div>
          )}
        </aside>

        <section className="kb-reader" aria-label="文档详情与切分预览">
          <div className="kb-reader-head">
            <div className="kb-reader-title-row">
              <h2 className="kb-reader-title">{selected?.title || '解析与切分预览'}</h2>
              {selected && (
                <Space size={8}>
                  <Button size="small" disabled={!writable && !(canUpload && selected.owned)} onClick={() => openUpload(true)}>
                    上传新版本
                  </Button>
                  <Popconfirm
                    placement="bottomRight"
                    title="将文档移出新检索？"
                    description="历史引用及原文件保留。正在入库的文档需先等待完成。"
                    onConfirm={remove}
                    okText="确认移除"
                    cancelText="取消"
                  >
                    <Button size="small" danger disabled={!writable && !(personal && selected.owned)} loading={actionBusy}>
                      移出检索
                    </Button>
                  </Popconfirm>
                </Space>
              )}
            </div>
          </div>

          {!selected ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择左侧文档查看详情" />
          ) : !versions.length ? (
            <Alert type="info" title="此文档通过正文接口录入。上传新版本后可查看页码、切分与版本历史。" />
          ) : (
            <div className="page-stack">
              <Space wrap className="kb-version-bar">
                <span className="muted">版本</span>
                <Select
                  size="small"
                  aria-label="知识版本"
                  value={versionId}
                  onChange={setVersionId}
                  className="kb-version-select"
                  options={versions.map(v => ({
                    value: v.id,
                    label: `v${v.number} · ${statusText[v.status] || v.status}${v.active ? ' · 当前生效' : ''}`,
                  }))}
                />
                {version && (
                  <StatusTag
                    status={version.status === 'failed' ? 'err' : version.status === 'ready' ? 'healthy' : 'info'}
                    label={statusText[version.status]}
                  />
                )}
                {version?.index_config?.demo && <StatusTag status="muted" label="合成演示" />}
              </Space>

              {version && (
                <>
                  <Progress percent={version.progress} status={version.status === 'failed' ? 'exception' : undefined} />
                  <div className="muted mono kb-version-meta">
                    {version.filename} · {version.parser || '待解析'} · SHA-256 {version.content_hash.slice(0, 16)}…
                  </div>
                  {version.error && (
                    <Alert
                      type="error"
                      title={version.error}
                      action={
                        <Button size="small" loading={actionBusy} disabled={!writable} onClick={() => versionAction('retry')}>
                          重试
                        </Button>
                      }
                    />
                  )}
                  {warnings.length > 0 && <Alert type="warning" title="解析提示" description={warnings.join('；')} />}
                  {media && <Alert type="info" title="图像与图表" description={`${media}未纳入文字检索，可查阅原 PDF。`} />}
                  <Space size={8}>
                    {version.has_original_file !== false && (
                      <Button
                        size="small"
                        onClick={() =>
                          downloadFile(`/api/kb/versions/${version.id}/file`, version.filename).catch(e =>
                            message.error(e.message),
                          )
                        }
                      >
                        下载原文件
                      </Button>
                    )}
                    {version.status === 'ready' && !version.active && (
                      <Button size="small" loading={actionBusy} disabled={!writable} onClick={() => versionAction('activate')}>
                        设为有效版本
                      </Button>
                    )}
                  </Space>
                  <Tabs
                    items={[
                      {
                        key: 'pages',
                        label: `解析正文 · ${version.pages?.length || 0} 页/段`,
                        children: (
                          <div className="kb-preview-scroll">
                            {version.pages?.map((p, i) => (
                              <section key={i} className="kb-preview-page">
                                <h4>{p.page ? `物理第 ${p.page} 页` : '文本正文'}</h4>
                                <pre className="kb-source-pre mono">{p.text}</pre>
                              </section>
                            ))}
                          </div>
                        ),
                      },
                      {
                        key: 'chunks',
                        label: `检索片段 · ${version.chunks?.length || 0}`,
                        children: (
                          <Table<Hit>
                            size="small"
                            rowKey="chunk_id"
                            dataSource={version.chunks}
                            pagination={{ pageSize: 8 }}
                            columns={[
                              {
                                title: '位置',
                                render: (_, hit) => (
                                  <>
                                    <Tag>{hit.content_type}</Tag>
                                    {hit.page_start ? `第 ${hit.page_start} 页` : '文本'}
                                  </>
                                ),
                              },
                              { title: '片段', render: (_, hit) => <span className="snippet">{hit.text.slice(0, 110)}</span> },
                              {
                                title: '来源',
                                render: (_, hit) => (
                                  <Button size="small" type="link" onClick={() => onSource(hit)}>
                                    查看父块
                                  </Button>
                                ),
                              },
                            ]}
                          />
                        ),
                      },
                    ]}
                  />
                </>
              )}
            </div>
          )}
        </section>
      </div>

      <Modal
        title={updating ? '上传文档新版本' : '上传运维文档'}
        open={modal}
        onCancel={() => setModal(false)}
        onOk={submit}
        confirmLoading={uploading}
        okText="开始入库"
        destroyOnHidden
      >
        {personal && (
          <Alert
            className="section-bottom"
            type="info"
            title="手册只属于你的个人空间。上传前请移除密码、令牌和无关个人信息；日志请在排障会话中脱敏后提交。"
          />
        )}
        <div className="form-field">
          <label htmlFor="knowledge-title">文档标题（可选）</label>
          <Input id="knowledge-title" value={title} onChange={e => setTitle(e.target.value)} maxLength={200} />
        </div>
        <div className="form-field">
          <label htmlFor="knowledge-file">
            {guest ? 'PDF 原文件 · 每日 1 份，最多 20 页、10 MB' : '原文件 · PDF / Markdown / TXT，最大 10MB'}
          </label>
          <input
            id="knowledge-file"
            type="file"
            accept={guest ? '.pdf' : '.pdf,.md,.txt'}
            onChange={e => setFile(e.target.files?.[0] || null)}
          />
        </div>
        {!guest && (
          <div className="form-field">
            <label htmlFor="knowledge-parsed">MinerU content_list.json（可选）</label>
            <InfoTip label="PDF 解析说明">
              启用在线解析时，未附解析结果的 PDF 会发送给 MinerU。也可以附上本机生成的 content_list.json，使用已有解析结果。
            </InfoTip>
            <input id="knowledge-parsed" type="file" accept=".json" onChange={e => setParsed(e.target.files?.[0] || null)} />
          </div>
        )}
      </Modal>
    </div>
  );
}
