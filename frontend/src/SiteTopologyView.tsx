import { useEffect, useMemo, useState } from 'react';
import { Button, Space, Tag, Typography } from 'antd';
import {
  ApiOutlined,
  AppstoreOutlined,
  CloudServerOutlined,
  DatabaseOutlined,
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

type NodeTone = 'ok' | 'warn' | 'err' | 'muted';
type LayerKind = 'edge' | 'route' | 'service' | 'infra';

type GraphNode = {
  id: string;
  layer: LayerKind;
  col: number;
  title: string;
  subtitle: string;
  badge?: string;
  tone: NodeTone;
  meta: { label: string; value: string }[];
  askPrompt: string;
};

type GraphEdge = {
  id: string;
  from: string;
  to: string;
  tone: NodeTone;
  label?: string;
};

const INFRA_RE = /(pg|postgres|mysql|mariadb|mongo|redis|milvus|kafka|rabbit|mq|elastic|es|minio|etcd|clickhouse|db|cache|queue)/i;
const EDGE_RE = /(nginx|gateway|ingress|envoy|traefik|haproxy|caddy)/i;

function statusGroupColor(code: string) {
  if (code.startsWith('2')) return 'green';
  if (code.startsWith('3')) return 'blue';
  if (code.startsWith('4')) return 'orange';
  return 'red';
}

function probeTone(probe?: Partial<ProbePoint>, online?: boolean): NodeTone {
  if (probe?.state === 'abnormal' || probe?.timed_out) return 'err';
  if (probe?.state === 'normal') {
    return typeof probe.elapsed_ms === 'number' && probe.elapsed_ms >= 1000 ? 'warn' : 'ok';
  }
  return online ? 'ok' : 'muted';
}

function stripPort(upstream: string) {
  return upstream.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
}

function edgeToneOf(a: NodeTone, b: NodeTone): NodeTone {
  if (a === 'err' || b === 'err') return 'err';
  if (a === 'warn' || b === 'warn') return 'warn';
  if (a === 'muted' && b === 'muted') return 'muted';
  return 'ok';
}

function strokeForTone(tone: NodeTone) {
  if (tone === 'err') return '#ef4444';
  if (tone === 'warn') return '#f59e0b';
  if (tone === 'muted') return '#94a3b8';
  return '#14b8a6';
}

function layerIcon(layer: LayerKind) {
  if (layer === 'edge') return <GlobalOutlined />;
  if (layer === 'route') return <ApiOutlined />;
  if (layer === 'service') return <AppstoreOutlined />;
  return <DatabaseOutlined />;
}

const LAYER_HEADERS: { col: number; label: string }[] = [
  { col: 0, label: '外部入口' },
  { col: 1, label: '网关与路由' },
  { col: 2, label: '应用服务层' },
  { col: 3, label: '数据与中间件' },
];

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
  onAskCopilot,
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
  onAskCopilot?: (question: string) => void;
}) {
  const routes: ManagedRoute[] = topology?.routes || [];
  const composeServices = topology?.compose_services || {};
  const slowMap = useMemo(() => {
    const map = new Map<string, ManagedSlowRoute>();
    (topology?.http?.slow_routes || []).forEach(r => map.set(r.path, r));
    return map;
  }, [topology?.http?.slow_routes]);

  const containerMap = useMemo(() => {
    const map = new Map<string, ManagedContainer>();
    containers.forEach(c => map.set(c.name, c));
    return map;
  }, [containers]);

  const { graphNodes, graphEdges } = useMemo(() => {
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const nodeById = new Map<string, GraphNode>();

    const addNode = (item: GraphNode) => {
      if (!nodeById.has(item.id)) {
        nodeById.set(item.id, item);
        nodes.push(item);
      }
      return nodeById.get(item.id)!;
    };

    const addEdge = (from: string, to: string, label?: string) => {
      const a = nodeById.get(from);
      const b = nodeById.get(to);
      if (!a || !b || from === to) return;
      const id = `${from}=>${to}`;
      if (edges.some(e => e.id === id)) return;
      edges.push({ id, from, to, tone: edgeToneOf(a.tone, b.tone), label });
    };

    // 第 1 层：外部流量与探针入口
    const eTone = probeTone(latestProbe, node?.online);
    const shortUrl = siteUrl ? siteUrl.replace(/^https?:\/\//, '') : '待配置健康检查地址';
    const edgeSubtitle = latestProbe?.http_status
      ? `HTTP ${latestProbe.http_status}${typeof latestProbe.elapsed_ms === 'number' ? ` · ${Math.round(latestProbe.elapsed_ms)}ms` : ''}`
      : node?.online
        ? 'WSS 守护在线'
        : '待采样';
    addNode({
      id: 'edge:probe',
      layer: 'edge',
      col: 0,
      title: '外部流量 / 探针',
      subtitle: edgeSubtitle,
      badge: node?.demo ? '演示' : node?.online ? '在线' : undefined,
      tone: eTone,
      meta: [
        { label: '入口地址', value: shortUrl },
        { label: '探针状态', value: edgeSubtitle },
        { label: 'Agent 通道', value: node?.online ? (node?.demo ? '演示采样同步' : 'WSS 出站在线') : '未在线' },
        { label: '最近心跳', value: node?.last_heartbeat_at ? formatTime(node.last_heartbeat_at) : '—' },
      ],
      askPrompt: `请结合 ${siteName || '当前站点'} 的外部探针状态（${edgeSubtitle}）和入口配置，分析是否存在外部访问异常或抖动。`,
    });

    // 第 2 层：网关与路由节点
    const routeNodes: { id: string; upstreamHost: string }[] = [];
    if (routes.length > 0) {
      routes.slice(0, 4).forEach(route => {
        const slow = slowMap.get(route.path);
        const host = stripPort(route.upstream);
        const targetContainer = containerMap.get(host);
        const rTone: NodeTone =
          targetContainer && targetContainer.status !== 'running'
            ? 'err'
            : slow && slow.p95_seconds >= 1
              ? 'warn'
              : slow && slow.p95_seconds >= 0.4
                ? 'warn'
                : 'ok';
        const id = `route:${route.path}`;
        addNode({
          id,
          layer: 'route',
          col: 1,
          title: route.path,
          subtitle: slow ? `P95 ${Math.round(slow.p95_seconds * 1000)}ms` : `→ ${host}`,
          badge: 'Nginx',
          tone: rTone,
          meta: [
            { label: '路由路径', value: route.path },
            { label: '反代上游', value: route.upstream },
            { label: 'P95 延迟', value: slow ? `${slow.p95_seconds.toFixed(3)}s (${slow.samples} 次)` : '待统计' },
            { label: '上游占比', value: typeof slow?.upstream_fraction === 'number' ? `${Math.round(slow.upstream_fraction * 100)}%` : '—' },
          ],
          askPrompt: `请排查 ${siteName || '当前站点'} 的网关路由 ${route.path}（上游 ${route.upstream}${slow ? `，P95 ${slow.p95_seconds.toFixed(3)}s` : ''}）的延迟与错误分布。`,
        });
        routeNodes.push({ id, upstreamHost: host });
        addEdge('edge:probe', id);
      });
    } else {
      const gatewayContainer = containers.find(c => EDGE_RE.test(c.name));
      const gwTone: NodeTone = gatewayContainer
        ? gatewayContainer.status === 'running'
          ? 'ok'
          : 'err'
        : node?.online
          ? 'ok'
          : 'muted';
      const id = 'route:nginx';
      addNode({
        id,
        layer: 'route',
        col: 1,
        title: gatewayContainer?.name || 'Nginx 网关',
        subtitle: dependencies?.length ? `${dependencies.length} 条登记依赖` : '等待自动发现路由',
        badge: 'Proxy',
        tone: gwTone,
        meta: [
          { label: '网关节点', value: gatewayContainer?.name || 'Nginx 反向代理' },
          { label: '运行状态', value: gatewayContainer ? gatewayContainer.status : node?.online ? '在线' : '未知' },
        ],
        askPrompt: `请检查 ${siteName || '当前站点'} 的 Nginx 网关配置与上游健康状态。`,
      });
      routeNodes.push({ id, upstreamHost: '' });
      addEdge('edge:probe', id);
    }

    // 收集应用服务层（Col 2）与数据/中间件层（Col 3）
    const serviceNames = new Set<string>();
    const infraNames = new Set<string>();

    const classify = (name: string) => {
      if (!name || EDGE_RE.test(name)) return;
      if (INFRA_RE.test(name)) infraNames.add(name);
      else serviceNames.add(name);
    };

    containers.forEach(c => classify(c.name));
    routes.forEach(r => classify(stripPort(r.upstream)));
    Object.entries(composeServices).forEach(([svc, deps]) => {
      classify(svc);
      deps.forEach(d => classify(d));
    });
    (dependencies || []).forEach(dep => {
      classify(dep.source);
      classify(dep.target);
    });

    if (serviceNames.size === 0 && !containers.length) {
      serviceNames.add('app-service');
    }

    const buildContainerNode = (name: string, layer: 'service' | 'infra', col: number) => {
      const c = containerMap.get(name);
      const tone: NodeTone = c
        ? c.status === 'running'
          ? (c.restarts || 0) >= 2
            ? 'warn'
            : 'ok'
          : 'err'
        : node?.online
          ? 'ok'
          : 'muted';
      const statusText = c
        ? c.status === 'running'
          ? `运行中${c.restarts ? ` · 重启 ${c.restarts}` : ''}`
          : `${c.status}${c.oom_killed ? ' · OOM' : ''}${typeof c.exit_code === 'number' && c.exit_code !== 0 ? ` (${c.exit_code})` : ''}`
        : layer === 'infra'
          ? '下游依赖'
          : '待采集';
      const deps = composeServices[name] || (dependencies || []).filter(d => d.source === name).map(d => d.target);
      const id = `${layer}:${name}`;
      addNode({
        id,
        layer,
        col,
        title: name,
        subtitle: statusText,
        badge: c?.oom_killed ? 'OOM' : c && c.status !== 'running' ? '异常' : undefined,
        tone,
        meta: [
          { label: layer === 'infra' ? '基础设施组件' : '容器 / 服务名', value: name },
          { label: '运行态', value: c ? c.status : '拓扑声明' },
          { label: '重启 / 退出', value: c ? `重启 ${c.restarts ?? 0} 次${typeof c.exit_code === 'number' && c.exit_code !== 0 ? ` · Exit ${c.exit_code}` : ''}` : '—' },
          { label: '下游依赖', value: deps.length ? deps.join(', ') : '无下游依赖' },
        ],
        askPrompt: `请结合日志、指标和拓扑关系，排查 ${siteName || '当前站点'} 中的节点 ${name}（当前状态：${statusText}）是否存在故障或性能隐患。`,
      });
      return id;
    };

    const serviceIds = new Map<string, string>();
    Array.from(serviceNames).slice(0, 4).forEach(name => {
      serviceIds.set(name, buildContainerNode(name, 'service', 2));
    });

    const infraIds = new Map<string, string>();
    Array.from(infraNames).slice(0, 4).forEach(name => {
      infraIds.set(name, buildContainerNode(name, 'infra', 3));
    });

    // 若没有任何识别出的基础设施节点，从技术栈标签补一个只读基础设施节点让架构图饱满真实
    if (infraIds.size === 0 && techTags?.length) {
      const dbTag = techTags.find(t => INFRA_RE.test(t));
      if (dbTag) {
        infraIds.set(dbTag, buildContainerNode(dbTag, 'infra', 3));
      }
    }

    // 连线：Route -> Service
    const allServiceIds = Array.from(serviceIds.values());
    routeNodes.forEach(({ id: routeId, upstreamHost }) => {
      const matched = upstreamHost ? serviceIds.get(upstreamHost) : undefined;
      if (matched) {
        addEdge(routeId, matched);
      } else if (allServiceIds.length > 0) {
        allServiceIds.forEach(sId => addEdge(routeId, sId));
      }
    });

    // 连线：Service -> Infra（优先按 compose_services / dependencies，缺省连到全部下游）
    let serviceToInfraCount = 0;
    serviceIds.forEach((sId, svcName) => {
      const declaredDeps = new Set<string>([
        ...(composeServices[svcName] || []),
        ...(dependencies || []).filter(d => d.source === svcName).map(d => d.target),
      ]);
      declaredDeps.forEach(target => {
        const infraId = infraIds.get(target);
        if (infraId) {
          addEdge(sId, infraId);
          serviceToInfraCount++;
        }
      });
    });

    if (serviceToInfraCount === 0 && infraIds.size > 0 && allServiceIds.length > 0) {
      allServiceIds.forEach(sId => {
        infraIds.forEach(iId => addEdge(sId, iId));
      });
    }

    return { graphNodes: nodes, graphEdges: edges };
  }, [routes, composeServices, slowMap, containerMap, containers, dependencies, latestProbe, node, siteUrl, siteName, techTags]);

  const [selectedId, setSelectedId] = useState<string>('edge:probe');

  useEffect(() => {
    const errNode = graphNodes.find(n => n.tone === 'err');
    const warnNode = graphNodes.find(n => n.tone === 'warn');
    setSelectedId((errNode || warnNode || graphNodes[1] || graphNodes[0])?.id || 'edge:probe');
  }, [siteName, graphNodes.length]);

  const selectedNode = graphNodes.find(n => n.id === selectedId) || graphNodes[0];

  // 计算每列节点及坐标（逻辑画布 960 x H）
  const activeCols = useMemo(() => {
    const present = [0, 1, 2, 3].filter(c => graphNodes.some(n => n.col === c));
    return present.length ? present : [0, 1, 2];
  }, [graphNodes]);

  const colGroups = useMemo(
    () => activeCols.map(col => ({ col, nodes: graphNodes.filter(n => n.col === col) })),
    [activeCols, graphNodes],
  );

  const maxRows = Math.max(1, ...colGroups.map(g => g.nodes.length));
  const vbW = 960;
  const headerH = 30;
  const rowGap = 76;
  const vbH = Math.max(210, headerH + maxRows * rowGap + 24);
  const nodeW = activeCols.length === 4 ? 192 : 220;
  const nodeH = 58;

  const positions = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    const padX = 16;
    const usableW = vbW - padX * 2 - nodeW;
    const stepX = activeCols.length > 1 ? usableW / (activeCols.length - 1) : 0;
    colGroups.forEach((group, colIdx) => {
      const x = padX + colIdx * stepX;
      const bodyH = vbH - headerH - 12;
      const totalH = group.nodes.length * nodeH + Math.max(0, group.nodes.length - 1) * 16;
      const startY = headerH + Math.max(8, (bodyH - totalH) / 2);
      group.nodes.forEach((n, rIdx) => {
        map.set(n.id, { x, y: startY + rIdx * (nodeH + 16) });
      });
    });
    return map;
  }, [colGroups, activeCols.length, vbH, nodeW]);

  const connectedEdges = useMemo(() => {
    if (!selectedNode) return new Set<string>();
    return new Set(
      graphEdges.filter(e => e.from === selectedNode.id || e.to === selectedNode.id).map(e => e.id),
    );
  }, [graphEdges, selectedNode]);

  const runningCount = containers.filter(c => c.status === 'running').length;

  return (
    <div className="ops-topo-wrap">
      {/* 顶部架构图例与摘要 */}
      <div className="ops-topo-toolbar">
        <div className="ops-topo-stats">
          <span>{activeCols.length} 层架构</span>
          <span>·</span>
          <span>{graphNodes.length} 个节点</span>
          <span>·</span>
          <span>{graphEdges.length} 条链路</span>
        </div>
        <div className="ops-topo-legend">
          <span><i className="ops-topo-dot is-ok" /> 正常</span>
          <span><i className="ops-topo-dot is-warn" /> 慢退化</span>
          <span><i className="ops-topo-dot is-err" /> 异常</span>
        </div>
      </div>

      {/* 多层 SVG 贝塞尔连线 + 精确定位节点画布 */}
      <div className="ops-topo-stage" role="group" aria-label="多层服务架构拓扑图">
        <div className="ops-topo-stage-inner" style={{ aspectRatio: `${vbW} / ${vbH}` }}>
          <svg viewBox={`0 0 ${vbW} ${vbH}`} className="ops-topo-svg-layer" aria-hidden="true">
            <defs>
              {(['ok', 'warn', 'err', 'muted'] as NodeTone[]).map(tone => (
                <marker
                  key={tone}
                  id={`arrow-${tone}`}
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill={strokeForTone(tone)} />
                </marker>
              ))}
            </defs>

            {/* 分层列底带与标题 */}
            {colGroups.map((group, idx) => {
              const firstPos = positions.get(group.nodes[0]?.id);
              const x = firstPos ? firstPos.x : 24 + idx * 220;
              const header = LAYER_HEADERS.find(h => h.col === group.col)?.label || '';
              return (
                <g key={group.col}>
                  <rect
                    x={x - 8}
                    y={4}
                    width={nodeW + 16}
                    height={vbH - 8}
                    rx={12}
                    className="ops-topo-lane-bg"
                  />
                  <text x={x + nodeW / 2} y={22} textAnchor="middle" className="ops-topo-lane-title">
                    {header}
                  </text>
                </g>
              );
            })}

            {/* 平滑三次贝塞尔链路连线 */}
            {graphEdges.map(edge => {
              const p1 = positions.get(edge.from);
              const p2 = positions.get(edge.to);
              if (!p1 || !p2) return null;
              const x1 = p1.x + nodeW;
              const y1 = p1.y + nodeH / 2;
              const x2 = p2.x - 4;
              const y2 = p2.y + nodeH / 2;
              const dx = Math.max(28, (x2 - x1) * 0.48);
              const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
              const highlighted = connectedEdges.size === 0 || connectedEdges.has(edge.id);
              return (
                <g key={edge.id} opacity={highlighted ? 1 : 0.28}>
                  <path
                    d={d}
                    fill="none"
                    stroke={strokeForTone(edge.tone)}
                    strokeWidth={highlighted ? 2.1 : 1.5}
                    className={`ops-topo-bezier ${edge.tone === 'err' ? 'is-err' : ''}`}
                    markerEnd={`url(#arrow-${edge.tone})`}
                  />
                </g>
              );
            })}
          </svg>

          {/* 精确定位的可点击节点卡 */}
          {graphNodes.map(item => {
            const pos = positions.get(item.id);
            if (!pos) return null;
            const isSelected = selectedNode?.id === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={isSelected}
                className={`ops-topo-card is-${item.tone} ${isSelected ? 'is-selected' : ''}`}
                style={{
                  left: `${(pos.x / vbW) * 100}%`,
                  top: `${(pos.y / vbH) * 100}%`,
                  width: `${(nodeW / vbW) * 100}%`,
                  height: `${(nodeH / vbH) * 100}%`,
                }}
                onClick={() => setSelectedId(item.id)}
              >
                <div className="ops-topo-card-top">
                  <span className="ops-topo-card-icon">{layerIcon(item.layer)}</span>
                  <strong title={item.title}>{item.title}</strong>
                  <span className={`ops-topo-dot is-${item.tone}`} />
                </div>
                <div className="ops-topo-card-sub mono">
                  <span title={item.subtitle}>{item.subtitle}</span>
                  {item.badge && <em className={`ops-topo-mini-badge is-${item.tone}`}>{item.badge}</em>}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 选中节点实时检视面板 */}
      {selectedNode && (
        <div className="ops-topo-inspector">
          <div className="ops-topo-inspector-head">
            <Space size={8} wrap>
              <span className={`ops-topo-dot is-${selectedNode.tone}`} />
              <span>
                节点详情 · <strong>{selectedNode.title}</strong>
              </span>
              {topology?.state_hash && (
                <Typography.Text code className="ops-hash-pill" copyable={{ text: topology.state_hash }}>
                  state_hash: {topology.state_hash.slice(0, 18)}…
                </Typography.Text>
              )}
            </Space>
            {onAskCopilot && (
              <Button
                size="small"
                type="link"
                icon={<RobotOutlined />}
                style={{ paddingInline: 4 }}
                onClick={() => onAskCopilot(selectedNode.askPrompt)}
              >
                AI 排查该节点
              </Button>
            )}
          </div>
          <div className="ops-meta-grid">
            {selectedNode.meta.map(cell => (
              <div key={cell.label} className="ops-meta-cell">
                <span>{cell.label}</span>
                <strong className="mono">{cell.value}</strong>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 常驻白名单容器速览 */}
      {showContainerList && containers.length > 0 && (
        <div className="ops-topo-containers">
          <div className="v2-sub-title">
            <CloudServerOutlined style={{ marginRight: 6 }} />
            容器运行态总览 ({runningCount}/{containers.length} 运行中)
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
      <Space wrap size={6} style={{ marginBottom: 12 }}>
        {typeof httpStats?.p95_seconds === 'number' && (
          <Tag color="blue" className="mono">全局 P95 {Math.round(httpStats.p95_seconds * 1000)} ms</Tag>
        )}
        {typeof httpStats?.p99_seconds === 'number' && (
          <Tag color="purple" className="mono">P99 {Math.round(httpStats.p99_seconds * 1000)} ms</Tag>
        )}
        {typeof httpStats?.samples === 'number' && <Tag className="mono">样本 {httpStats.samples}</Tag>}
        {httpStats?.status_codes &&
          Object.entries(httpStats.status_codes).map(([code, count]) => (
            <Tag key={code} color={statusGroupColor(code)} className="mono">
              HTTP {code}: {count}
            </Tag>
          ))}
      </Space>

      <div className="ops-slow-legend">
        <span><i className="ops-slow-swatch is-upstream" /> 上游应用 / DB 耗时</span>
        <span><i className="ops-slow-swatch is-gateway" /> 网关 / 网络耗时</span>
      </div>

      <div className="ops-slow-list">
        {slowRoutes.slice(0, 8).map(row => {
          const widthPct = Math.max(12, Math.round((row.p95_seconds / maxP95) * 100));
          const tone = row.p95_seconds >= 1 ? 'err' : row.p95_seconds >= 0.4 ? 'warn' : 'ok';
          const upPct = typeof row.upstream_fraction === 'number' ? Math.round(row.upstream_fraction * 100) : null;
          const upWidth = upPct !== null ? Math.max(6, Math.round((widthPct * upPct) / 100)) : widthPct;
          const gwWidth = Math.max(0, widthPct - upWidth);
          const ms = Math.round(row.p95_seconds * 1000);
          const hint =
            upPct === null
              ? '暂缺上游耗时字段'
              : upPct >= 80
                ? `上游占 ${upPct}% · 瓶颈在后端应用或数据库`
                : upPct <= 35
                  ? `上游占 ${upPct}% · 建议排查网关与网络层`
                  : `上游占 ${upPct}% · 网关与上游均衡分担`;
          return (
            <div key={row.path} className="ops-slow-item">
              <div className="ops-slow-top">
                <div className="ops-slow-path">
                  <code>{row.path}</code>
                  <span className="muted mono">{row.samples} 次</span>
                </div>
                <Space size={6}>
                  <Tag color={tone === 'err' ? 'red' : tone === 'warn' ? 'orange' : 'green'} className="mono" style={{ marginInlineEnd: 0 }}>
                    {ms >= 1000 ? `${row.p95_seconds.toFixed(2)}s` : `${ms} ms`}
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
                <div className={`ops-slow-seg-up is-${tone}`} style={{ width: `${upWidth}%` }} />
                {gwWidth > 0 && <div className="ops-slow-seg-gw" style={{ width: `${gwWidth}%` }} />}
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
