// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { configAPI } from '@/infrastructure/api/service-api/ConfigAPI';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { activateSurface } from '@/infrastructure/peer-device/deviceSurface';
import { effectiveStreamTimeouts, parseStreamTimeoutInput, STREAM_TIMEOUTS } from '../modelSettingsDraftHelpers';
import { useStreamTimeoutsController } from './useStreamTimeoutsController';

const idle = STREAM_TIMEOUTS.idle.path;
const ttft = STREAM_TIMEOUTS.ttft.path;
const notification = { error: vi.fn(), success: vi.fn(), warning: vi.fn() };
const t = (key: string) => key;

function pending() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it('separates defaults, the TTFT guard and the idle limit for new sessions', () => {
  expect(parseStreamTimeoutInput('idle', ' ', true)).toBeNull();
  expect(parseStreamTimeoutInput('ttft', '', true)).toBeNull();
  expect(parseStreamTimeoutInput('idle', '0', true)).toBeUndefined();
  expect(parseStreamTimeoutInput('ttft', '0', true)).toBe(0);
  expect(parseStreamTimeoutInput('ttft', '0', false)).toBeUndefined();
  for (const field of ['idle', 'ttft'] as const) {
    const { min, max } = STREAM_TIMEOUTS[field];
    for (const value of [min - 1, max + 1, -5, '2e2', '15.5']) {
      expect(parseStreamTimeoutInput(field, String(value), true)).toBeUndefined();
    }
    for (const value of [min, 50, max]) {
      expect(parseStreamTimeoutInput(field, String(value), true)).toBe(value);
    }
  }
  expect(effectiveStreamTimeouts({ idle: null, ttft: null })).toEqual({ idle: 120, ttft: 90 });
  expect(effectiveStreamTimeouts({ idle: 0, ttft: 0 })).toEqual({ idle: 120, ttft: 120 });
  expect(effectiveStreamTimeouts({ idle: 2, ttft: 1 })).toEqual({ idle: 10, ttft: 5 });
  expect(effectiveStreamTimeouts({ idle: 4000, ttft: 2000 })).toEqual({ idle: 3600, ttft: 1800 });
  expect(effectiveStreamTimeouts({ idle: 60, ttft: 90 }).ttft).toBe(60);
});

describe('stream timeout drafts', () => {
  let root: Root;
  let controller: ReturnType<typeof useStreamTimeoutsController>;
  let stored: Record<string, unknown>;
  function Harness() {
    controller = useStreamTimeoutsController({ t, notification });
    return null;
  }
  const mount = () => act(async () => root.render(<Harness />));
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    activateSurface('local');
    root = createRoot(document.createElement('div'));
    stored = { [idle]: 120, [ttft]: 90 };
    vi.spyOn(api, 'invoke').mockRejectedValue(new Error('Method not found: patch_config'));
    vi.spyOn(configAPI, 'getConfigs').mockImplementation(async () => ({ ...stored }));
    vi.spyOn(configManager, 'hasCachedConfig').mockReturnValue(false);
    vi.spyOn(configManager, 'getConfig').mockImplementation(async <T,>(path?: string) => stored[path!] as T);
    vi.spyOn(configManager, 'setConfig').mockImplementation(async (path, value) => { stored[path] = value; });
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.clearAllMocks();
    activateSurface('local');
  });

  it.each([idle, ttft])('waits for the late commit when %s fails first and discards to the confirmed pair', async failed => {
    const late = pending();
    vi.mocked(configManager.setConfig).mockImplementation(async (path, value) => {
      if (path === failed) throw new Error('Rejected');
      await late.promise;
      stored[path] = value;
    });
    await mount();
    act(() => {
      controller.setStreamIdleTimeoutInput('50');
      controller.setStreamTtftTimeoutInput('30');
    });
    let save!: Promise<boolean>;
    await act(async () => { save = controller.handleSaveStreamTimeouts(); });
    expect(controller.isStreamTimeoutSaving).toBe(true);
    expect(configAPI.getConfigs).not.toHaveBeenCalled();
    await act(async () => {
      late.resolve();
      expect(await save).toBe(false);
    });
    expect(notification.success).not.toHaveBeenCalled();
    expect(controller.streamTimeoutSaveError).toContain(failed === idle ? 'streamIdleTimeout.label' : 'streamTtftTimeout.label');
    expect(controller.isStreamTimeoutDirty).toBe(true);
    act(() => controller.discardStreamTimeoutDraft());
    expect(controller.streamIdleTimeoutInput).toBe(String(stored[idle]));
    expect(controller.streamTtftTimeoutInput).toBe(String(stored[ttft]));
    expect(controller.isStreamTimeoutDirty).toBe(false);
  });

  it('only retries an unconfirmed field, including after a lost acknowledgement', async () => {
    await mount();
    vi.mocked(configManager.setConfig).mockImplementationOnce(async (path, value) => {
      stored[path] = value;
      throw new Error('Acknowledgement lost');
    }).mockRejectedValueOnce(new Error('Write rejected'));
    act(() => {
      controller.setStreamIdleTimeoutInput('');
      controller.setStreamTtftTimeoutInput('0');
    });
    await act(async () => { expect(await controller.handleSaveStreamTimeouts()).toBe(false); });
    expect(controller.savedStreamTimeouts).toEqual({ idle: null, ttft: 90 });
    expect(controller.streamTtftTimeoutInput).toBe('0');
    await act(async () => { expect(await controller.handleSaveStreamTimeouts()).toBe(true); });
    expect(vi.mocked(configManager.setConfig).mock.calls).toEqual([[idle, null], [ttft, 0], [ttft, 0]]);
    expect(controller.isStreamTimeoutDirty).toBe(false);
  });

  it('uses the host readback instead of an acknowledged but different submitted value', async () => {
    await mount();
    act(() => controller.setStreamTtftTimeoutInput('40'));
    vi.mocked(configManager.setConfig).mockImplementationOnce(async () => { stored[ttft] = 60; });
    await act(async () => { expect(await controller.handleSaveStreamTimeouts()).toBe(false); });
    expect(configAPI.getConfigs).toHaveBeenCalledWith([idle, ttft]);
    expect(controller.streamTtftTimeoutInput).toBe('40');
    act(() => controller.discardStreamTimeoutDraft());
    expect(controller.streamTtftTimeoutInput).toBe('60');
  });

  it('locks on incomplete initial or post-save reads, and rechecks before offering discard', async () => {
    vi.mocked(configManager.getConfig).mockRejectedValueOnce(new Error('Unavailable'));
    await mount();
    expect(controller.streamTimeoutLoadState).toBe('error');
    act(() => controller.setStreamIdleTimeoutInput('50'));
    expect(await controller.handleSaveStreamTimeouts()).toBe(false);
    expect(configManager.setConfig).not.toHaveBeenCalled();
    await act(async () => controller.loadStreamTimeouts());
    act(() => controller.setStreamIdleTimeoutInput('50'));
    vi.mocked(configAPI.getConfigs).mockRejectedValueOnce(new Error('Read failed'));
    await act(async () => { expect(await controller.handleSaveStreamTimeouts()).toBe(false); });
    expect(controller.streamTimeoutLoadState).toBe('error');
    expect(controller.savedStreamTimeouts).toBeNull();
    expect(await controller.handleSaveStreamTimeouts()).toBe(false);
    await act(async () => controller.loadStreamTimeouts());
    expect(controller.streamIdleTimeoutInput).toBe('50');
    expect(controller.isStreamTimeoutDirty).toBe(false);
    expect(configManager.setConfig).toHaveBeenCalledTimes(1);
  });

  it('keeps edits on refresh, ignores an older read, and never writes an untouched sibling', async () => {
    await mount();
    act(() => controller.setStreamTtftTimeoutInput('30'));
    const old = pending();
    vi.mocked(configManager.getConfig).mockImplementationOnce(async <T,>() => {
      await old.promise;
      return 120 as T;
    });
    let reading!: Promise<void>;
    act(() => { reading = controller.loadStreamTimeouts(); });
    expect(await controller.handleSaveStreamTimeouts()).toBe(false);
    stored[idle] = 45;
    await act(async () => controller.loadStreamTimeouts());
    await act(async () => { old.resolve(); await reading; });
    expect(controller.streamIdleTimeoutInput).toBe('45');
    expect(controller.streamTtftTimeoutInput).toBe('30');
    await act(async () => { expect(await controller.handleSaveStreamTimeouts()).toBe(true); });
    expect(vi.mocked(configManager.setConfig).mock.calls).toEqual([[ttft, 30]]);
  });

  it('blocks both writes for an invalid edit and drops a late save on activation change', async () => {
    await mount();
    act(() => {
      controller.setStreamIdleTimeoutInput('50');
      controller.setStreamTtftTimeoutInput('1');
    });
    expect(await controller.handleSaveStreamTimeouts()).toBe(false);
    expect(configManager.setConfig).not.toHaveBeenCalled();
    act(() => controller.setStreamTtftTimeoutInput('90'));
    const late = pending();
    vi.mocked(configManager.setConfig).mockReturnValueOnce(late.promise);
    let save!: Promise<boolean>;
    act(() => { save = controller.handleSaveStreamTimeouts(); });
    stored = { [idle]: 200, [ttft]: 100 };
    await act(async () => { activateSurface('peer-test'); });
    await act(async () => { late.resolve(); expect(await save).toBe(false); });
    expect(controller.savedStreamTimeouts).toEqual({ idle: 200, ttft: 100 });
    expect(notification.success).not.toHaveBeenCalled();
  });

  it('keeps form ready, editable and discardable when a background onConfigChange refresh is slow or fails', async () => {
    let onChange: ((path?: string) => void) | undefined;
    vi.spyOn(configManager, 'onConfigChange').mockImplementation(listener => {
      onChange = listener;
      return () => { onChange = undefined; };
    });
    await mount();
    act(() => controller.setStreamTtftTimeoutInput('42'));
    expect(controller.streamTimeoutLoadState).toBe('ready');
    expect(controller.isStreamTimeoutDirty).toBe(true);

    // 后台刷新在途时不应切回 loading，失败时不应切回 error 锁死用户草稿
    let failRefresh!: (error: Error) => void;
    vi.mocked(configManager.getConfig).mockImplementationOnce(() => new Promise((_, reject) => {
      failRefresh = reject;
    }));
    act(() => onChange?.('ai.stream_idle_timeout_secs'));
    expect(controller.streamTimeoutLoadState).toBe('ready');
    expect(controller.streamTtftTimeoutInput).toBe('42');

    await act(async () => failRefresh(new Error('transient read error')));
    expect(controller.streamTimeoutLoadState).toBe('ready');
    expect(controller.streamTtftTimeoutInput).toBe('42');
    expect(controller.isStreamTimeoutDirty).toBe(true);
    expect(notification.warning).toHaveBeenCalledWith('messages.loadFailed');

    // 草稿仍可直接保存或丢弃
    await act(async () => { expect(await controller.handleSaveStreamTimeouts()).toBe(true); });
    expect(stored[ttft]).toBe(42);
    expect(controller.isStreamTimeoutDirty).toBe(false);
  });

  it('sends explicit set(null) for unlimited timeout and unset only for reset-to-default', async () => {
    const patchCalls: Array<Record<string, unknown>> = [];
    vi.mocked(api.invoke).mockImplementation(async (cmd, payload) => {
      if (cmd === 'patch_config') {
        const req = (payload as { request: { ops: Array<{ path: string; op: string; value?: unknown }> } }).request;
        patchCalls.push(req as unknown as Record<string, unknown>);
        const effective_values: Record<string, unknown> = {};
        for (const op of req.ops) {
          if (op.op === 'set') {
            stored[op.path] = op.value;
            effective_values[op.path] = op.value;
          } else {
            stored[op.path] = 600;
            effective_values[op.path] = 600;
          }
        }
        return { revision: 2, effective_values };
      }
      throw new Error(`unexpected ${cmd}`);
    });
    await mount();
    act(() => controller.setStreamTtftTimeoutInput(''));
    await act(async () => { expect(await controller.handleSaveStreamTimeouts()).toBe(true); });
    expect(patchCalls[0]).toEqual({
      ops: [{ path: ttft, op: 'set', value: null }],
    });
    expect(stored[ttft]).toBeNull();
    expect(controller.savedStreamTimeouts?.ttft).toBeNull();

    await act(async () => { expect(await controller.handleResetStreamTimeout('ttft')).toBe(true); });
    expect(patchCalls[1]).toEqual({
      ops: [{ path: ttft, op: 'unset' }],
    });
    expect(stored[ttft]).toBe(600);
    expect(controller.savedStreamTimeouts?.ttft).toBe(600);
  });
});
