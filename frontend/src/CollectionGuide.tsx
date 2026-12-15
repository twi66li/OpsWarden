import { useEffect, useState } from 'react';
import { Alert, App, Button, Input, Modal, Select, Space } from 'antd';
import { api, copyText, post } from './api';
import type { ScenarioGuide } from './types';

type Guide = { label: string; command: string; purpose: string; scenario_notes?: string; risk?: string };

export default function CollectionGuide({
  useResult,
  label = '不知道如何取日志？',
  disabled = false,
}: {
  useResult: () => void;
  label?: string;
  disabled?: boolean;
}) {
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [scenario, setScenario] = useState('nginx');
  const [deployment, setDeployment] = useState('unknown');
  const [target, setTarget] = useState('');
  const [steps, setSteps] = useState<Guide[]>([]);
  const [busy, setBusy] = useState(false);
  const [scenarios, setScenarios] = useState<ScenarioGuide[]>([]);

  useEffect(() => {
    if (open) {
      api<ScenarioGuide[]>('/api/support/scenarios')
        .then(setScenarios)
        .catch(e => message.error(e.message));
    }
  }, [open, message]);

  async function generate() {
    setBusy(true);
    try {
      const r = await post<{ steps: Guide[] }>('/api/maintenance/collection-guide', { scenario, deployment, target });
      setSteps(r.steps);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button disabled={disabled} onClick={() => setOpen(true)}>
        {label}
      </Button>
      <Modal
        open={open}
        title="只读证据收集向导"
        onCancel={() => setOpen(false)}
        footer={
          <Button
            type="primary"
            onClick={() => {
              setOpen(false);
              useResult();
            }}
          >
            去提交证据
          </Button>
        }
      >
        <Alert type="info" title="在你自己的服务器上执行，平台提供指引并接收你确认提交的结果。" />
        <Space wrap className="section-gap">
          <Select
            aria-label="异常场景"
            className="guide-select"
            popupMatchSelectWidth={false}
            value={scenario}
            onChange={v => {
              setScenario(v);
              setSteps([]);
            }}
            options={scenarios.map(item => ({ value: item.collection_key, label: item.collection_label }))}
          />
          <Select
            aria-label="实际部署方式"
            className="guide-select"
            popupMatchSelectWidth={false}
            value={deployment}
            onChange={v => {
              setDeployment(v);
              setSteps([]);
            }}
            options={[
              { value: 'unknown', label: '不知道部署方式' },
              { value: 'docker', label: 'Docker' },
              { value: 'systemd', label: 'Linux systemd' },
            ]}
          />
        </Space>
        {deployment !== 'unknown' && (
          <Input
            className="section-gap"
            aria-label="实际容器或服务名"
            value={target}
            onChange={e => {
              setTarget(e.target.value);
              setSteps([]);
            }}
            placeholder="实际容器或服务名；不知道可以留空"
          />
        )}
        <div className="section-gap">
          <Button loading={busy} onClick={generate}>
            生成采集步骤
          </Button>
        </div>
        {steps.map((s, i) => (
          <section className="collection-step-item" key={i}>
            <h4>{s.label}</h4>
            <p>{s.purpose}</p>
            {s.command && (
              <>
                <pre className="mono-pre">{s.command}</pre>
                <Button
                  size="small"
                  onClick={() =>
                    copyText(s.command)
                      .then(() => message.success('已复制只读命令'))
                      .catch(() => message.info('请手动选中并复制命令'))
                  }
                >
                  复制命令
                </Button>
              </>
            )}
            {s.scenario_notes && <p className="muted">{s.scenario_notes}</p>}
            {s.risk && <small className="muted">{s.risk}</small>}
          </section>
        ))}
      </Modal>
    </>
  );
}
