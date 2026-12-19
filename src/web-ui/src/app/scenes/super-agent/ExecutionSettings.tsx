import { useId, useState, type ReactNode } from 'react';
import { Button, Input, Select, type SelectOption } from '@openbitfun/ui';
import { useSuperAgentStore } from '@/core/super-agent/useSuperAgentStore';
import { getActiveSurfaceId, isSurfaceChangedError } from '@/infrastructure/peer-device/deviceSurface';
import { notificationService } from '@/shared/notification-system';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import {
  pickExecutionOptions,
  type DelegationRecord,
  type ExecutionOptions,
  type MissionRecord,
  type StoredExecutionOptions,
  type WorkerRunRecord,
} from '@/core/super-agent/types';

export interface DispatchSettingsSeed {
  leadAssistantId: string;
  callerTier: 'chief' | 'assistant';
  execution: ExecutionOptions;
}

interface ExecutionSettingsProps {
  value: StoredExecutionOptions;
  onPatch?: (patch: ExecutionOptions) => void;
  onConfigureDispatch?: () => void;
  initiallyOpen?: boolean;
  disabled?: boolean;
  hint?: string;
  children?: ReactNode;
}

/** The six full-scenario core kernel presets (mirrors `BUILTIN_KERNEL_PRESETS`). */
const PRESET_IDS = ['standard', 'plan', 'research', 'review', 'autopilot', 'freehand'];

/** Requests keep inherit (absent), auto, and an explicit fastMode=false distinct. */
export function ExecutionSettings({ value, onPatch, onConfigureDispatch, initiallyOpen, disabled, hint, children }: ExecutionSettingsProps) {
  const { t } = useI18n('scenes/profile');
  const presetListId = useId();
  const inherit = { value: '', label: t('superAgent.execution.inherit') };
  const auto = { value: 'auto', label: t('superAgent.execution.auto') };
  const fields: { key: keyof ExecutionOptions; label: string; choices?: SelectOption[] }[] = [
    { key: 'reasoningEffort', label: t('superAgent.execution.effort'), choices: [
      inherit, auto,
      { value: 'none', label: t('superAgent.execution.none') },
      { value: 'minimal', label: t('superAgent.execution.minimal') },
      { value: 'low', label: t('superAgent.execution.low') },
      { value: 'medium', label: t('superAgent.execution.medium') },
      { value: 'high', label: t('superAgent.execution.high') },
      { value: 'xhigh', label: t('superAgent.execution.xhigh') },
      { value: 'max', label: t('superAgent.execution.max') },
    ] },
    { key: 'serviceTier', label: t('superAgent.execution.tier'), choices: [
      inherit, auto,
      { value: 'default', label: t('superAgent.execution.standardTier') },
      { value: 'priority', label: t('superAgent.execution.priorityTier') },
      { value: 'flex', label: t('superAgent.execution.flexTier') },
    ] },
    { key: 'fastMode', label: t('superAgent.execution.fastMode'), choices: [
      inherit,
      { value: 'true', label: t('superAgent.execution.on') },
      { value: 'false', label: t('superAgent.execution.off') },
    ] },
    { key: 'presetId', label: t('superAgent.execution.preset') },
  ];

  return (
    <details className="sa2-execution" open={initiallyOpen || undefined}>
      <summary>{t('superAgent.execution.title')}</summary>
      <div className="sa2-execution__grid">
        {fields.map(({ key, label, choices }) => {
          const current = String(value[key] ?? '');
          const selected = choices?.find((item) => item.value === current);
          if (!onPatch) {
            return <div className="sa2-execution__field" key={key}>
              <span>{label}</span>
              <strong>{selected?.label ?? (current || inherit.label)}</strong>
            </div>;
          }
          return <div className="sa2-execution__field" key={key}>
            <span>{label}</span>
            {choices ? (
              <Select size="sm" aria-label={label} name={key} value={current} disabled={disabled}
                options={selected ? choices : [...choices, { value: current, label: current }]}
                onValueChange={(next) => onPatch(key === 'fastMode'
                  ? { fastMode: next === '' ? undefined : next === 'true' }
                  : { [key]: String(next) || undefined })}
              />
            ) : (
              <>
                <Input size="sm" aria-label={label} name={key} list={presetListId} disabled={disabled}
                  placeholder={inherit.label} value={current}
                  onChange={(event) => onPatch({ presetId: event.target.value || undefined })}
                />
                <datalist id={presetListId}>
                  {PRESET_IDS.map((id) => <option value={id} key={id} />)}
                </datalist>
              </>
            )}
          </div>;
        })}
      </div>
      <p className="sa2-execution__hint">
        {hint ?? (onPatch ? t('superAgent.execution.help') : t('superAgent.execution.recorded'))}
      </p>
      {children}
      {onConfigureDispatch && (
        <Button size="xs" variant="outline" type="button" onClick={onConfigureDispatch}>
          {t('superAgent.execution.configureNext')}
        </Button>
      )}
    </details>
  );
}

function QueuedExecutionSettings({ delegation }: { delegation: DelegationRecord }) {
  const { t } = useI18n('scenes/profile');
  const update = useSuperAgentStore((s) => s.updateQueuedExecution);
  const [edit, setEdit] = useState<{ expected: ExecutionOptions; value: ExecutionOptions } | null>(null);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!edit || saving) return;
    setSaving(true);
    try {
      const updated = await update({
        delegationId: delegation.delegationId, expected: edit.expected, execution: pickExecutionOptions(edit.value),
      });
      setEdit(null);
      if (!updated) notificationService.warning(t('superAgent.execution.queuedConflict'));
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(error instanceof Error ? error.message : t('superAgent.execution.saveFailed'));
      }
    } finally {
      setSaving(false);
    }
  };
  return <ExecutionSettings value={edit?.value ?? delegation} disabled={saving} hint={t('superAgent.execution.queuedHelp')}
    onPatch={(patch) => setEdit((prev) => {
      const expected = prev?.expected ?? pickExecutionOptions(delegation);
      return { expected, value: { ...(prev?.value ?? expected), ...patch } };
    })}
  >
    <Button type="button" size="xs" variant="outline" disabled={!edit || saving} onClick={() => void save()}>
      {t('superAgent.execution.saveQueued')}
    </Button>
  </ExecutionSettings>;
}

/** Launched turns are immutable. Start a new, explicitly confirmed dispatch to use different settings. */
export function MissionExecutionSettings({ mission, delegation, worker, onConfigure }: {
  mission: MissionRecord;
  delegation?: DelegationRecord;
  worker?: WorkerRunRecord;
  onConfigure?: (seed: DispatchSettingsSeed) => void;
}) {
  const supportsQueuedEdits = useSuperAgentStore((s) => s.overview?.supportsQueuedExecutionEdits === true);
  if (delegation?.status === 'queued' && supportsQueuedEdits) {
    return <QueuedExecutionSettings key={`${getActiveSurfaceId()}:${delegation.delegationId}`} delegation={delegation} />;
  }
  const source = delegation ?? worker?.mandate;
  if (!source) return null;
  return <ExecutionSettings value={source} onConfigureDispatch={onConfigure && (() => onConfigure({
    leadAssistantId: delegation?.targetAssistantId ?? worker?.leadAssistantId ?? mission.leadAssistantId,
    callerTier: delegation ? 'chief' : 'assistant',
    execution: pickExecutionOptions(source),
  }))} />;
}
