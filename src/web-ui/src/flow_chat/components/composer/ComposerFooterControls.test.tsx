/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ComposerContextUsageRing,
  ComposerEngineOrPermissionBadge,
} from './ComposerFooterControls';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

describe('ComposerFooterControls', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    class TestResizeObserver {
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('renders only the clean external engine name without any ACP suffix and supports an optional icon slot', async () => {
    await act(async () => {
      root.render(
        <ComposerEngineOrPermissionBadge
          isExternalEngine
          externalEngineId="omp"
          externalEngineIcon={<span data-testid="future-engine-icon" />}
        />,
      );
    });

    const badge = container.querySelector('[data-testid="chat-input-engine-badge"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe('OMP');
    expect(badge?.textContent).not.toContain('ACP');
    expect(badge?.querySelector('[data-testid="future-engine-icon"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-input-permission-trigger"]')).toBeNull();
  });

  it('renders the inline permission pill for Flint native sessions and switches modes via anchored menu', async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <ComposerEngineOrPermissionBadge
          isExternalEngine={false}
          permissionControl={{
            mode: 'full_access',
            onChange,
          }}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="chat-input-permission-trigger"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('data-permission-mode')).toBe('full_access');
    expect(trigger?.textContent).toContain('chatInput.permissionMode.fullAccess.label');

    await act(async () => {
      trigger!.click();
    });

    const menu = document.body.querySelector('[data-testid="chat-input-permission-menu"]');
    expect(menu).not.toBeNull();
    const askOption = document.body.querySelector<HTMLButtonElement>('[data-testid="chat-input-permission-option-ask"]');
    expect(askOption).not.toBeNull();

    await act(async () => {
      askOption!.click();
    });
    expect(onChange).toHaveBeenCalledWith('ask');
  });

  it('unifies external engine badge and permission trigger inside a twin dock with chevron and shield-zap icon for full_access', async () => {
    await act(async () => {
      root.render(
        <ComposerEngineOrPermissionBadge
          isExternalEngine
          externalEngineId="antigravity"
          permissionControl={{
            mode: 'full_access',
            onChange: vi.fn(),
          }}
        />,
      );
    });

    const dock = container.querySelector('[data-openbitfun-part="enginePermDock"]');
    expect(dock?.getAttribute('data-dock-mode')).toBe('twin');
    expect(dock?.querySelector('.openbitfun-chat-input__engine-perm-divider')).not.toBeNull();
    expect(dock?.querySelector('[data-testid="chat-input-engine-badge"]')?.textContent).toBe('Antigravity');
    const trigger = dock?.querySelector('[data-testid="chat-input-permission-trigger"]');
    expect(trigger?.querySelector('.openbitfun-chat-input__permission-chevron')).not.toBeNull();
    // ShieldZapIcon uses the bolt path inside the shield for full_access
    expect(trigger?.querySelector('svg path[d="m13 8-3 4h4l-3 4"]')).not.toBeNull();
  });

  it('renders the compact context usage ring with percentage and shows a clean estimated breakdown when ACP returns Not implemented', async () => {
    const anchorRef = { current: container } as React.RefObject<HTMLElement>;
    const loadContext = vi.fn(async () => ({
      sessionId: 'acp-session',
      modelId: 'glm-5.3-flash',
      contextWindow: 100_000,
      unavailableReason: 'Not implemented',
    }));

    await act(async () => {
      root.render(
        <ComposerContextUsageRing
          currentTokens={30_000}
          maxTokens={100_000}
          usageSource="acp_context"
          anchorRef={anchorRef}
          loadContext={loadContext}
          onOpen={vi.fn()}
        />,
      );
    });

    const ringButton = container.querySelector<HTMLButtonElement>('[data-testid="chat-input-context-ring"]');
    expect(ringButton).not.toBeNull();
    expect(ringButton?.textContent).toContain('usage.percent:{"value":30}');

    await act(async () => {
      ringButton!.click();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const popover = document.body.querySelector('[data-testid="context-usage-popover"]');
    expect(popover).not.toBeNull();
    expect(popover?.querySelector('[data-testid="context-usage-estimated-breakdown"]')).not.toBeNull();
    expect(popover?.textContent).toContain('usage.context.categories.systemPrompt');
    expect(popover?.textContent).toContain('usage.context.unused');
    expect(popover?.textContent).toContain('usage.context.estimatedFallbackNote');
    expect(popover?.textContent).not.toContain('Not implemented');
  });
});
