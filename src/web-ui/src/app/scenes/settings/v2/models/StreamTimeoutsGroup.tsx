import { Input } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { useNotification } from '@/shared/notification-system';
import { useBlurCommitDraft } from '../../hooks/useBlurCommitDraft';
import { useStreamTimeoutsController } from '../../pages/ai/model-settings/useStreamTimeoutsController';
import { parseStreamTimeoutInput, STREAM_TIMEOUTS, type StreamTimeoutField } from '../../pages/ai/modelSettingsDraftHelpers';
import { SettingsRow, SettingsRowGroup } from '../primitives';
import { modelsCopy } from './copy';

interface TimeoutRowProps {
  id: string;
  field: StreamTimeoutField;
  title: string;
  description: string;
  savedValue: number | null;
  allowTtftZero: boolean;
  disabled: boolean;
  syncExternal: (text: string) => void;
  clearExternalEdit: () => void;
  saveNow: () => Promise<boolean>;
  getLatestServerError: () => string | null;
}

function TimeoutRow({
  id,
  field,
  title,
  description,
  savedValue,
  allowTtftZero,
  disabled,
  syncExternal,
  clearExternalEdit,
  saveNow,
  getLatestServerError,
}: TimeoutRowProps) {
  const { min, max } = STREAM_TIMEOUTS[field];
  const draft = useBlurCommitDraft({
    value: savedValue == null ? '' : String(savedValue),
    validate: text => {
      if (parseStreamTimeoutInput(field, text, allowTtftZero) !== undefined) return null;
      const zero = field === 'ttft' && allowTtftZero ? '0, ' : '';
      return `${zero}${min}–${max}`;
    },
    onCommit: async text => {
      syncExternal(text);
      const ok = await saveNow();
      if (!ok) throw new Error(getLatestServerError() ?? '');
    },
    onCancel: clearExternalEdit,
  });

  return (
    <SettingsRow
      id={id}
      title={title}
      description={description}
      width="input"
      policy="next_session"
      feedback={{
        saved: draft.saved,
        pending: draft.pending,
        error: draft.error,
        retry: draft.retry,
      }}
    >
      <Input
        {...draft.inputProps}
        size="sm"
        inputMode="numeric"
        aria-label={title}
        disabled={disabled || draft.pending}
        placeholder={String(STREAM_TIMEOUTS[field].fallback)}
        data-testid={`settings-stream-${field}-timeout`}
      />
    </SettingsRow>
  );
}

/**
 * Stream timeouts section (#stream-timeouts).
 * Replaces the legacy manual Save bar with per-row Enter/blur commit and Esc revert,
 * while preserving useStreamTimeoutsController's readback confirmation and allowTtftZero contract.
 */
export function StreamTimeoutsGroup() {
  const { t, i18n } = useTranslation('settings/models');
  const notification = useNotification();
  const copy = modelsCopy(i18n?.language);
  const controller = useStreamTimeoutsController({ t, notification });

  return (
    <div id="settings-section-stream-timeouts">
      <SettingsRowGroup title={copy.timeoutsGroup} note={copy.timeoutsHint}>
        {controller.streamTimeoutLoadState === 'loading' && (
          <ConfigLoadingState label={copy.loading} rows={2} />
        )}
        {controller.streamTimeoutLoadState === 'error' && (
          <ConfigRetryState
            message={controller.streamTimeoutSaveError ?? t('messages.loadFailedLocked')}
            retryLabel={copy.retry}
            onRetry={() => void controller.loadStreamTimeouts()}
          />
        )}
        {controller.streamTimeoutLoadState === 'ready' && controller.savedStreamTimeouts && (
          <>
            <TimeoutRow
              id="stream-timeouts"
              field="ttft"
              title={copy.ttftLabel}
              description={copy.ttftRange(controller.allowTtftZero)}
              savedValue={controller.savedStreamTimeouts.ttft}
              allowTtftZero={controller.allowTtftZero}
              disabled={controller.isStreamTimeoutSaving}
              syncExternal={controller.setStreamTtftTimeoutInput}
              clearExternalEdit={() => controller.clearFieldEdit('ttft')}
              saveNow={controller.handleSaveStreamTimeouts}
              getLatestServerError={controller.getLatestSaveError}
            />
            <TimeoutRow
              id="models.idle"
              field="idle"
              title={copy.idleLabel}
              description={copy.idleRange}
              savedValue={controller.savedStreamTimeouts.idle}
              allowTtftZero={false}
              disabled={controller.isStreamTimeoutSaving}
              syncExternal={controller.setStreamIdleTimeoutInput}
              clearExternalEdit={() => controller.clearFieldEdit('idle')}
              saveNow={controller.handleSaveStreamTimeouts}
              getLatestServerError={controller.getLatestSaveError}
            />
          </>
        )}
      </SettingsRowGroup>
    </div>
  );
}
