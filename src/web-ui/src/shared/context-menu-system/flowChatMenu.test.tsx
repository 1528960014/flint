// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextType, type FlowChatContext } from './types/context.types';

const mocks = vi.hoisted(() => ({
  emit: vi.fn(),
  execute: vi.fn(),
  notifyError: vi.fn(),
  writeText: vi.fn(),
}));

vi.mock('@/infrastructure/i18n', () => ({
  i18nService: { t: (key: string) => key, getT: () => (key: string) => key },
}));

vi.mock('@/infrastructure/event-bus', () => ({
  globalEventBus: { emit: mocks.emit },
}));

vi.mock('@/shared/notification-system', () => ({
  notificationService: { error: mocks.notifyError },
}));

vi.mock('./commands/CommandExecutor', () => ({
  commandExecutor: { execute: mocks.execute },
}));

import { FlowChatMenuProvider } from './providers/FlowChatMenuProvider';

function flowChatContext(overrides: Partial<FlowChatContext> = {}): FlowChatContext {
  const targetElement = document.createElement('div');
  targetElement.textContent = 'Fallback element text';
  document.body.append(targetElement);
  return {
    type: ContextType.FLOWCHAT_TEXT_BLOCK,
    event: new MouseEvent('contextmenu'),
    targetElement,
    position: { x: 0, y: 0 },
    timestamp: Date.now(),
    ...overrides,
  } as FlowChatContext;
}

function itemsOf(context: FlowChatContext) {
  return new FlowChatMenuProvider().getMenuItems(context);
}

describe('FlowChatMenuProvider error surfacing', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: mocks.writeText },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    document.body.replaceChildren();
  });

  it('reports element copy failures through notificationService instead of an unheard event-bus toast', async () => {
    mocks.writeText.mockRejectedValueOnce(new Error('clipboard denied'));

    const items = await itemsOf(flowChatContext());
    const copyElement = items.find(item => item.id === 'flowchat-copy-element');
    expect(copyElement).toBeDefined();
    await copyElement!.onClick?.({} as never);

    expect(mocks.notifyError).toHaveBeenCalledWith('errors:general.copyFailed');
    expect(mocks.emit).not.toHaveBeenCalledWith('toast:error', expect.anything());
  });

  it('reports tool input copy failures through notificationService', async () => {
    mocks.writeText.mockRejectedValueOnce(new Error('clipboard denied'));

    const items = await itemsOf(flowChatContext({
      type: ContextType.FLOWCHAT_TOOL_CARD,
      metadata: { flowItem: { toolCall: { input: { command: 'build' } } } },
    }));
    const copyInput = items.find(item => item.id === 'flowchat-copy-tool-input');
    expect(copyInput).toBeDefined();
    await copyInput!.onClick?.({} as never);

    expect(mocks.notifyError).toHaveBeenCalledWith('errors:general.copyFailed');
    expect(mocks.emit).not.toHaveBeenCalledWith('toast:error', expect.anything());
  });

  it('reports tool output copy failures through notificationService', async () => {
    mocks.writeText.mockRejectedValueOnce(new Error('clipboard denied'));

    const items = await itemsOf(flowChatContext({
      type: ContextType.FLOWCHAT_TOOL_CARD,
      metadata: { flowItem: { toolCall: { input: {} }, toolResult: { result: 'raw output' } } },
    }));
    const copyOutput = items.find(item => item.id === 'flowchat-copy-tool-output');
    expect(copyOutput).toBeDefined();
    await copyOutput!.onClick?.({} as never);

    expect(mocks.notifyError).toHaveBeenCalledWith('errors:general.copyFailed');
    expect(mocks.emit).not.toHaveBeenCalledWith('toast:error', expect.anything());
  });

  it('stays silent for successful copies', async () => {
    mocks.writeText.mockResolvedValueOnce(undefined);

    const items = await itemsOf(flowChatContext());
    await items.find(item => item.id === 'flowchat-copy-element')!.onClick?.({} as never);

    expect(mocks.notifyError).not.toHaveBeenCalled();
  });
});
