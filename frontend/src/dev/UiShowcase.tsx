import { useState } from 'react';
import { App as AntApp, Button, Space } from 'antd';
import { BrandMark, BrandWordmark, ThemeToggleButton } from '../themeMode';
import StatusTag, { SeverityTag } from '../StatusTag';
import PageHeader from '../ui/PageHeader';
import EvidenceMark from '../ui/EvidenceMark';
import CitationRef from '../ui/CitationRef';
import CaseThread, { type CaseThreadItem } from '../ui/CaseThread';
import MarginNotes, { type MarginNoteItem } from '../ui/MarginNotes';
import StatusStrip, { type StatusStripSlot } from '../ui/StatusStrip';
import SystemStatus from '../ui/SystemStatus';

const FULL_THREAD: CaseThreadItem[] = [
  {
    key: 'alert',
    label: '告警',
    status: 'done',
    time: '10:02',
    summary: '线上商城 POST /api/orders/checkout 连续返回 502',
  },
  {
    key: 'evidence',
    label: '取证',
    status: 'done',
    time: '10:03',
    summary: '拉取 nginx 与 orders-api 容器日志（3 份已脱敏）',
  },
  {
    key: 'hypothesis',
    label: '假设',
    status: 'active',
    time: '10:04',
    hypotheses: [
      { text: '上游数据库连接池耗尽', status: 'confirmed', note: '命中 QueuePool 超时日志' },
      { text: '容器内存超限 OOMKilled', status: 'ruled_out', note: 'oom_killed=false' },
      { text: '跨容器网络抖动或 DNS 超时', status: 'ruled_out', note: 'TCP 探活 1.2ms 可达' },
      { text: 'PostgreSQL 存在长事务持锁', status: 'pending' },
    ],
  },
  {
    key: 'conclusion',
    label: '结论',
    status: 'done',
    time: '10:05',
    summary: (
      <>
        连接池上限过低，新版本事务未及时释放连接
        <CitationRef id="E1" />
        <CitationRef id="E2" />
      </>
    ),
  },
  {
    key: 'retest',
    label: '复测',
    status: 'pending',
    summary: '待批准回退镜像后执行双次探针复测',
  },
];

const MINI_THREAD: CaseThreadItem[] = [
  { label: '告警', status: 'done' },
  { label: '取证', status: 'done' },
  { label: '假设', status: 'active' },
  { label: '复测', status: 'pending' },
];

const MARGIN_NOTES: MarginNoteItem[] = [
  {
    id: 'n1',
    title: '为何排除 OOM 与网络故障',
    content: '容器运行正常且重启计数为 0，上游 TCP 建连耗时 1.2ms，说明请求能到达应用进程但被连接池阻塞。',
  },
  {
    id: 'n2',
    title: '处置红线提醒',
    content: '盲目重启容器会冲刷现场连接快照且无法修复配置/事务缺陷，应优先核对变更或回退稳定基线。',
    source: {
      label: 'SQLAlchemy QueuePool 连接池排查手册',
    },
  },
];

const OK_SLOTS: StatusStripSlot[] = Array.from({ length: 24 }, (_, idx) => ({
  tone: 'ok',
  label: `${String(idx).padStart(2, '0')}:00～${String((idx + 1) % 24).padStart(2, '0')}:00`,
  uptime: 100,
  avgMs: 118 + (idx % 4) * 14,
}));

const ERR_SLOTS: StatusStripSlot[] = Array.from({ length: 20 }, (_, idx) => ({
  tone: idx >= 17 ? 'err' : idx === 14 ? 'warn' : 'ok',
  label: `${String((idx + 4) % 24).padStart(2, '0')}:00～${String((idx + 5) % 24).padStart(2, '0')}:00`,
  uptime: idx >= 17 ? 62.5 : idx === 14 ? 97.1 : 100,
  avgMs: idx >= 17 ? 2480 : idx === 14 ? 1320 : 210,
}));

// 仅在开发模式（import.meta.env.DEV）挂载的组件与 Logo 验收页 /__ui
export default function UiShowcase() {
  const { message } = AntApp.useApp();
  const [readonly, setReadonly] = useState(false);
  const [selectedSite, setSelectedSite] = useState('shop');

  return (
    <div className="ui-showcase">
      <div className="ui-showcase-inner">
        <PageHeader
          title="OpsWarden 组件与品牌展示"
          description="仅在开发环境 /__ui 挂载，用于核验「案卷」风格的 Logo、StatusTag 与 7 个核心组件在亮/深色下的状态与交互。"
          meta={<StatusTag status="investigating" label="阶段 2 验收" />}
          actions={
            <Space>
              <ThemeToggleButton />
              <Button type="primary" onClick={() => message.success('主按钮墨水蓝样式正常')}>
                添加网站
              </Button>
            </Space>
          }
        />

        <section className="ui-showcase-sec">
          <h2 className="ui-showcase-sec-title">1. Logo 与字标（案卷书签 + 荧光划线）</h2>
          <div className="ui-showcase-box">
            <div className="ui-showcase-logo-grid">
              <div className="ui-showcase-logo-cell">
                <BrandMark size={16} />
                <span>16px 彩色</span>
              </div>
              <div className="ui-showcase-logo-cell">
                <BrandMark size={24} />
                <span>24px 彩色</span>
              </div>
              <div className="ui-showcase-logo-cell">
                <BrandMark size={36} />
                <span>36px 彩色</span>
              </div>
              <div className="ui-showcase-logo-cell">
                <BrandMark size={16} mono />
                <span>16px 单色</span>
              </div>
              <div className="ui-showcase-logo-cell">
                <BrandMark size={24} mono />
                <span>24px 单色</span>
              </div>
              <div className="ui-showcase-logo-cell">
                <BrandMark size={36} mono />
                <span>36px 单色</span>
              </div>
              <BrandWordmark size={28} subtitle="自托管 AI 网站守护" />
            </div>
          </div>
        </section>

        <section className="ui-showcase-sec">
          <h2 className="ui-showcase-sec-title">2. StatusTag 与 SeverityTag</h2>
          <div className="ui-showcase-box">
            <div className="ui-showcase-row">
              <StatusTag status="healthy" />
              <StatusTag status="awaiting_approval" />
              <StatusTag status="failed" />
              <StatusTag status="investigating" />
              <StatusTag status="closed" />
              <SeverityTag value="P0" />
              <SeverityTag value="P1" />
              <SeverityTag value="P2" />
              <SeverityTag value="P3" />
            </div>
          </div>
        </section>

        <section className="ui-showcase-sec">
          <h2 className="ui-showcase-sec-title">3. SystemStatus（顶栏系统状态入口与浮层）</h2>
          <div className="ui-showcase-box">
            <div className="ui-showcase-row">
              <SystemStatus
                healthy={true}
                control={{ online: 3, total: 3, active_alerts: 0, pending_approvals: 0, kb_doc_count: 48, kb_version: 'a1b2c3d4', global_readonly: readonly, last_heartbeat_at: '2026-12-10T10:14:00Z' }}
                canWrite={true}
                onToggleGuard={() => setReadonly(v => !v)}
                onOpenCapabilities={() => message.info('已触发打开能力状态抽屉')}
              />
              <SystemStatus
                healthy={true}
                control={{ online: 2, total: 3, demo_agents: true, active_alerts: 2, pending_approvals: 1, kb_doc_count: 48, kb_version: 'a1b2c3d4', global_readonly: readonly, last_heartbeat_at: '2026-12-10T10:14:00Z' }}
                canWrite={true}
                onToggleGuard={() => setReadonly(v => !v)}
                onOpenCapabilities={() => message.info('已触发打开能力状态抽屉')}
              />
              <SystemStatus
                healthy={false}
                control={{ online: 0, total: 3, unavailable: true, kb_doc_count: 48, kb_version: 'a1b2c3d4', global_readonly: false }}
                canWrite={true}
                onToggleGuard={() => setReadonly(v => !v)}
                onOpenCapabilities={() => message.info('已触发打开能力状态抽屉')}
              />
              <SystemStatus
                healthy={null}
                control={{}}
                canWrite={false}
                onToggleGuard={() => {}}
                onOpenCapabilities={() => {}}
              />
            </div>
          </div>
        </section>

        <section className="ui-showcase-sec">
          <h2 className="ui-showcase-sec-title">4. StatusStrip（24 格站点状态条）</h2>
          <div className="ui-showcase-box">
            <StatusStrip
              name="个人博客"
              slots={OK_SLOTS}
              status="healthy"
              selected={selectedSite === 'blog'}
              onSelect={() => setSelectedSite('blog')}
            />
            <StatusStrip
              name="线上商城"
              slots={ERR_SLOTS}
              status="err"
              selected={selectedSite === 'shop'}
              onSelect={() => setSelectedSite('shop')}
            />
            <StatusStrip
              name="新建站点"
              slots={[]}
              status="info"
              selected={selectedSite === 'new'}
              onSelect={() => setSelectedSite('new')}
            />
          </div>
        </section>

        <section className="ui-showcase-sec">
          <h2 className="ui-showcase-sec-title">5. CaseThread + EvidenceMark + CitationRef + MarginNotes</h2>
          <div className="ui-showcase-box">
            <MarginNotes
              notes={MARGIN_NOTES.map(note =>
                note.source
                  ? { ...note, source: { ...note.source, onClick: () => message.info(`打开来源：${note.source?.label}`) } }
                  : note,
              )}
            >
              <div className="reading-prose">
                <CaseThread items={FULL_THREAD} size="full" />
                <div className="ui-showcase-row ui-showcase-mini-row">
                  <span className="type-small">列表行迷你态：</span>
                  <CaseThread items={MINI_THREAD} size="mini" />
                </div>
                <pre className="ui-showcase-log">
                  {'L01  2026-12-10T10:01:15Z WARN  db_pool checkedout=15 overflow=5 size=10\n'}
                  {'L02  2026-12-10T10:01:22Z ERROR '}
                  <EvidenceMark id="E1" animateIndex={0}>QueuePool limit of size 10 overflow 5 reached, connection timed out</EvidenceMark>
                  {'\nL03  2026-12-10T10:01:23Z ERROR '}
                  <EvidenceMark id="E2" animateIndex={1}>upstream timed out (110: Connection timed out) POST /api/orders/checkout 502</EvidenceMark>
                  {'\nL04  2026-12-10T10:01:24Z INFO  '}
                  <EvidenceMark id="E3" animateIndex={2}>container orders-api status=running oom_killed=false restarts=0</EvidenceMark>
                </pre>
              </div>
            </MarginNotes>
          </div>
        </section>
      </div>
    </div>
  );
}
