import { useState } from 'react';
import { AlertTriangle, BellOff, Clock, Info, Radar, ShieldAlert } from 'lucide-react';
import type { AlertSeverity, ProactiveAlertView } from '@/domains/stores/orchestrationStore';
import { Button, cn } from '@/ui';

export interface AlertsControlBarProps {
  alerts: readonly ProactiveAlertView[];
  patrolling: boolean;
  onDismiss: (alertId: string, snoozeSecs?: number) => Promise<void>;
  onRunPatrol: () => Promise<void>;
}

const SEVERITY_STYLES: Readonly<Record<AlertSeverity, string>> = {
  danger: 'border-danger/35 bg-danger/10 text-danger',
  warning: 'border-warning/35 bg-warning/10 text-warning',
  info: 'border-info/35 bg-info/10 text-info',
};

const SNOOZE_15_MIN = 900;

export function AlertsControlBar({
  alerts,
  patrolling,
  onDismiss,
  onRunPatrol,
}: AlertsControlBarProps) {
  const activeAlerts = alerts.filter(a => a.status === 'active');
  const [busyId, setBusyId] = useState<string | null>(null);

  if (activeAlerts.length === 0) {
    return null;
  }

  const handleAction = async (alertId: string, snoozeSecs?: number) => {
    setBusyId(alertId);
    try {
      await onDismiss(alertId, snoozeSecs);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      data-testid="proactive-alerts-bar"
      className="rounded-xl border border-border bg-surface/80 px-4 py-3 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-text">
          <AlertTriangle className="h-4 w-4 text-warning" />
          <span>主动预警处置 ({activeAlerts.length})</span>
        </div>
        <Button size="sm" variant="ghost" disabled={patrolling} onClick={() => void onRunPatrol()}>
          <Radar className="h-3.5 w-3.5" />
          重新巡检
        </Button>
      </div>

      <div className="space-y-2">
        {activeAlerts.map(alert => {
          const isBusy = busyId === alert.alertId;
          const Icon = alert.severity === 'danger' ? ShieldAlert : alert.severity === 'info' ? Info : AlertTriangle;
          return (
            <div
              key={alert.alertId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-canvas/70 px-3 py-2"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <span
                  className={cn(
                    'mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border',
                    SEVERITY_STYLES[alert.severity],
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-xs font-medium text-text">{alert.title}</span>
                    <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] text-text-muted">
                      {alert.kind}
                    </span>
                  </div>
                  {alert.detail ? (
                    <p className="mt-0.5 text-[11px] text-text-muted break-words">{alert.detail}</p>
                  ) : null}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={isBusy}
                  onClick={() => void handleAction(alert.alertId, SNOOZE_15_MIN)}
                >
                  <Clock className="h-3.5 w-3.5" />
                  稍后提醒
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={isBusy}
                  onClick={() => void handleAction(alert.alertId)}
                >
                  <BellOff className="h-3.5 w-3.5" />
                  忽略
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
