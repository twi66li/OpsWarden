import { Fragment, useEffect, useMemo, useState } from 'react';
import { Button, Space, Tag, Typography } from 'antd';
import {
  ApiOutlined,
  ArrowRightOutlined,
  CloudServerOutlined,
  ContainerOutlined,
  GlobalOutlined,
  RobotOutlined,
} from '@ant-design/icons';
import { formatTime } from './api';
import type {
  ManagedContainer,
  ManagedHttpStats,
  ManagedNode,
  ManagedRoute,
  ManagedSlowRoute,
  ManagedTopologyData,
} from './managedTypes';
import type { ProbePoint, Site } from './types';

type TopoNodeKey = 'edge' | 'nginx' | 'cluster';
type NodeTone = 'ok' | 'warn' | 'err' | 'muted';

function statusGroupColor(code: string) {
  if (code.startsWith('2')) return 'green';
  if (code.startsWith('3')) return 'blue';
  if (code.startsWith('4')) return 'orange';
  return 'red';
}

function probeTone(probe?: Partial<ProbePoint>, online?: boolean): NodeTone {
  if (probe?.state === 'abnormal' || probe?.timed_out) return 'err';
  if (probe?.state === 'normal') {
    return typeof probe.elapsed_ms === 'number' && probe.elapsed_ms >= 1200 ? 'warn' : 'ok';
  }
  return online ? 'ok' : 'muted';
}

export function SiteTopologyGraph({
  siteName,
  siteUrl,
  latestProbe,
  node,
  topology,
  containers,
  dependencies,
  techTags,
  showContainerList = true,
}: {
  siteName?: string;
  siteUrl?: string;
  latestProbe?: Partial<ProbePoint>;
  node?: ManagedNode;
  topology?: ManagedTopologyData;
  containers: ManagedContainer[];
  dependencies?: Site['dependencies'];
  techTags?: string[];
  showContainerList?: boolean;
}) {
  const [selected, setSelected] = useState<TopoNodeKey>('nginx');
  const routes: ManagedRoute[] = topology?.routes || [];
  const composeEntries = Object.entries(topology?.compose_services || {});
  const runningCount = containers.filter(c => c.status === 'running').length;
  const hasAbnormalContainer = containers.some(c => c.status !== 'running');
  const hasOom = containers.some(c => c.oom_killed);

  useEffect(() => {
    if (hasAbnormalContainer) setSelected('cluster');
  }, [hasAbnormalContainer, siteName]);

  const edgeTone = probeTone(latestProbe, node?.online);
  const nginxTone: NodeTone = routes.length > 0 ? 'ok' : node?.online ? 'warn' : 'muted';
  const clusterTone: NodeTone =
    containers.length === 0 ? (node?.online ? 'warn' : 'muted') : hasAbnormalContainer ? 'err' : 'ok';

  const nodes = useMemo(
    () => [
      {
        key: 'edge' as const,
        title: '外部入口与探针',
        icon: <GlobalOutlined />,
        tone: edgeTone,
        subtitle: latestProbe?.http_status
          ? `HTTP ${latestProbe.http_status}${typeof latestProbe.elapsed_ms === 'number' ? ` · ${Math.round(latestProbe.elapsed_ms)}ms` : ''}`
          : latestProbe?.state === 'normal'
            ? '探针正常'
            : latestProbe?.state === 'abnormal'
              ? '探针异常'
              : siteUrl
                ? '已配置探针地址'
                : '待配置入口地址',
      },
      {
        key: 'nginx' as const,
        title: 'Nginx 反向代理',
        icon: <ApiOutlined />,
        tone: nginxTone,
        subtitle: routes.length
          ? `${routes.length} 条反代路由`
          : dependencies?.length
            ? `${dependencies.length} 条手工依赖`
            : '等待自动发现路由',
      },
      {
        key: 'cluster' as const,
        title: '白名单容器集群',
        icon: <ContainerOutlined />,
        tone: clusterTone,
        subtitle: containers.length
          ? `${runningCount}/${containers.length} 运行中${hasOom ? ' · OOM' : ''}`
          : node?.online
            ? 'Agent 在线 · 0 容器'
            : '尚未采集容器',
      },
    ],
    [
      edgeTone,
      nginxTone,
      clusterTone,
      latestProbe,
      siteUrl,
      routes.length,
      dependencies?.length,
      containers.length,
      runningCount,
      hasOom,
      node?.online,
    ],
  );

  const flowStroke = (left: NodeTone, right: NodeTone) =>
    left === 'err' || right === 'err'
      ? 'var(--err)'
      : left === 'warn' || right === 'warn'
        ? 'var(--warn)'
        : 'var(--accent)';

  return (
    <div className="ops-topo-wrap">
      {/* 可点击 3 节点流动连线图 */}
      <div className="ops-topo-canvas" role="group" aria-label="站点拓扑节点图">
        {nodes.map((item, idx) => (
          <Fragment key={item.key}>
            <button
              type="button"
              className={`ops-topo-node is-${item.tone} ${selected === item.key ? 'is-selected' : ''}`}
              aria-pressed={selected === item.key}
              onClick={() => setSelected(item.key)}
            >
              <div className="ops-topo-node-head">
                <span className="ops-topo-node-icon">{item.icon}</span>
                <strong>{item.title}</strong>
                <span className={`ops-topo-dot is-${item.tone}`} />
              </div>
              <div className="ops-topo-node-sub mono">{item.subtitle}</div>
            </button>
            {idx < nodes.length - 1 && (
              <div className="ops-topo-arrow" aria-hidden="true">
                <svg className="ops-topo-svg-h" viewBox="0 0 64 20" preserveAspectRatio="none">
                  <line
                    x1="2"
                    y1="10"
                    x2="54"
                    y2="10"
                    stroke={flowStroke(item.tone, nodes[idx + 1].tone)}
                    strokeWidth="2"
                    className={`ops-flow-line ${item.tone === 'err' || nodes[idx + 1].tone === 'err' ? 'is-slow' : ''}`}
                  />
                  <polygon points="54,5 62,10 54,15" fill={flowStroke(item.tone, nodes[idx + 1].tone)} />
                </svg>
                <svg className="ops-topo-svg-v" viewBox="0 0 20 26" preserveAspectRatio="none">
                  <line
                    x1="10"
                    y1="2"
                    x2="10"
                    y2="18"
                    stroke={flowStroke(item.tone, nodes[idx + 1].tone)}
                    strokeWidth="2"
                    className="ops-flow-line"
                  />
                  <polygon points="5,18 15,18 10,25" fill={flowStroke(item.tone, nodes[idx + 1].tone)} />
                </svg>
              </div>
            )}
          </Fragment>
        ))}
      </div>

      {/* 节点元数据检查器 */}
      <div className="ops-topo-inspector">
        <div className="ops-topo-inspector-head">
          <span>
            节点详情 ·{' '}
            <strong>{nodes.find(n => n.key === selected)?.title}</strong>
          </span>
          {topology?.state_hash && (
            <Typography.Text code className="ops-hash-pill" copyable={{ text: topology.state_hash }}>
              state_hash: {topology.state_hash.slice(0, 18)}…
            </Typography.Text>
          )}
        </div>

        {selected === 'edge' && (
          <div className="ops-meta-grid">
            <div className="ops-meta-cell">
              <span>健康检查入口</span>
              <strong className="mono">{siteUrl || '未填写'}</strong>
            </div>
            <div className="ops-meta-cell">
              <span>最近探针结果</span>
              <strong className="mono">
                {latestProbe?.http_status
                  ? `HTTP ${latestProbe.http_status}`
                  : latestProbe?.timed_out
                    ? '请求超时'
                    : latestProbe?.state || '待采样'}
                {typeof latestProbe?.elapsed_ms === 'number' ? ` (${Math.round(latestProbe.elapsed_ms)}ms)` : ''}
              </strong>
            </div>
            <div className="ops-meta-cell">
              <span>Node Agent 通道</span>
              <strong className="mono">
                {node?.online ? 'WSS 出站在线' : node?.provisioned ? '离线待重连' : '未接入'}
                {node?.last_heartbeat_at ? ` · ${formatTime(node.last_heartbeat_at)}` : ''}
              </strong>
            </div>
            <div className="ops-meta-cell">
              <span>防漂移状态指纹</span>
              <strong className="mono">{topology?.state_hash ? topology.state_hash.slice(0, 24) : '待 Agent 上报'}</strong>
            </div>
          </div>
        )}

        {selected === 'nginx' && (
          <div className="ops-topo-detail-stack">
            {routes.length > 0 ? (
              <div className="v2-route-list">
                {routes.map(route => (
                  <div key={`${route.path}-${route.upstream}`} className="v2-route-item">
                    <code>{route.path}</code>
                    <ArrowRightOutlined className="muted" />
                    <code>{route.upstream}</code>
                  </div>
                ))}
              </div>
            ) : dependencies && dependencies.length > 0 ? (
              <div className="v2-route-list">
                {dependencies.map((dep, idx) => (
                  <div key={idx} className="v2-route-item">
                    <code>{dep.source}</code>
                    <ArrowRightOutlined className="muted" />
                    <code>{dep.target}</code>
                    {dep.note && <span className="muted">· {dep.note}</span>}
                  </div>
                ))}
              </div>
            ) : (
              <Typography.Text type="secondary">接入 Agent 并配置 Nginx 路径后自动发现反代路由拓扑</Typography.Text>
            )}
            {composeEntries.length > 0 && (
              <div className="v2-compose-deps">
                {composeEntries.map(([svc, deps]) => (
                  <Tag key={svc}>
                    {svc}
                    {deps.length ? ` → ${deps.join(', ')}` : ''}
                  </Tag>
                ))}
              </div>
            )}
          </div>
        )}

        {selected === 'cluster' && (
          <div className="ops-topo-detail-stack">
            {composeEntries.length > 0 && (
              <div className="ops-meta-grid">
                {composeEntries.map(([svc, deps]) => (
                  <div key={svc} className="ops-meta-cell">
                    <span>Compose 服务</span>
                    <strong className="mono">
                      {svc}
                      {deps.length ? ` → ${deps.join(', ')}` : ' (无下游依赖)'}
                    </strong>
                  </div>
                ))}
              </div>
            )}
            {techTags && techTags.length > 0 && containers.length === 0 && (
              <Space wrap size={6}>
                {techTags.map(tag => (
                  <Tag key={tag}>{tag}</Tag>
                ))}
              </Space>
            )}
            {containers.length === 0 && !composeEntries.length && (
              <Typography.Text type="secondary">尚未采集白名单容器与 Compose 服务清单</Typography.Text>
            )}
          </div>
        )}
      </div>

      {/* 常驻白名单容器速览，无需切换节点即可直接看到故障容器 */}
      {showContainerList && containers.length > 0 && (
        <div className="ops-topo-containers">
          <div className="v2-sub-title">
            <CloudServerOutlined style={{ marginRight: 6 }} />
            白名单容器状态 ({runningCount}/{containers.length})
          </div>
          <div className="v2-container-grid">
            {containers.map(c => {
              const ok = c.status === 'running';
              return (
                <div key={c.name} className={`v2-container-card ${ok ? 'is-ok' : 'is-err'}`}>
                  <div className="v2-container-top">
                    <span className="mono">{c.name}</span>
                    <Tag color={ok ? 'green' : 'red'}>{c.status}</Tag>
                  </div>
                  <div className="v2-container-meta">
                    <span>重启 {c.restarts ?? 0} 次</span>
                    {c.oom_killed && <Tag color="red">OOM</Tag>}
                    {typeof c.exit_code === 'number' && c.exit_code !== 0 && <span>Exit {c.exit_code}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function SlowRoutesBarList({
  httpStats,
  slowRoutes,
  onAskCopilot,
}: {
  httpStats?: ManagedHttpStats;
  slowRoutes: ManagedSlowRoute[];
  onAskCopilot?: (row: ManagedSlowRoute) => void;
}) {
  const maxP95 = Math.max(...slowRoutes.map(r => r.p95_seconds), 0.1);

  return (
    <div className="v2-perf-wrap">
      <Space wrap size={8} style={{ marginBottom: 10 }}>
        {typeof httpStats?.p95_seconds === 'number' && (
          <Tag color="blue">全局 P95: {httpStats.p95_seconds.toFixed(3)}s</Tag>
        )}
        {typeof httpStats?.p99_seconds === 'number' && (
          <Tag color="purple">全局 P99: {httpStats.p99_seconds.toFixed(3)}s</Tag>
        )}
        {typeof httpStats?.samples === 'number' && <Tag>样本: {httpStats.samples}</Tag>}
        {httpStats?.status_codes &&
          Object.entries(httpStats.status_codes).map(([code, count]) => (
            <Tag key={code} color={statusGroupColor(code)}>
              {code}: {count}
            </Tag>
          ))}
      </Space>

      <div className="ops-slow-list">
        {slowRoutes.slice(0, 8).map(row => {
          const widthPct = Math.max(8, Math.round((row.p95_seconds / maxP95) * 100));
          const tone = row.p95_seconds >= 1 ? 'err' : row.p95_seconds >= 0.4 ? 'warn' : 'ok';
          const upPct = typeof row.upstream_fraction === 'number' ? Math.round(row.upstream_fraction * 100) : null;
          const hint =
            upPct === null
              ? '无上游耗时字段'
              : upPct >= 80
                ? `上游占 ${upPct}% · 瓶颈在后端应用/数据库`
                : upPct <= 35
                  ? `上游占 ${upPct}% · 建议排查网关/网络层`
                  : `上游占 ${upPct}% · 网关与后端均有耗时`;
          return (
            <div key={row.path} className="ops-slow-item">
              <div className="ops-slow-top">
                <div className="ops-slow-path">
                  <code>{row.path}</code>
                  <span className="muted mono">{row.samples} 次采样</span>
                </div>
                <Space size={6}>
                  <Tag color={tone === 'err' ? 'red' : tone === 'warn' ? 'orange' : 'green'} className="mono">
                    P95 {row.p95_seconds.toFixed(3)}s
                  </Tag>
                  {onAskCopilot && (
                    <Button
                      size="small"
                      type="link"
                      icon={<RobotOutlined />}
                      style={{ paddingInline: 4 }}
                      onClick={() => onAskCopilot(row)}
                    >
                      问助手
                    </Button>
                  )}
                </Space>
              </div>
              <div className="ops-slow-track" aria-hidden="true">
                <div className={`ops-slow-fill is-${tone}`} style={{ width: `${widthPct}%` }} />
              </div>
              <div className="ops-slow-foot mono">
                <span>{hint}</span>
                {upPct !== null && <span>upstream {upPct}%</span>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
