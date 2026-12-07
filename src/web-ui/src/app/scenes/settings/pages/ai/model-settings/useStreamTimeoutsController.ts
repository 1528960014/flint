import { useCallback, useMemo, useRef, useState } from 'react';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { useSettingsDraft } from '@/infrastructure/config/settingsDraftRegistry';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { createLogger } from '@/shared/utils/logger';
import { parseOptionalPositiveIntegerInput } from '../modelSettingsDraftHelpers';

const log = createLogger('ModelSettingsStreamTimeouts');

export interface UseStreamTimeoutsControllerOptions {
  t: (key: string, options?: Record<string, unknown>) => string;
  notification: {
    success: (message: string) => void;
    warning: (message: string) => void;
    error: (message: string) => void;
  };
}

export function useStreamTimeoutsController({
  t,
  notification,
}: UseStreamTimeoutsControllerOptions) {
  const timeoutSeed = useConfigSeed(['ai.stream_idle_timeout_secs', 'ai.stream_ttft_timeout_secs']);
  const initialIdle = timeoutSeed.get<number | null>('ai.stream_idle_timeout_secs', null);
  const initialTtft = timeoutSeed.get<number | null>('ai.stream_ttft_timeout_secs', null);

  const [streamTimeoutLoadState, setStreamTimeoutLoadState] = useState<'loading' | 'ready' | 'error'>(
    timeoutSeed.loaded ? 'ready' : 'loading',
  );
  const [streamIdleTimeoutInput, setStreamIdleTimeoutInput] = useState(
    initialIdle == null ? '' : String(initialIdle),
  );
  const [streamTtftTimeoutInput, setStreamTtftTimeoutInput] = useState(
    initialTtft == null ? '' : String(initialTtft),
  );
  const [savedStreamTimeouts, setSavedStreamTimeouts] = useState({
    idle: initialIdle == null ? '' : String(initialIdle),
    ttft: initialTtft == null ? '' : String(initialTtft),
  });
  const [isStreamTimeoutSaving, setIsStreamTimeoutSaving] = useState(false);
  const [streamTimeoutSaveError, setStreamTimeoutSaveError] = useState<string | null>(null);
  const streamTimeoutSavingRef = useRef(false);

  const parsedStreamIdleTimeout = useMemo(
    () => parseOptionalPositiveIntegerInput(streamIdleTimeoutInput),
    [streamIdleTimeoutInput],
  );
  const parsedStreamTtftTimeout = useMemo(
    () => parseOptionalPositiveIntegerInput(streamTtftTimeoutInput),
    [streamTtftTimeoutInput],
  );
  const isStreamIdleTimeoutInvalid = parsedStreamIdleTimeout === undefined;
  const isStreamTtftTimeoutInvalid = parsedStreamTtftTimeout === undefined;
  const isStreamTimeoutInvalid = isStreamIdleTimeoutInvalid || isStreamTtftTimeoutInvalid;
  const isStreamTimeoutDirty =
    streamIdleTimeoutInput !== savedStreamTimeouts.idle
    || streamTtftTimeoutInput !== savedStreamTimeouts.ttft;

  const loadStreamTimeouts = useCallback(async () => {
    const scope = getActiveSurfaceScope();
    setStreamTimeoutLoadState('loading');
    try {
      const [streamIdleTimeoutSecs, streamTtftTimeoutSecs] = await Promise.all([
        configManager.getConfig<number | null>('ai.stream_idle_timeout_secs'),
        configManager.getConfig<number | null>('ai.stream_ttft_timeout_secs'),
      ]);
      if (!scope.isCurrent()) return;
      const idle = streamIdleTimeoutSecs != null ? String(streamIdleTimeoutSecs) : '';
      const ttft = streamTtftTimeoutSecs != null ? String(streamTtftTimeoutSecs) : '';
      setStreamIdleTimeoutInput(idle);
      setStreamTtftTimeoutInput(ttft);
      setSavedStreamTimeouts({ idle, ttft });
      setStreamTimeoutLoadState('ready');
    } catch (error) {
      if (!scope.isCurrent()) return;
      log.error('Failed to load AI stream timeout config', error);
      setStreamTimeoutLoadState('error');
    }
  }, []);

  const handleSaveStreamTimeouts = async (): Promise<boolean> => {
    if (streamTimeoutLoadState !== 'ready') return false;
    if (!isStreamTimeoutDirty) return true;
    if (streamTimeoutSavingRef.current) return false;
    if (isStreamTimeoutInvalid) {
      setStreamTimeoutSaveError(t('streamIdleTimeout.invalid'));
      notification.warning(t('streamIdleTimeout.invalid'));
      return false;
    }

    streamTimeoutSavingRef.current = true;
    setIsStreamTimeoutSaving(true);
    setStreamTimeoutSaveError(null);
    try {
      await Promise.all([
        configManager.setConfig(
          'ai.stream_idle_timeout_secs',
          parsedStreamIdleTimeout ?? null,
        ),
        configManager.setConfig(
          'ai.stream_ttft_timeout_secs',
          parsedStreamTtftTimeout ?? null,
        ),
      ]);
      const nextIdle = parsedStreamIdleTimeout != null ? String(parsedStreamIdleTimeout) : '';
      const nextTtft = parsedStreamTtftTimeout != null ? String(parsedStreamTtftTimeout) : '';
      setStreamIdleTimeoutInput(nextIdle);
      setStreamTtftTimeoutInput(nextTtft);
      setSavedStreamTimeouts({ idle: nextIdle, ttft: nextTtft });
      setStreamTimeoutSaveError(null);
      notification.success(t('streamIdleTimeout.saveSuccess'));
      return true;
    } catch (error) {
      log.error('Failed to save stream timeouts', error);
      setStreamTimeoutSaveError(t('messages.saveFailed'));
      notification.error(t('messages.saveFailed'));
      return false;
    } finally {
      streamTimeoutSavingRef.current = false;
      setIsStreamTimeoutSaving(false);
    }
  };

  const discardStreamTimeoutDraft = useCallback(() => {
    setStreamIdleTimeoutInput(savedStreamTimeouts.idle);
    setStreamTtftTimeoutInput(savedStreamTimeouts.ttft);
    setStreamTimeoutSaveError(null);
  }, [savedStreamTimeouts]);

  useSettingsDraft({
    id: 'model-stream-timeouts',
    pageId: 'ai.models',
    label: t('streamIdleTimeout.title'),
    dirty: isStreamTimeoutDirty,
    saving: isStreamTimeoutSaving,
    save: handleSaveStreamTimeouts,
    discard: discardStreamTimeoutDraft,
  });

  return {
    timeoutSeed,
    streamTimeoutLoadState,
    streamIdleTimeoutInput,
    setStreamIdleTimeoutInput,
    streamTtftTimeoutInput,
    setStreamTtftTimeoutInput,
    isStreamIdleTimeoutInvalid,
    isStreamTtftTimeoutInvalid,
    isStreamTimeoutInvalid,
    isStreamTimeoutDirty,
    isStreamTimeoutSaving,
    streamTimeoutSaveError,
    setStreamTimeoutSaveError,
    loadStreamTimeouts,
    handleSaveStreamTimeouts,
    discardStreamTimeoutDraft,
  };
}
