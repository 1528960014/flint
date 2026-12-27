import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { configAPI } from '@/infrastructure/api/service-api/ConfigAPI';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { isUnsupportedRpcError, patchConfigV2 } from '@/infrastructure/api/service-api/ConfigV2API';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { useSettingsDraft } from '@/infrastructure/config/settingsDraftRegistry';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { isTauriRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';
import {
  parseStreamTimeoutInput,
  STREAM_TIMEOUTS,
  type StreamTimeoutField,
  type StreamTimeouts,
} from '../modelSettingsDraftHelpers';

const log = createLogger('ModelSettingsStreamTimeouts');
const fields = ['idle', 'ttft'] as const;
const paths: string[] = fields.map(field => STREAM_TIMEOUTS[field].path);

type TimeoutForm = {
  epoch: number;
  status: 'loading' | 'ready' | 'error';
  saved: StreamTimeouts | null;
  edits: Partial<Record<StreamTimeoutField, string>>;
  saving: boolean;
  saveError: string | null;
  needsReadback: boolean;
};

function emptyForm(epoch: number): TimeoutForm {
  return { epoch, status: 'loading', saved: null, edits: {}, saving: false, saveError: null, needsReadback: false };
}

function snapshot(idle: unknown, ttft: unknown): StreamTimeouts | null {
  // A successful missing-path read is undefined; a rejected read is never a default.
  const valid = (value: unknown): value is number | null | undefined => value == null
    || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  return valid(idle) && valid(ttft) ? { idle: idle ?? null, ttft: ttft ?? null } : null;
}

async function readTimeouts(confirm = false): Promise<StreamTimeouts> {
  // setConfig caches the submitted value on acknowledgement. Verify both keys
  // against one host snapshot, including on retry after a failed readback.
  const fresh = confirm ? await configAPI.getConfigs(paths) : null;
  if (confirm && (!fresh || !paths.every(path => Object.prototype.hasOwnProperty.call(fresh, path)))) {
    throw new Error('Incomplete stream timeout readback');
  }
  const [idle, ttft] = fresh
    ? paths.map(path => fresh[path])
    : await Promise.all(paths.map(path => configManager.getConfig<unknown>(path)));
  const values = snapshot(idle, ttft);
  if (!values) throw new Error('Invalid stream timeout snapshot');
  return values;
}

export interface UseStreamTimeoutsControllerOptions {
  t: (key: string, options?: Record<string, unknown>) => string;
  notification: {
    success: (message: string) => void;
    warning: (message: string) => void;
    error: (message: string) => void;
  };
}

export function useStreamTimeoutsController({ t, notification }: UseStreamTimeoutsControllerOptions) {
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  // Legacy Desktop's product-control binding only accepts positive integers or null.
  const allowTtftZero = scope.surfaceId === 'local' && !isTauriRuntime();
  const seed = useConfigSeed(paths);
  const [form, setForm] = useState<TimeoutForm>(() => {
    const saved = seed.loaded ? snapshot(seed.get(paths[0], null), seed.get(paths[1], null)) : null;
    return { ...emptyForm(scope.epoch), saved, status: saved ? 'ready' : 'loading' };
  });
  // Draft-registry callbacks may run before React commits the pending render.
  const current = useRef(form);
  const revision = useRef(0);
  const feedbackRef = useRef({ notification, t });
  feedbackRef.current = { notification, t };
  const publish = useCallback((next: TimeoutForm) => {
    current.current = next;
    setForm(next);
  }, []);

  const fieldLabel = (field: StreamTimeoutField) => (
    t(field === 'idle' ? 'streamIdleTimeout.label' : 'streamTtftTimeout.label')
  );
  const parse = useCallback((field: StreamTimeoutField, input: string) => (
    parseStreamTimeoutInput(field, input, allowTtftZero)
  ), [allowTtftZero]);

  const reconcile = useCallback((saved: StreamTimeouts, saveError: string | null) => {
    // Refresh untouched fields, but keep uncommitted edits, including invalid input.
    const edits = { ...current.current.edits };
    for (const field of fields) {
      const input = edits[field];
      if (input !== undefined && parse(field, input) === saved[field]) delete edits[field];
    }
    publish({ ...emptyForm(scope.epoch), status: 'ready', saved, edits, saveError });
  }, [parse, publish, scope]);

  const loadStreamTimeouts = useCallback(async (background = false) => {
    if (!scope.isCurrent() || current.current.saving) return;
    // 已有有效基线且非强制回读时，外部刷新走静默模式，避免切回 loading/error 锁死用户草稿与操作栏
    const silent = background && current.current.saved !== null && !current.current.needsReadback;
    const request = ++revision.current;
    if (!silent) publish({ ...current.current, status: 'loading' });
    try {
      const saved = await readTimeouts(current.current.needsReadback);
      if (scope.isCurrent() && revision.current === request) {
        reconcile(saved, silent ? current.current.saveError : null);
      }
    } catch (error) {
      if (!scope.isCurrent() || revision.current !== request) return;
      log.error('Failed to load AI stream timeout config', error);
      if (silent) {
        feedbackRef.current.notification.warning(feedbackRef.current.t('messages.loadFailed'));
        return;
      }
      publish({ ...current.current, status: 'error' });
    }
  }, [publish, reconcile, scope]);

  useLayoutEffect(() => {
    if (current.current.epoch !== scope.epoch) publish(emptyForm(scope.epoch));
    if (!current.current.saved) void loadStreamTimeouts(false);
    const unsubscribe = configManager.onConfigChange(path => {
      if (!path || path === 'ai' || paths.includes(path)) void loadStreamTimeouts(true);
    });
    return () => { revision.current++; unsubscribe(); };
  }, [loadStreamTimeouts, publish, scope]);

  const updateInput = (field: StreamTimeoutField, input: string) => {
    const state = current.current;
    if (!scope.isCurrent() || state.status !== 'ready' || !state.saved || state.saving) return;
    const edits = { ...state.edits };
    if (input === String(state.saved[field] ?? '')) delete edits[field];
    else edits[field] = input;
    publish({ ...state, edits, saveError: null });
  };

  const handleSaveStreamTimeouts = async (): Promise<boolean> => {
    const state = current.current;
    if (!scope.isCurrent() || state.status !== 'ready' || !state.saved || state.saving) return false;
    const changes: Partial<StreamTimeouts> = {};
    for (const field of fields) {
      const input = state.edits[field];
      if (input === undefined) continue;
      const value = parse(field, input);
      if (value === undefined) {
        const { min, max } = STREAM_TIMEOUTS[field];
        const zero = field === 'ttft' && allowTtftZero ? '0, ' : '';
        notification.warning(`${fieldLabel(field)}: ${zero}${min}–${max}`);
        return false;
      }
      if (value !== state.saved[field]) changes[field] = value;
    }
    const changed = fields.filter(field => changes[field] !== undefined);
    if (!changed.length) {
      reconcile(state.saved, null);
      return true;
    }

    const request = ++revision.current;
    publish({ ...state, saving: true, saveError: null });
    // Prefer atomic multi-key patch_config on Wave 3 hosts; on older hosts preserve
    // the exact parallel per-key setConfig contract (including null writes and late commits).
    scope.assertCurrent('write stream timeout');
    // Explicit `null` means "unlimited" (`{ op: 'set', value: null }`), NOT `unset`
    // (which restores the backend default of 600s).
    const ops = changed.map(field => ({
      path: STREAM_TIMEOUTS[field].path,
      op: 'set' as const,
      value: changes[field] === null ? null : changes[field],
    }));
    let results: PromiseSettledResult<void>[];
    try {
      const response = await patchConfigV2({ ops });
      configManager.notifyExternalPathsChanged(
        ops.map(op => op.path),
        response?.effective_values,
      );
      results = [{ status: 'fulfilled', value: undefined }];
    } catch (error) {
      if (!isUnsupportedRpcError(error)) {
        results = [{ status: 'rejected', reason: error }];
      } else {
        results = await Promise.allSettled(changed.map(async field => {
          scope.assertCurrent('write stream timeout');
          await configManager.setConfig(STREAM_TIMEOUTS[field].path, changes[field]);
        }));
      }
    }
    if (!scope.isCurrent() || revision.current !== request) return false;
    try {
      const saved = await readTimeouts(true);
      if (!scope.isCurrent() || revision.current !== request) return false;
      const failed = changed.filter(field => saved[field] !== changes[field]);
      if (failed.length) {
        const confirmed = changed.filter(field => !failed.includes(field));
        const message = [
          `${t('messages.saveFailed')}: ${failed.map(fieldLabel).join(', ')}`,
          ...confirmed.map(field => `${t('streamIdleTimeout.saveSuccess')}: ${fieldLabel(field)}`),
        ].join(' · ');
        log.warn('Stream timeout changes not confirmed', { failed, results: results.map(result => result.status) });
        reconcile(saved, message);
        notification.error(message);
        return false;
      }
      reconcile(saved, null);
      notification.success(t('streamIdleTimeout.saveSuccess'));
      return true;
    } catch (error) {
      if (!scope.isCurrent() || revision.current !== request) return false;
      // Do not offer the pre-save pair as a discard target when the result is unknown.
      log.error('Failed to confirm AI stream timeout config', error);
      publish({ ...state, saved: null, status: 'error', needsReadback: true });
      notification.error(t('messages.loadFailedLocked'));
      return false;
    }
  };

  const discardStreamTimeoutDraft = () => {
    if (!scope.isCurrent() || current.current.saving) return;
    publish({ ...current.current, edits: {}, saveError: null });
  };

  const clearFieldEdit = (field: StreamTimeoutField) => {
    if (!scope.isCurrent() || current.current.saving) return;
    if (current.current.edits[field] === undefined) return;
    const edits = { ...current.current.edits };
    delete edits[field];
    publish({ ...current.current, edits, saveError: null });
  };

  const getLatestSaveError = () => current.current.saveError;

  const handleResetStreamTimeout = async (field: StreamTimeoutField): Promise<boolean> => {
    const state = current.current;
    if (!scope.isCurrent() || state.status !== 'ready' || !state.saved || state.saving) return false;
    const request = ++revision.current;
    publish({ ...state, saving: true, saveError: null });
    scope.assertCurrent('reset stream timeout');
    const path = STREAM_TIMEOUTS[field].path;
    try {
      const response = await patchConfigV2({ ops: [{ path, op: 'unset' }] });
      configManager.notifyExternalPathsChanged([path], response?.effective_values);
    } catch (error) {
      if (!isUnsupportedRpcError(error)) {
        publish({ ...current.current, saving: false, saveError: String(error) });
        return false;
      }
      await configManager.resetConfig(path);
    }
    if (!scope.isCurrent() || revision.current !== request) return false;
    try {
      const saved = await readTimeouts(true);
      if (!scope.isCurrent() || revision.current !== request) return false;
      reconcile(saved, null);
      notification.success(t('streamIdleTimeout.saveSuccess'));
      return true;
    } catch (error) {
      if (!scope.isCurrent() || revision.current !== request) return false;
      log.error('Failed to confirm reset stream timeout config', error);
      publish({ ...state, saved: null, status: 'error', needsReadback: true });
      notification.error(t('messages.loadFailedLocked'));
      return false;
    }
  };

  const visible = form.epoch === scope.epoch ? form : emptyForm(scope.epoch);
  const input = (field: StreamTimeoutField) => visible.edits[field] ?? String(visible.saved?.[field] ?? '');
  const invalid = (field: StreamTimeoutField) => visible.edits[field] !== undefined && parse(field, input(field)) === undefined;
  const isStreamTimeoutDirty = fields.some(field => visible.edits[field] !== undefined);
  useSettingsDraft({
    id: 'model-stream-timeouts',
    pageId: 'ai.models',
    label: t('streamIdleTimeout.title'),
    dirty: isStreamTimeoutDirty,
    saving: visible.saving,
    save: handleSaveStreamTimeouts,
    discard: discardStreamTimeoutDraft,
  });

  return {
    allowTtftZero,
    savedStreamTimeouts: visible.saved,
    streamTimeoutLoadState: visible.status,
    streamIdleTimeoutInput: input('idle'),
    setStreamIdleTimeoutInput: (value: string) => updateInput('idle', value),
    streamTtftTimeoutInput: input('ttft'),
    setStreamTtftTimeoutInput: (value: string) => updateInput('ttft', value),
    isStreamIdleTimeoutInvalid: invalid('idle'),
    isStreamTtftTimeoutInvalid: invalid('ttft'),
    isStreamTimeoutInvalid: fields.some(invalid),
    isStreamTimeoutDirty,
    isStreamTimeoutSaving: visible.saving,
    streamTimeoutSaveError: visible.saveError,
    loadStreamTimeouts: () => loadStreamTimeouts(false),
    handleSaveStreamTimeouts,
    handleResetStreamTimeout,
    clearFieldEdit,
    getLatestSaveError,
    discardStreamTimeoutDraft,
  };
}
