import { useSceneAction } from './useSceneRequest';
import { AlertTriangle, BellOff, Clock, Info, Radar, ShieldAlert } from 'lucide-react';
import type { AlertSeverity, ProactiveAlertView } from '@/domains/stores/orchestrationStore';
import { Card, Badge, Button, cn } from '@/ui';

export interface AlertsControlBarProps {
  alerts: readonly ProactiveAlertView[];
  patrolling: boolean;
  onDismiss: (alertId: string, snoozeSecs?: number) => Promise<void>;
  onRunPatrol: () => Promise<void>;
  onDismissAll: () => Promise<void>;
}

const SEVERITY_STYLES: Readonly<Record<AlertSeverity, string>> = {
  danger: 'border-danger/35 bg-danger/5 text-danger',
  warning: 'border-warning/35 bg-warning/5 text-warning',
  info: 'border-info/35 bg-info/5 text-info',
};

const SNOOZE_15_MIN = 900;

export function AlertsControlBar({
  alerts,
  patrolling,
  onDismiss,
  onDismissAll,
  onRunPatrol,
}: AlertsControlBarProps) {
  const activeAlerts = alerts.filter(a => a.status === 'active');
  const action = useSceneAction();

  if (activeAlerts.length === 0) {
    return null;
  }

  const handleAction = (alertId: string, snoozeSecs?: number) =>
    action.run(() => onDismiss(alertId, snoozeSecs));

  return (
    <Card render={<section />} variant="outlined"
      data-testid="proactive-alerts-bar"
      className="px-4 py-3 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-text">
          <AlertTriangle className="h-4 w-4 text-warning" />
          <span>主动预警处置 ({activeAlerts.length})</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" disabled={action.busy} onClick={() => void action.run(onDismissAll)}>
            <BellOff size={13} />一键消除全部告警
          </Button>
          <Button size="sm" variant="ghost" disabled={patrolling} onClick={() => void onRunPatrol()}>
            <Radar size={13} />重新巡检
          </Button>
        </div>
      </div>

      {action.error && <p role="alert" className="rounded border border-danger p-2 text-xs text-text">{action.error}</p>}
      <div className="space-y-2">
        {activeAlerts.map(alert => {
          const isBusy = action.busy;
          const Icon = alert.severity === 'danger' ? ShieldAlert : alert.severity === 'info' ? Info : AlertTriangle;
          return (
            <Card variant="outlined"
              key={alert.alertId}
              className="flex flex-wrap items-center justify-between gap-2 bg-canvas/70 px-3 py-2"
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
                    <span className="break-words text-xs font-medium text-text">{alert.title}</span>
                    <span className="text-[11px] text-text">{alert.severity === 'danger' ? '严重' : alert.severity === 'warning' ? '警告' : '提示'}</span>
                    <Badge>
                      {alert.kind}
                    </Badge>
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
            </Card>
          );
        })}
      </div>
    </Card>
  );
}
