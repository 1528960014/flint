import { describe, expect, it, vi } from 'vitest';
import { DaemonEventStream } from './eventStream';
import type { DesktopHostBridge } from './types/common';

describe('shared host event subscriptions', () => {
  it('fans out once per owner and removes the native listener only on the last release', () => {
    const close = vi.fn();
    const native = vi.fn((_event: string, _fn: (payload: unknown) => void) => close);
    const bridge = { transport: { listen: native } } as unknown as DesktopHostBridge;
    const stream = new DaemonEventStream({ getBridge: () => bridge });
    const scene = vi.fn(), shell = vi.fn();
    const offScene = stream.listen('shared', scene);
    const offShell = stream.listen('shared', shell);
    expect(native).toHaveBeenCalledTimes(1);
    const send = native.mock.calls[0]![1];
    send('a'); offScene(); offScene(); send('b');
    expect(scene.mock.calls).toEqual([['a']]);
    expect(shell.mock.calls).toEqual([['a'], ['b']]);
    expect(close).not.toHaveBeenCalled();
    offShell(); expect(close).toHaveBeenCalledTimes(1);
    const release = stream.listen('shared', shell);
    expect(native).toHaveBeenCalledTimes(2);
    release(); expect(close).toHaveBeenCalledTimes(2);
  });
});
