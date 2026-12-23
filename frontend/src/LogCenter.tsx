import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Alert, App, Button, Empty, Input, Segmented, Select, Switch } from 'antd';
import { CopyOutlined, FilterOutlined, ReloadOutlined, RobotOutlined } from '@ant-design/icons';
import { Link, useSearchParams } from 'react-router-dom';
import { api, copyText, formatTime } from './api';
import { useAssistant } from './assistantContext';
import PageHeader from './ui/PageHeader';
import EvidenceMark from './ui/EvidenceMark';
import NoticeBanner from './NoticeBanner';
import type { FleetSite } from './SiteFleet';
import type { IncidentSnapshot } from './managedTypes';

const filters = ['ALL', 'ERROR', 'WARN', '5xx', '4xx'] as const;
type Level = (typeof filters)[number];

function levelMatches(line: string, level: Level) {
  if (level === 'ALL') return true;
  if (level === 'ERROR') return /\b(error|critical|emerg|alert|fatal)\b/i.test(line);
  if (level === 'WARN') return /\bwarn(ing)?\b/i.test(line);
  return new RegExp(`HTTP\\/\\d(?:\\.\\d)?[" ]+${level[0]}\\d{2}\\b`).test(line);
}

const TIMESTAMP_PREFIX =
  /^(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.*)$/;

function renderTokens(segment: string, keyword: string, keyPrefix: string): ReactNode {
  // 级别字样仅着色 ERROR/WARN；搜索命中词与脱敏标记统一用 EvidenceMark 荧光高亮
  const escaped = keyword ? keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
  const pattern = escaped
    ? new RegExp(`(\\[REDACTED[^\\]]*\\]|${escaped}|\\b(?:ERROR|CRITICAL|FATAL|EMERG|ALERT|WARN|WARNING)\\b|\\[error\\]|\\[warn\\])`, 'gi')
    : /(\[REDACTED[^\]]*\]|\b(?:ERROR|CRITICAL|FATAL|EMERG|ALERT|WARN|WARNING)\b|\[error\]|\[warn\])/gi;

  return segment.split(pattern).map((part, idx) => {
    if (!part) return null;
    if (/^\[REDACTED[^\]]*\]$/i.test(part)) {
      return (
        <EvidenceMark key={`${keyPrefix}-r-${idx}`}>
          {part}
        </EvidenceMark>
      );
    }
    if (keyword && part.toLowerCase() === keyword.toLowerCase()) {
      return (
        <EvidenceMark key={`${keyPrefix}-k-${idx}`}>
          {part}
        </EvidenceMark>
      );
    }
    if (/^(?:ERROR|CRITICAL|FATAL|EMERG|ALERT|\[error\])$/i.test(part)) {
      return (
        <span key={`${keyPrefix}-e-${idx}`} className="logs-level is-err">
          {part}
        </span>
      );
    }
    if (/^(?:WARN|WARNING|\[warn\])$/i.test(part)) {
      return (
        <span key={`${keyPrefix}-w-${idx}`} className="logs-level is-warn">
          {part}
        </span>
      );
    }
    return <Fragment key={`${keyPrefix}-t-${idx}`}>{part}</Fragment>;
  });
}

function renderLogLine(text: string, keyword: string) {
  const match = TIMESTAMP_PREFIX.exec(text);
  if (match) {
    return (
      <>
        <span className="logs-ts">{match[1]}</span> {renderTokens(match[2], keyword, 'body')}
      </>
    );
  }
  return renderTokens(text, keyword, 'full');
}

export default function LogCenter({ readOnly }: { readOnly: boolean }) {
  const { message } = App.useApp();
  const { open, setSite } = useAssistant();
  const [params, setParams] = useSearchParams();
  const incident = params.get('incident');
  const [sites, setSites] = useState<FleetSite[]>([]);
  const [source, setSource] = useState(() =>
    incident
      ? params.get('source') || 'nginx_error'
      : params.get('source') === 'nginx_access'
        ? 'nginx_access'
        : readOnly
          ? 'application'
          : 'nginx_error',
  );
  const [size, setSize] = useState(50);
  const [polling, setPolling] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [keyword, setKeyword] = useState('');
  const [level, setLevel] = useState<Level>('ALL');
  const [lines, setLines] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [snapshot, setSnapshot] = useState<IncidentSnapshot>();
  const [moreOpen, setMoreOpen] = useState(false);
  const snapshotLog = snapshot?.logs.find(row => row.source === source);
  const requestedSite = snapshot?.site_id ?? params.get('site');
  const site = requestedSite === null ? (!incident ? sites[0] : undefined) : sites.find(row => row.id === requestedSite);
  const [sitesLoaded, setSitesLoaded] = useState(false);

  useEffect(() => {
    setSite(site?.id);
  }, [setSite, site?.id]);

  useEffect(() => {
    const request = new AbortController();
    const load = () =>
      void api<FleetSite[]>('/api/managed/overview', { signal: request.signal })
        .then(value => {
          setSites(value);
          setSitesLoaded(true);
        })
        .catch(e => {
          if (!request.signal.aborted) setError(e.message);
        });
    load();
    const timer = window.setInterval(load, 10000);
    return () => {
      request.abort();
      window.clearInterval(timer);
    };
  }, []);

  const canRead = readOnly || !!site?.node?.online;

  useEffect(() => {
    setSnapshot(undefined);
    if (!incident) return;
    const controller = new AbortController();
    setError('');
    setLoading(true);
    void api<IncidentSnapshot>(`/api/managed/incidents/${encodeURIComponent(incident)}/snapshot`, {
      signal: controller.signal,
    })
      .then(value => {
        if (!controller.signal.aborted) setSnapshot(value);
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(err.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [incident]);

  useEffect(() => {
    if (incident) return;
    setLines([]);
    setError('');
    setLoading(false);
    if (!site || !canRead) return;
    const controller = new AbortController();
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      setLoading(true);
      try {
        const data = await api<{ text: string }>(
          `/api/managed/sites/${site.id}/${readOnly ? 'demo-logs' : 'logs'}?source_id=${source}&lines=${size}`,
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setLines(data.text ? data.text.split(/\r?\n/) : []);
          setError('');
        }
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      } finally {
        pending = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    const timer = polling ? window.setInterval(load, 10000) : undefined;
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [site?.id, canRead, readOnly, source, size, polling, refresh, incident]);

  const filtered = useMemo(
    () =>
      (incident ? snapshotLog?.lines.map(line => line.text) || [] : lines).flatMap((text, index) =>
        levelMatches(text, level) && text.toLowerCase().includes(keyword.toLowerCase()) ? [{ text, index }] : [],
      ),
    [lines, level, keyword, incident, snapshotLog],
  );

  const excerpt = filtered.map(row => `${row.index + 1} ${row.text}`).join('\n');
  const description = incident
    ? '查看当前告警固化下来的脱敏日志快照。'
    : site
      ? `正在查看 ${site.name} 的脱敏日志，支持级别过滤与关键词高亮定位。`
      : '原位拉取站点脱敏日志，支持级别过滤与关键词高亮定位。';

  return (
    <div className="page-stack logs-page">
      <PageHeader
        title="日志查询"
        description={description}
        actions={
          params.has('site') && site && !incident ? (
            <Link className="logs-back-link" to={'/websites/' + site.id}>
              ← 返回站点
            </Link>
          ) : undefined
        }
      />

      {incident && (
        <Alert
          type="info"
          title="故障证据快照"
          description={snapshot ? `${formatTime(snapshot.from)} 至 ${formatTime(snapshot.until)}` : undefined}
          action={<Link to={`/managed?incident=${encodeURIComponent(incident)}`}>返回告警</Link>}
        />
      )}

      {/* 无外层白卡，直接一行查询栏；移动端折叠行数/定时刷新到“更多筛选”释放首屏 */}
      <div className="logs-query-bar">
        <div className="logs-query-sources">
          <div className="logs-primary-selects">
            <Select
              aria-label="日志站点"
              value={site?.id}
              placeholder="选择站点"
              disabled={!!incident}
              onChange={id => setParams({ site: id })}
              className="logs-select-site"
              options={sites.map(row => ({ value: row.id, label: `${row.name} · ${row.node?.online ? '在线' : '离线'}` }))}
            />
            <Select
              aria-label="日志源"
              value={source}
              onChange={setSource}
              className="logs-select-source"
              options={
                incident && snapshot?.logs.length
                  ? snapshot.logs.map(row => ({
                      value: row.source,
                      label:
                        row.source === 'nginx_access'
                          ? 'Nginx 访问日志'
                          : row.source === 'nginx_error'
                            ? 'Nginx 错误日志'
                            : row.source,
                    }))
                  : readOnly
                    ? [
                        { value: 'application', label: '业务日志' },
                        { value: 'nginx_access', label: 'Nginx 访问日志' },
                      ]
                    : [
                        { value: 'nginx_error', label: 'Nginx 错误日志' },
                        { value: 'nginx_access', label: 'Nginx 访问日志' },
                      ]
              }
            />
          </div>
          {!incident && (
            <div className={`logs-extra-controls${moreOpen ? ' is-open' : ''}`}>
              <Select
                aria-label="日志行数"
                value={size}
                onChange={setSize}
                className="logs-select-size"
                options={[50, 100, 200].map(value => ({ value, label: `${value} 行` }))}
              />
              <Button icon={<ReloadOutlined />} loading={loading} disabled={!canRead} onClick={() => setRefresh(v => v + 1)}>
                刷新
              </Button>
              {!readOnly && canRead && (
                <label className="logs-poll-switch">
                  <Switch size="small" aria-label="自动刷新日志" checked={polling} onChange={setPolling} />
                  <span>每 10 秒刷新</span>
                </label>
              )}
            </div>
          )}
        </div>

        <div className="logs-query-filters">
          <div className="logs-keyword-row">
            <Input
              aria-label="搜索日志"
              placeholder="查找关键字或状态码"
              maxLength={100}
              allowClear
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              className="logs-keyword-input"
            />
            {!incident && (
              <Button
                className="logs-more-toggle"
                icon={<FilterOutlined aria-hidden="true" />}
                type={moreOpen || polling || size !== 50 ? 'primary' : 'default'}
                ghost={Boolean(moreOpen || polling || size !== 50)}
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen(v => !v)}
              >
                更多筛选
              </Button>
            )}
          </div>
          <Segmented value={level} options={[...filters]} onChange={setLevel} />
        </div>
      </div>

      {readOnly && <NoticeBanner>访客模式可查看脱敏演示日志样本。</NoticeBanner>}
      {!incident && !readOnly && site && !canRead && <Alert type="warning" title="站点 Agent 离线，实时日志不可用" />}
      {snapshotLog?.reason && <Alert type="info" title={snapshotLog.reason} />}
      {!incident && sitesLoaded && requestedSite !== null && !site && (
        <Alert type="warning" title="该站点不可用，请重新选择站点" />
      )}
      {error && <Alert type="error" title={error} />}

      {/* 单层日志结果区：窄屏头部自然折行，杜绝标题截断；不铺整行底色，仅着色级别与荧光高亮命中词 */}
      <section className="logs-viewer" aria-label="脱敏日志终端">
        <header className="logs-viewer-head">
          <div className="logs-viewer-title-group">
            <h2 className="logs-viewer-title">脱敏日志终端</h2>
            <span className="logs-viewer-count mono">{filtered.length} 行 · 已脱敏</span>
          </div>
          {!!excerpt && (
            <div className="logs-viewer-actions">
              <Button
                size="small"
                icon={<CopyOutlined />}
                onClick={() =>
                  void copyText(excerpt)
                    .then(() => message.success('已复制日志'))
                    .catch(e => message.error(e.message))
                }
              >
                复制
              </Button>
              <Button
                size="small"
                type="primary"
                icon={<RobotOutlined />}
                onClick={() =>
                  open({
                    siteId: snapshot?.site_id || site?.id,
                    telemetry: true,
                    incidentId: incident || undefined,
                    snapshotId: incident || undefined,
                    logSelection: incident ? { source, lines: filtered.slice(-20).map(row => row.index + 1) } : undefined,
                    question: incident
                      ? `请根据快照中筛选出的 ${source} 日志（最后 ${Math.min(filtered.length, 20)} 行）判断异常和下一步只读检查。`
                      : '请根据所选日志判断目前可确认的异常和下一步只读检查。',
                    evidence: incident ? undefined : excerpt.slice(-7500),
                  })
                }
              >
                交给助手诊断
              </Button>
            </div>
          )}
        </header>

        {filtered.length ? (
          <div className="logs-stream mono" aria-label="筛选后的日志">
            {filtered.map(row => (
              <div key={row.index} className="logs-line">
                <span className="logs-lineno">L{row.index + 1}</span>
                <code className="logs-code">{renderLogLine(row.text, keyword.trim())}</code>
              </div>
            ))}
          </div>
        ) : (
          <div className="logs-empty">
            {!incident && sitesLoaded && !sites.length ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚未添加网站，接入站点与 Agent 后可拉取脱敏日志">
                {!readOnly && (
                  <Link to="/websites">
                    <Button type="primary" size="small">
                      去添加网站
                    </Button>
                  </Link>
                )}
              </Empty>
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={loading ? '正在拉取日志' : '暂无符合条件的日志'} />
            )}
          </div>
        )}
      </section>
    </div>
  );
}
