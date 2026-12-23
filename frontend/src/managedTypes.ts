export type ManagedContainer = {
  name: string;
  status: string;
  restarts?: number;
  oom_killed?: boolean;
  exit_code?: number;
};

export type ManagedNode = {
  online: boolean;
  provisioned: boolean;
  demo?: boolean;
  metrics?: { cpu_pct?: number; mem_pct?: number; disk_pct?: number };
  containers?: ManagedContainer[];
  last_heartbeat_at?: string | null;
};

export type MetricAnomaly = {
  at: string;
  value: number;
  label: string;
};

export type MetricSeriesItem = {
  name: string;
  unit?: string;
  color: string;
  points: [string, number][];
  anomalies?: MetricAnomaly[];
  gap_starts?: string[];
  mean?: number;
  samples?: number;
};

export type MetricPanelData = {
  title: string;
  unit: string;
  series: MetricSeriesItem[];
};

export type SiteMetricsSeriesResponse = {
  site_id: string;
  range: '30m' | '1h' | '2h' | '24h' | '7d';
  source: 'live' | 'replay' | 'demo';
  demo?: boolean;
  from: string;
  until: string;
  panels: {
    cpu: MetricPanelData;
    memory: MetricPanelData;
    latency: MetricPanelData;
    disk: MetricPanelData;
  };
};

export type ManagedRoute = {
  path: string;
  upstream: string;
};

export type ManagedTopologyData = {
  http?: ManagedHttpStats;
  state_hash?: string;
  routes?: ManagedRoute[];
  compose_services?: Record<string, string[]>;
  containers?: ManagedContainer[];
};

export type ManagedTopology = {
  data?: ManagedTopologyData;
  updated_at?: string;
};

export type ManagedSlowRoute = {
  path: string;
  samples: number;
  p95_seconds: number;
  upstream_fraction: number | null;
};

export type ManagedHttpStats = {
  samples?: number;
  status_codes?: Record<string, number>;
  p95_seconds?: number | null;
  p99_seconds?: number | null;
  from?: string | null;
  until?: string | null;
  slow_routes?: ManagedSlowRoute[];
};

export type ManagedTelemetryEvidence = {
  metrics?: { cpu_pct?: number; mem_pct?: number; disk_pct?: number };
  http?: ManagedHttpStats;
  topology?: ManagedTopologyData;
};

export type ManagedTicket = {
  id: string;
  incident_id?: string;
  action: string;
  params: { target?: string; use_previous?: boolean };
  expected_state_hash: string;
  status: string;
  decided_by?: string | null;
  expires_at?: string;
  result: { trace?: Record<string, unknown>[]; proposal?: {reason:string; path:string; evidence:{evidence_id:string;quote:string}[]} };
};

export type ManagedIncident = {
  memory_below_since?:string;
  investigation?:{status:string;reason?:string;reads:{at:string;tool:string;message:string;excerpt?:string}[]};
  related_threads?:string[];check_path?:string;metric?:string;
  id: string;
  site_id: string;
  site_name: string;
  kind?: string;
  classification: string;
  severity: string;
  status: string;
  opened_at?: string;
  resolved_at?: string | null;
  case_id?: string | null;
  email_sent: boolean;
  demo?: boolean;
  notices?: {phase:string; status:string; attempts:number; error:string; updated_at:string}[];
  snapshot_available?: boolean;
  report?: { summary?: string; missing_info?:string[] };
  ticket?: ManagedTicket | null;
  ticket_status?: string | null;
  probe?: Record<string, unknown>;
  evidence?: { id: string; label: string; text: string; source_kind?: string }[];
};

export function incidentAction(incident: ManagedIncident, canWrite: boolean) {
  const fault = '/managed?incident=' + encodeURIComponent(incident.id);
  if ((incident.ticket?.status ?? incident.ticket_status) === 'pending') return {label:'查看审批', to:fault};
  if (canWrite && ['agent_offline','unreachable'].includes(incident.kind || '')) {
    return {label:'检查 Agent 连接', to:'/observability/collect?site=' + encodeURIComponent(incident.site_id)};
  }
  return {label:'查看故障', to:fault};
}

type IncidentEvidenceCoverage = {
  from:string|null; until:string|null; samples:number; gaps:string[];
};

export type IncidentSnapshot = {
  rule?: {metric: string; path: string; value: number | null; samples: number};
  incident_id: string; site_id: string; from: string; until: string; captured_at: string;
  probes: {collected_at:string; state:string; http_status?:number; elapsed_ms?:number}[];
  logs: {source:string; status:string; reason:string; lines:{at:string; text:string}[]}[];
  http_evidence?: {
    window: {from:string; until:string}; path:string;
    instance: {name:string; instance_id:string; image_id:string}|null;
    gateway: IncidentEvidenceCoverage & {status_codes?:Record<string,number>; p95_ms?:number|null; latency_samples?:number};
    application: IncidentEvidenceCoverage;
    containers: IncidentEvidenceCoverage;
  };
};

export type TenantCredentials = Record<'model' | 'smtp', { configured: boolean }>;

export const MANAGED_API = '/api/managed';

export const MANAGED_ACTIONS: Record<string, string> = {
  restart_container: '重启容器',
  reload_nginx_safe: '恢复网关配置并重载',
  rollback_container: '回退容器镜像',
  cleanup_temp_logs: '隔离过期归档日志',
};

export const MANAGED_STATES: Record<string, string> = {
  open: '排查中',
  awaiting_approval: '待审批',
  needs_review: '待人工核查',
  pending: '待审批',
  queued: '已批准，等待执行',
  running: '执行中',
  resolved: '已恢复',
  succeeded: '复测通过',
  awaiting_metric:'待原指标复测',
  stale: '现场已变化',
  failed: '处置失败',
  rolled_back: '已回滚',
  uncertain: '结果待核实',
  expired: '已过期',
  rejected: '已拒绝',
  blocked: '已拦截',
};

export function managedStateLabel(value?: string) {
  if (!value) return '未知';
  return MANAGED_STATES[value] || value;
}

export function approvalNotice(status: string) {
  if (status === 'expired') return { type: 'warning' as const, content: '审批单已过期，本次操作未生效' };
  const type = status === 'queued' || status === 'rejected' ? 'success' : 'info';
  return { type, content: `审批单状态：${managedStateLabel(status)}` } as const;
}

export function managedStateColor(value?: string) {
  if (value === 'resolved' || value === 'succeeded') return 'green';
  if (value === 'awaiting_approval' || value === 'pending' || value === 'queued' || value === 'running') return 'orange';
  if (value === 'failed' || value === 'uncertain' || value === 'open') return 'red';
  if (value === 'stale' || value === 'rolled_back' || value === 'needs_review') return 'gold';
  return 'default';
}
