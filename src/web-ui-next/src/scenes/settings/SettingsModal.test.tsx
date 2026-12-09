import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { FLINT_PAPER_ID } from '@/tokens';
import { SettingsModal } from './SettingsModal';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('Kettu SettingsModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useAppShellStore.getState().reset();
    useSettingsConfigStore.getState().reset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders centered Kettu settings overlay, switches skin, and guards unsaved dirty drafts on close', async () => {
    useAppShellStore.getState().openSettings('appearance');

    await act(async () => {
      root.render(<SettingsModal />);
    });

    // Modal portals into document.body
    expect(document.body.textContent).toContain('外观与皮肤');
    expect(document.body.textContent).toContain('Flint Obsidian');
    expect(document.body.textContent).toContain('Flint Paper');

    // Click Flint Paper skin preview card
    const paperButton = document.body.querySelector<HTMLButtonElement>(
      `button[data-skin-id="${FLINT_PAPER_ID}"]`,
    );
    expect(paperButton).not.toBeNull();
    await act(async () => {
      paperButton?.click();
    });
    expect(useSettingsConfigStore.getState().skinId).toBe(FLINT_PAPER_ID);

    // Mark a section dirty and attempt to close via close button -> close guard intercepts
    await act(async () => {
      useSettingsConfigStore.getState().setSectionDirty('models', true);
    });

    const closeBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭设置"]');
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn?.click();
    });

    expect(useAppShellStore.getState().settingsOpen).toBe(true);
    expect(document.body.textContent).toContain('放弃并关闭');

    // Confirm discard and close
    const discardBtn = [...document.body.querySelectorAll('button')].find(btn =>
      btn.textContent?.includes('放弃并关闭'),
    );
    expect(discardBtn).toBeDefined();
    await act(async () => {
      discardBtn?.click();
    });

    expect(useAppShellStore.getState().settingsOpen).toBe(false);
    expect(useSettingsConfigStore.getState().hasDirtySections()).toBe(false);
  });
});
