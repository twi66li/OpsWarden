import InfoTip from './InfoTip';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Collapse, Form, Input, Modal, Segmented, Select, Space } from 'antd';
import { savedAuth, api, downloadFile, formatTime, post } from './api';
import { caseStates } from './supportTypes';
import CaseThread, { type CaseThreadItem } from './ui/CaseThread';

type Event = {
  id: string | number;
  kind: string;
  at: string;
  recorded_at?: string;
  case_id?: string;
  detail: Record<string, unknown>;
};

const eventLabels: Record<string, string> = {
  case_created: '登记问题',
  site_saved: '更新网站资料',
  problem_updated: '补充问题信息',
  status_changed: '更新处理状态',
  evidence_submitted: '提交证据',
  evidence_observed: '日志中的时间点',
  site_change: '网站变更',
  plan_confirmed: '确认检查方案',
  step_updated: '记录检查结果',
  case_archived: '归档记录',
  analysis_completed: '完成分析',
  metadata_changed: '更新严重度与标签',
  comment: '补充维护记录',
  http_probe: '主动检查 HTTP 响应',
  http_incident: '巡检发现异常',
  http_probe_normal: '巡检收到正常响应',
  handoff_assigned: '交接给成员复核',
  handoff_reviewed: '提交复核意见',
  handoff_revoked: '撤回交接',
};

const changeKinds: Record<string, string> = {
  release: '发布版本',
  config: '配置变更',
  database: '数据库变更',
  maintenance: '维护操作',
};

function description(event: Event) {
  const d = event.detail;
  return [
    d.title,
    d.version ? `版本：${d.version}` : '',
    d.label,
    d.text,
    d.note,
    d.solution,
    d.status ? caseStates[String(d.status)] || d.status : '',
    d.step ? `第 ${d.step} 步` : '',
    d.revision ? `方案版本 ${d.revision}` : '',
    d.actor ? `记录人：${d.actor}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export default function MaintenanceTimeline({
  caseId,
  siteId,
  revision,
  severity = 'P2',
  labels: initialLabels = [],
  onMetadataChanged,
}: {
  caseId?: string;
  siteId?: string;
  revision?: string | number;
  severity?: string;
  labels?: string[];
  onMetadataChanged?: (meta: { severity: string; labels: string[] }) => void;
}) {
  const { message } = App.useApp();
  const [events, setEvents] = useState<Event[]>([]);
  const [note, setNote] = useState('');
  const [level, setLevel] = useState(severity);
  const [labels, setLabels] = useState(initialLabels);
  const [busy, setBusy] = useState(false);
  const [linkedSite, setLinkedSite] = useState<string | undefined>(siteId);
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState('');
  const [changeOpen, setChangeOpen] = useState(false);
  const [form] = Form.useForm();
  const resource = caseId || siteId;
  const current = useRef(resource);
  current.current = resource;

  const load = useCallback(async () => {
    try {
      const r = await api<{ events: Event[]; site_id?: string }>(
        `/api/maintenance/${caseId ? 'cases' : 'sites'}/${caseId || siteId}/timeline`,
      );
      if (current.current !== (caseId || siteId)) return;
      setEvents(r.events);
      setLinkedSite(r.site_id || siteId);
      setError('');
    } catch (e) {
      if (current.current === (caseId || siteId)) setError((e as Error).message);
    }
  }, [caseId, siteId]);

  useEffect(() => {
    setEvents([]);
    setLinkedSite(siteId);
    void load();
  }, [load, revision]);

  useEffect(() => {
    setLevel(severity);
    setLabels(initialLabels);
  }, [caseId, severity, initialLabels.join(',')]);

  async function save(comment: boolean) {
    if (!caseId) return;
    setBusy(true);
    try {
      if (comment) {
        await post(`/api/maintenance/cases/${caseId}/comments`, { text: note });
        setNote('');
      } else {
        const updated = await api<{ severity: string; labels: string[] }>(`/api/maintenance/cases/${caseId}/metadata`, {
          method: 'PUT',
          body: JSON.stringify({ severity: level, labels }),
        });
        onMetadataChanged?.(updated);
      }
      await load();
      message.success('已保存维护记录');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function openChange() {
    form.resetFields();
    const local = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    form.setFieldsValue({ change_kind: 'release', occurred_at: local });
    setChangeOpen(true);
  }

  async function saveChange() {
    try {
      const values = await form.validateFields();
      if (!linkedSite) return;
      setBusy(true);
      await post(`/api/maintenance/sites/${linkedSite}/changes`, {
        ...values,
        occurred_at: new Date(values.occurred_at).toISOString(),
      });
      setChangeOpen(false);
      await load();
      message.success('变更已记录，不会自动执行操作或标记根因');
    } catch (e) {
      if (e instanceof Error) message.error(e.message);
    } finally {
      setBusy(false);
    }
  }

  const shown = events.filter(
    event => filter === 'all' || (filter === 'changes' ? event.kind === 'site_change' : event.kind === 'evidence_observed'),
  );
  const guest = !!savedAuth()?.is_guest;

  const threadItems: CaseThreadItem[] = shown.map(e => {
    const desc = description(e);
    return {
      key: String(e.id),
      label: e.kind === 'site_change' ? changeKinds[String(e.detail.change_kind)] || '网站变更' : eventLabels[e.kind] || '维护活动',
      status: e.kind === 'http_incident' ? 'failed' : e.kind === 'site_change' ? 'active' : 'done',
      time: formatTime(e.at),
      summary: desc || undefined,
      detail:
        e.detail.rollback || (e.kind === 'site_change' && e.recorded_at) ? (
          <div className="timeline-extra">
            {Boolean(e.detail.rollback) && <p>回退说明：{String(e.detail.rollback)}</p>}
            {e.kind === 'site_change' && e.recorded_at && (
              <small className="muted">登记于 {formatTime(e.recorded_at)}</small>
            )}
          </div>
        ) : undefined,
    };
  });

  return (
    <>
      <section className="maintenance-timeline issue-timeline-sec" aria-label="维护时间线与交接">
        <div className="issue-timeline-head">
          <h4 className="diag-sec-title">
            维护时间线与交接{' '}
            <InfoTip label="时间线说明">
              按发生时间对照变更和已提交日志。变更来自手工登记，日志时间来自提交样本；时间接近不代表因果关系。
            </InfoTip>
          </h4>
          <Space wrap size={6}>
            {linkedSite && (
              <Button size="small" disabled={guest} onClick={openChange}>
                记录网站变更
              </Button>
            )}
            {caseId && (
              <Button
                size="small"
                onClick={() =>
                  downloadFile(`/api/maintenance/cases/${caseId}/report`, `opswarden-${caseId}.md`).catch(e =>
                    message.error(e.message),
                  )
                }
              >
                导出 Markdown 报告
              </Button>
            )}
          </Space>
        </div>

        {caseId && !guest && (
          <Collapse
            size="small"
            className="section-bottom"
            items={[
              {
                key: 'metadata',
                label: '严重度、标签与补充记录',
                children: (
                  <div className="page-stack">
                    <Space wrap>
                      <Select
                        aria-label="问题严重度"
                        value={level}
                        onChange={setLevel}
                        options={['P0', 'P1', 'P2', 'P3'].map(value => ({ value, label: value }))}
                      />
                      <Select
                        aria-label="问题标签"
                        mode="tags"
                        maxCount={8}
                        value={labels}
                        onChange={setLabels}
                        placeholder="添加标签"
                        className="timeline-tags-select"
                      />
                      <Button size="small" loading={busy} onClick={() => save(false)}>
                        保存分类
                      </Button>
                    </Space>
                    <Input.TextArea
                      aria-label="维护补充说明"
                      value={note}
                      maxLength={2000}
                      rows={3}
                      onChange={e => setNote(e.target.value)}
                      placeholder="补充操作、结果或交接说明；提交前请检查敏感信息"
                    />
                    <Button size="small" loading={busy} disabled={!note.trim()} onClick={() => save(true)}>
                      保存补充说明
                    </Button>
                  </div>
                ),
              },
            ]}
          />
        )}

        {error && (
          <Alert
            type="error"
            title="时间线加载失败"
            description={error}
            action={<Button onClick={() => void load()}>重试</Button>}
          />
        )}

        <div className="issue-timeline-filter">
          <Segmented
            size="small"
            aria-label="时间线分类"
            value={filter}
            onChange={value => setFilter(String(value))}
            options={[
              { value: 'all', label: '全部记录' },
              { value: 'changes', label: '网站变更' },
              { value: 'logs', label: '日志时间' },
            ]}
          />
        </div>

        {threadItems.length ? (
          <CaseThread items={threadItems} size="full" />
        ) : (
          <p className="muted">
            {filter === 'changes'
              ? '还没有记录网站变更'
              : filter === 'logs'
                ? '提交带时区时间的日志后，这里会显示样本时间点'
                : '新增证据、确认方案和处理结果后，这里会逐步形成维护记录。'}
          </p>
        )}
      </section>

      <Modal
        open={changeOpen}
        title="记录已发生的网站变更"
        onCancel={() => setChangeOpen(false)}
        onOk={saveChange}
        confirmLoading={busy}
        okText="保存变更记录"
        okButtonProps={{ disabled: guest }}
      >
        <p>只保存记录，不执行发布、修改配置或数据库操作。提交前请检查敏感信息。</p>
        <Form form={form} layout="vertical">
          <Form.Item label="变更类型" name="change_kind" rules={[{ required: true }]}>
            <Select options={Object.entries(changeKinds).map(([value, label]) => ({ value, label }))} />
          </Form.Item>
          <Form.Item label="变更标题" name="title" rules={[{ required: true }]}>
            <Input maxLength={100} />
          </Form.Item>
          <Form.Item label="发生时间（本机时区）" name="occurred_at" rules={[{ required: true }]}>
            <Input type="datetime-local" />
          </Form.Item>
          <Form.Item label="版本 / 镜像（可选）" name="version">
            <Input maxLength={120} />
          </Form.Item>
          <Form.Item label="变更说明" name="note">
            <Input.TextArea maxLength={1500} rows={3} />
          </Form.Item>
          <Form.Item label="回退说明（可选）" name="rollback">
            <Input.TextArea maxLength={600} rows={2} />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
