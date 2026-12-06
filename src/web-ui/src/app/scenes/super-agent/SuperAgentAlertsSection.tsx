import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { Button, Select, type SelectOption } from '@openbitfun/ui';
import {
  ENGINE_OPTIONS,
  localizeAlertKind,
  localizeEngineLabel,
  type ProactiveAlert,
  type WorkerRunRecord,
} from '@/core/super-agent';
import {
  formatRelativeTime,
  shortEngineBadge,
  type AssistantViewItem,
} from './superAgentViewModel';

export interface SuperAgentAlertsSectionProps {
  interruptedWorkers: WorkerRunRecord[];
  alerts: ProactiveAlert[];
  findAssistant: (candidateId: string) => AssistantViewItem | undefined;
  busyAction: string | null;
  onResumeWorker: (workerId: string, overrideEngine?: string) => void;
  onCancelMission?: (missionId: string) => void;
  onRunPatrol: () => void;
  onDismissAlert: (alertId: string, snoozeSecs?: number) => void;
  onQuoteToChief: (label: string, text?: string) => void;
}

function normalizeSelect(value: string | number | (string | number)[]): string {
  if (Array.isArray(value)) return value[0] !== undefined ? String(value[0]) : '';
  return String(value ?? '');
}

const SuperAgentAlertsSection: React.FC<SuperAgentAlertsSectionProps> = ({
  interruptedWorkers,
  alerts,
  findAssistant,
  busyAction,
  onResumeWorker,
  onCancelMission,
  onRunPatrol,
  onDismissAlert,
  onQuoteToChief,
}) => {
  const { t } = useTranslation('scenes/profile');
  const [overrideEngineByWorker, setOverrideEngineByWorker] = useState<Record<string, string>>({});

  const engineOverrideOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: t('superAgent.recovery.keepEngine') },
    ...ENGINE_OPTIONS.map((engine) => ({
      value: engine,
      label: localizeEngineLabel(engine, t),
    })),
  ], [t]);

  return (
    <>
      {interruptedWorkers.length > 0 && (
        <section className="sa2-section">
          <div className="sa2-section-head">
            <span className="sa2-section-title">
              中断待恢复 <span className="sa2-badge sa2-badge--warn">{interruptedWorkers.length}</span>
            </span>
          </div>
          <div className="sa2-card-stack">
            {interruptedWorkers.map((worker: WorkerRunRecord) => {
              const owner = findAssistant(worker.leadAssistantId);
              return (
                <article key={worker.id} className="sa2-card sa2-card--alert">
                  <div className="sa2-card-top">
                    <div className="sa2-card-meta">
                      <span className="sa2-owner-tag">
                        <span
                          className="sa2-mini-dot"
                          style={{ background: owner?.color ?? 'var(--openbitfun-color-status-warning)' }}
                        />
                        {owner?.displayLabel ?? worker.leadAssistantId}
                      </span>
                      <span>· {shortEngineBadge(worker.engine)}</span>
                    </div>
                    <span className="sa2-pill sa2-pill--warn">已中断</span>
                  </div>
                  <h4 className="sa2-card-title">{worker.title}</h4>
                  <div className="sa2-recovery-row">
                    <Select
                      size="sm"
                      options={engineOverrideOptions}
                      value={overrideEngineByWorker[worker.id] ?? ''}
                      onValueChange={(val) =>
                        setOverrideEngineByWorker((prev) => ({
                          ...prev,
                          [worker.id]: normalizeSelect(val),
                        }))
                      }
                    />
                    {onCancelMission && (
                      <button
                        type="button"
                        className="sa2-ghost-btn sa2-ghost-btn--danger"
                        disabled={busyAction === `cancel:${worker.missionId}`}
                        onClick={() => onCancelMission(worker.missionId)}
                      >
                        关闭归档
                      </button>
                    )}
                    <Button
                      type="button"
                      variant="primary"
                      size="xs"
                      disabled={busyAction === `resume:${worker.id}`}
                      onClick={() => onResumeWorker(worker.id, overrideEngineByWorker[worker.id])}
                    >
                      继续执行
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      <section className="sa2-section">
        <div className="sa2-section-head">
          <span className="sa2-section-title">主动巡检与提醒</span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busyAction === 'patrol'}
            onClick={onRunPatrol}
          >
            <RefreshCw size={12} />
            立即巡检
          </Button>
        </div>
        <div className="sa2-card-stack">
          {alerts.length === 0 ? (
            <div className="sa2-empty-mini">当前风平浪静，暂无异常提醒。</div>
          ) : (
            alerts.map((alert: ProactiveAlert) => (
              <article key={alert.id} className="sa2-card sa2-card--alert">
                <div className="sa2-card-top">
                  <span className="sa2-card-meta">
                    {localizeAlertKind(alert.kind, t)} · {formatRelativeTime(alert.createdAt)}
                  </span>
                  <span className="sa2-pill sa2-pill--warn">
                    {alert.requiresUserApproval ? '需确认' : '提醒'}
                  </span>
                </div>
                <h4 className="sa2-card-title">{alert.title}</h4>
                <p className="sa2-card-summary">{alert.summary}</p>
                <div className="sa2-card-foot">
                  <span />
                  <div className="sa2-card-foot-actions">
                    <button
                      type="button"
                      className="sa2-ghost-btn"
                      disabled={busyAction === `alert:${alert.id}`}
                      onClick={() => onDismissAlert(alert.id, 3600)}
                    >
                      稍后
                    </button>
                    <button
                      type="button"
                      className="sa2-ghost-btn"
                      disabled={busyAction === `alert:${alert.id}`}
                      onClick={() => onDismissAlert(alert.id)}
                    >
                      忽略
                    </button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => onQuoteToChief(`提醒：${alert.title}`, `${alert.title}\n${alert.summary}`)}
                    >
                      转给总管
                    </Button>
                  </div>
                </div>
              </article>
            ))
          )}
        </div>
      </section>
    </>
  );
};

export default SuperAgentAlertsSection;
