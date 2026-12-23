import InfoTip from './InfoTip';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Drawer, Empty, Space } from 'antd';
import { api, formatTime } from './api';
import StatusTag from './StatusTag';

type Data = {
  items: { key: string; title: string; state: string; description: string }[];
  checks: Record<string, string>;
  recent: { id: string; question: string; status: string; reason: string; updated_at: string; url: string }[];
};

const states: Record<string, string> = {
  available: '检查通过',
  configured: '已配置，未请求验证',
  offline: '离线模式',
  manual: '手动提交',
  read_only: '访客只读',
  unavailable: '当前不可用',
};
const names: Record<string, string> = {
  database: '业务记录',
  vector_store: '资料索引',
  cache: '缓存',
  ingestion_worker: '资料入库',
  dependencies: '服务依赖',
};

export default function Capabilities({
  open,
  close,
  navigate,
}: {
  open: boolean;
  close: () => void;
  navigate: (url: string) => void;
}) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      setData(await api<Data>('/api/maintenance/capabilities'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  return (
    <Drawer
      open={open}
      onClose={close}
      title="当前能力与连接状态"
      width={600}
      extra={
        <Button loading={busy} onClick={() => void load()}>
          刷新状态
        </Button>
      }
    >
      <div className="page-stack capability-panel">
        {error && <Alert type="error" title="能力状态加载失败" description={error} />}
        {data && (
          <>
            <div className="info-inline-label">
              <span>基础依赖检查（仅反映本次快照）</span>
              <InfoTip label="能力检查范围说明">
                连接检查只反映本次结果。查看本面板不会请求聊天模型，也不会检查你的真实网站。
              </InfoTip>
            </div>
            <div className="capability-checks">
              {Object.entries(data.checks).map(([name, state]) => (
                <StatusTag
                  key={name}
                  status={state === 'ok' ? 'ok' : state === 'unavailable' ? 'err' : 'info'}
                  label={`${names[name] || name} · ${state === 'ok' ? '通过' : state === 'memory' ? '进程内模式' : '不可用'}`}
                />
              ))}
            </div>

            <div className="sys-cap-list">
              {data.items.map(item => (
                <div key={item.key} className="sys-cap-row">
                  <div className="sys-cap-head">
                    <strong>{item.title}</strong>
                    <StatusTag
                      status={item.state === 'available' ? 'ok' : item.state === 'unavailable' ? 'err' : 'closed'}
                      label={states[item.state] || item.state}
                    />
                  </div>
                  <p>{item.description}</p>
                </div>
              ))}
            </div>

            <section className="sys-section" aria-label="最近的分析记录">
              <div className="sys-sec-head">
                <h3>最近的分析记录</h3>
              </div>
              {data.recent.length ? (
                <div className="sys-cap-runs">
                  {data.recent.map(item => (
                    <section className="capability-run" key={item.id}>
                      <Space wrap>
                        <StatusTag status={item.status} />
                        <small className="mono muted">{formatTime(item.updated_at)}</small>
                      </Space>
                      <strong>{item.question}</strong>
                      <p>{item.reason}</p>
                      <div>
                        <Button
                          size="small"
                          onClick={() => {
                            close();
                            navigate(item.url);
                          }}
                        >
                          查看这次分析
                        </Button>
                      </div>
                    </section>
                  ))}
                </div>
              ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有属于当前账号的分析记录" />
              )}
            </section>
          </>
        )}
      </div>
    </Drawer>
  );
}
