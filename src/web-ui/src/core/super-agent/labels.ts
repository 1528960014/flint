import {
  DEFAULT_CHIEF_NAME,
  type ApprovalKind,
  type MissionKind,
  type MissionStatus,
  type ProactiveAlertKind,
  type SubagentTemplate,
  type WorkerRunStatus,
} from './types';

export type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

export function resolveChiefDisplayName(rawName: string | null | undefined, fallback: string): string {
  const trimmed = rawName?.trim();
  if (!trimmed || trimmed === DEFAULT_CHIEF_NAME) {
    return fallback;
  }
  return trimmed;
}

export function localizeEngineLabel(engine: string | null | undefined, t: TranslateFn): string {
  const trimmed = (engine ?? '').trim();
  if (!trimmed || trimmed === 'Standard') {
    return t('settings.harnesses.builtin', { defaultValue: 'Flint Built-in' });
  }
  if (trimmed === 'readonly') {
    return t('superAgent.worker.readonlyBadge', { defaultValue: 'Read-only' });
  }
  const key = trimmed.replace(/^acp:/, '');
  return t(`settings.harnesses.${key}`, { defaultValue: key });
}

export function localizeTemplate(
  tpl: SubagentTemplate,
  t: TranslateFn,
): { label: string; description: string } {
  const map: Record<string, { labelKey: string; descKey: string }> = {
    coder: {
      labelKey: 'superAgent.templates.coder.label',
      descKey: 'superAgent.templates.coder.desc',
    },
    ui: {
      labelKey: 'superAgent.templates.ui.label',
      descKey: 'superAgent.templates.ui.desc',
    },
    verifier: {
      labelKey: 'superAgent.templates.verifier.label',
      descKey: 'superAgent.templates.verifier.desc',
    },
    researcher: {
      labelKey: 'superAgent.templates.researcher.label',
      descKey: 'superAgent.templates.researcher.desc',
    },
  };
  const entry = map[tpl.id];
  if (!entry) {
    return { label: tpl.label, description: tpl.description };
  }
  return {
    label: t(entry.labelKey, { defaultValue: tpl.label }),
    description: t(entry.descKey, { defaultValue: tpl.description }),
  };
}

export function localizeMissionKind(kind: MissionKind, t: TranslateFn): string {
  return t(`superAgent.enums.missionKind.${kind}`, { defaultValue: kind });
}

export function localizeMissionStatus(status: MissionStatus, t: TranslateFn): string {
  return t(`superAgent.enums.missionStatus.${status}`, { defaultValue: status });
}

export function localizeWorkerStatus(status: WorkerRunStatus, t: TranslateFn): string {
  return t(`superAgent.enums.workerStatus.${status}`, { defaultValue: status });
}

export function localizeApprovalKind(kind: ApprovalKind, t: TranslateFn): string {
  return t(`superAgent.enums.approvalKind.${kind}`, { defaultValue: kind });
}

export function localizeAlertKind(kind: ProactiveAlertKind, t: TranslateFn): string {
  return t(`superAgent.enums.alertKind.${kind}`, { defaultValue: kind });
}

export function localizeMemoryTrack(track: string, t: TranslateFn): string {
  return t(`superAgent.enums.memoryTrack.${track}`, { defaultValue: track });
}

export function localizeMemoryStatus(status: string, t: TranslateFn): string {
  return t(`superAgent.enums.memoryStatus.${status}`, { defaultValue: status });
}

export function localizeThreadStatus(status: string, t: TranslateFn): string {
  return t(`superAgent.enums.threadStatus.${status}`, { defaultValue: status });
}
