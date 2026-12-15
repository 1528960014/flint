import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk, type AcpSessionOptions } from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { AcpComposerControls } from './AcpComposerControls';

describe('AcpComposerControls cross-account model fallback', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reloads on acp:accountSwitched and falls back gracefully when prior model is unavailable', async () => {
    const initial: AcpSessionOptions = {
      currentModelId: 'model-pro',
      availableModels: [{ id: 'model-pro', name: 'Model Pro', description: null }],
      modelConfigId: null,
      configOptions: [],
      contextUsage: null,
    };
    const switchedOptions: AcpSessionOptions = {
      currentModelId: 'model-pro',
      availableModels: [{ id: 'model-flash', name: 'Model Flash', description: null }],
      modelConfigId: null,
      configOptions: [],
      contextUsage: null,
    };
    const spy = vi
      .spyOn(daemonSdk.acp, 'getSessionOptions')
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(switchedOptions);

    await act(async () => {
      root.render(
        <AcpComposerControls
          target={{ sessionId: 's1', clientId: 'antigravity', workspaceId: 'w1', workspacePath: '/repo' }}
          disabled={false}
          run={op => void op()}
        />,
      );
    });
    expect(spy).toHaveBeenCalledTimes(1);

    await act(async () => {
      domainEventBus.emit('acp:accountSwitched', { accountId: 'acct-b' });
    });
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(host.textContent).toContain('原模型 model-pro 在当前账号不可用');
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="选择 AI 模型"]')!;
    expect(select.value).toBe('model-flash');
  });
});
