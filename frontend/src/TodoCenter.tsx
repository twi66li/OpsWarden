import { useCallback, useEffect, useState } from 'react';
import { Alert, Badge, Button, Popover } from 'antd';
import { BellOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { api } from './api';
import type { ManagedIncident } from './managedTypes';
import type { FleetSite } from './SiteFleet';
import type { MaintenanceTodo } from './types';
import TodoAction, { isActiveTodo } from './TodoAction';

export default function TodoCenter({ canWrite = false }: { canWrite?: boolean }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<MaintenanceTodo[]>([]);
  const [failed, setFailed] = useState(false);
  const [incidents, setIncidents] = useState<ManagedIncident[]>([]);
  const [sites, setSites] = useState<FleetSite[]>([]);

  const refresh = useCallback(
    () =>
      Promise.allSettled([
        api<{ items: MaintenanceTodo[] }>('/api/maintenance/todos').then(r => setItems(r.items)),
        api<ManagedIncident[]>('/api/managed/incidents').then(setIncidents),
        api<FleetSite[]>('/api/managed/overview').then(setSites),
      ]).then(results => setFailed(results.some(result => result.status === 'rejected'))),
    [],
  );

  useEffect(() => {
    const load = () => {
      if (!document.hidden) void refresh().catch(() => {});
    };
    load();
    const timer = setInterval(load, 60000);
    window.addEventListener('opspilot:workspace-changed', load);
    window.addEventListener('focus', load);
    return () => {
      clearInterval(timer);
      window.removeEventListener('opspilot:workspace-changed', load);
      window.removeEventListener('focus', load);
    };
  }, [refresh]);

  const approvals = incidents.filter(item => item.status === 'awaiting_approval');
  const alerts = incidents.filter(item => item.status === 'open');
  const coveredCaseIds = new Set(
    [...approvals, ...alerts].map(item => item.case_id).filter((v): v is string => Boolean(v)),
  );
  const coveredTitles = new Set([...approvals, ...alerts].map(item => item.classification));
  const active = items
    .filter(isActiveTodo)
    .filter(item => item.kind !== 'approval' || canWrite)
    .filter(
      item =>
        !coveredCaseIds.has(item.id) &&
        !(item.resource_id && coveredCaseIds.has(item.resource_id)) &&
        !coveredTitles.has(item.title),
    )
    .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity));
  const offline = sites.filter(item => item.node?.provisioned && !item.node.online);
  const count = active.length + approvals.length + alerts.length + offline.length;
  const go = (url: string) => {
    setOpen(false);
    navigate(url);
  };

  const groups = [
    {
      title: '活跃告警',
      rows: alerts.map(item => ({
        id: item.id,
        title: item.classification,
        source: `${item.site_name} · 活跃告警`,
        url: `/managed?incident=${item.id}`,
      })),
    },
    {
      title: '待审批自愈',
      rows: approvals.map(item => ({
        id: item.id,
        title: item.classification,
        source: `${item.site_name} · 待审批执行`,
        url: `/managed?incident=${item.id}`,
      })),
    },
    {
      title: '离线 Agent / 待办',
      rows: offline.map(item => ({
        id: item.id,
        title: `${item.name} Agent 离线`,
        source: '站点运维 · 节点连接中断',
        url: `/managed?site=${item.id}`,
      })),
    },
  ];

  return (
    <Popover
      open={open}
      onOpenChange={value => {
        setOpen(value);
        if (value) void refresh();
      }}
      trigger="click"
      title="待关注事项"
      content={
        <div className="todo-popover">
          {failed && (
            <Alert
              type="warning"
              title="待办暂时无法更新"
              action={
                <Button size="small" onClick={() => void refresh()}>
                  重试
                </Button>
              }
            />
          )}
          {!count && !failed && <p className="todo-empty">没有待处理的事项。</p>}
          {!!count &&
            groups.map((group, index) => {
              const hasContent = group.rows.length > 0 || (index === 2 && active.length > 0);
              if (!hasContent) return null;
              return (
                <section key={group.title} className={`todo-group ${index === 0 ? 'is-alert' : ''}`}>
                  <h3>{group.title}</h3>
                  {group.rows.map(row => (
                    <a
                      className="todo-item-link"
                      href={row.url}
                      key={row.id}
                      onClick={event => {
                        event.preventDefault();
                        go(row.url);
                      }}
                    >
                      <span className="todo-item-title">{row.title}</span>
                      <span className="todo-item-source">{row.source}</span>
                    </a>
                  ))}
                  {index === 2 &&
                    active.map(item => (
                      <div key={item.id} className="todo-entry">
                        <div className="todo-entry-body">
                          <span className="todo-item-title">{item.title}</span>
                          <span className="todo-item-source">{item.state || '待跟进'}</span>
                        </div>
                        <TodoAction
                          item={item}
                          canWrite={canWrite}
                          navigate={go}
                          changed={() => {
                            setItems(previous => previous.filter(row => row.id !== item.id));
                            void refresh().catch(() => {});
                          }}
                        />
                      </div>
                    ))}
                </section>
              );
            })}
        </div>
      }
    >
      <Button className="todo-trigger" type="text" aria-label={`待办 ${count}`} title={`待办 ${count}`}>
        <Badge count={count} showZero overflowCount={99} size="small" color={count ? undefined : 'var(--ink-3)'}>
          <BellOutlined aria-hidden="true" />
        </Badge>
      </Button>
    </Popover>
  );
}
