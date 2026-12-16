import InfoTip from './InfoTip';
import { useEffect, useState } from 'react';
import { App, Button, Descriptions, Drawer, Space, Spin } from 'antd';
import { api, downloadFile } from './api';
import AssistantMarkdown from './AssistantMarkdown';
import EvidenceMark from './ui/EvidenceMark';
import type { Hit } from './types';

export default function SourceDrawer({
  hit,
  close,
  ask,
}: {
  ask?: (hit: Hit) => void;
  hit: Hit | null;
  close: () => void;
}) {
  const [source, setSource] = useState<Hit | null>(null);
  const [loading, setLoading] = useState(false);
  const { message } = App.useApp();

  useEffect(() => {
    let active = true;
    setSource(null);
    if (!hit) return;
    setLoading(true);
    const request =
      hit.source_kind === 'official'
        ? Promise.resolve(hit)
        : hit.version_id
          ? api<Hit>(`/api/kb/chunks/${encodeURIComponent(hit.chunk_id)}`)
          : api<{ content: string }>(`/api/kb/documents/${hit.doc_id}`).then(doc => ({ ...hit, parent_text: doc.content }));
    request
      .then(value => {
        if (active) setSource(value);
      })
      .catch(error => {
        if (active) message.error(error.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hit, message]);

  const matched = source?.matched_text || source?.text || '';
  const chapter = source?.parent_text || source?.text || '';
  const sameContent = !source?.matched_text && matched.trim() === chapter.trim();
  const noopSource = () => {};

  return (
    <Drawer
      open={!!hit}
      onClose={close}
      title="引用来源"
      size="large"
      footer={
        source && (ask || source.file_url) ? (
          <Space wrap>
            {ask && (
              <Button type="primary" onClick={() => ask(source)}>
                就这份资料提问
              </Button>
            )}
            {source.file_url && (
              <Button
                onClick={() =>
                  downloadFile(source.file_url!, source.source_name || source.source || '原文件.pdf').catch(e =>
                    message.error(e.message),
                  )
                }
              >
                下载原文件
              </Button>
            )}
          </Space>
        ) : undefined
      }
    >
      {loading ? (
        <Spin />
      ) : (
        source && (
          <div className="kb-source-drawer">
            <h2 className="kb-reader-title">{source.doc_title}</h2>
            <Descriptions
              size="small"
              column={1}
              items={[
                { key: 'kind', label: '资料类型', children: source.source_kind === 'official' ? '官方排障指南' : '网站手册' },
                ...(source.source_kind === 'official'
                  ? [
                      { key: 'applicable', label: '适用版本', children: source.applicable_version },
                      { key: 'checked', label: '核对日期', children: source.checked_at },
                      {
                        key: 'url',
                        label: '官方出处',
                        children: (
                          <a href={source.source} target="_blank" rel="noreferrer">
                            打开官方文档
                          </a>
                        ),
                      },
                    ]
                  : []),
                { key: 'version', label: '版本', children: source.version ? `v${source.version}` : '正文文档' },
                { key: 'page', label: '物理页序', children: source.page_start ? `第 ${source.page_start} 页` : '文本文件无页码' },
                { key: 'heading', label: '章节', children: source.heading_path?.join(' / ') || '正文' },
              ]}
            />

            {sameContent ? (
              <section className="kb-source-sec">
                <h3 className="kb-source-sec-title">
                  文档正文{' '}
                  <InfoTip label="引用版本说明">引用保留当次使用的知识版本；文档更新后仍可回查历史依据。</InfoTip>
                </h3>
                <div className="kb-reader-body">
                  <AssistantMarkdown content={chapter} onSource={noopSource} />
                </div>
              </section>
            ) : (
              <>
                <section className="kb-source-sec">
                  <h3 className="kb-source-sec-title">
                    检索命中片段{' '}
                    <InfoTip label="引用版本说明">引用保留当次使用的知识版本；文档更新后仍可回查历史依据。</InfoTip>
                  </h3>
                  <p className="kb-source-hit">
                    <EvidenceMark>{matched}</EvidenceMark>
                  </p>
                </section>
                <section className="kb-source-sec">
                  <h3 className="kb-source-sec-title">所在章节</h3>
                  <div className="kb-reader-body">
                    <AssistantMarkdown content={chapter} onSource={noopSource} />
                  </div>
                </section>
              </>
            )}
          </div>
        )
      )}
    </Drawer>
  );
}
