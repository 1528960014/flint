// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from '../../settingsStore';
import { TerminalSection } from './TerminalSettingsPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  getConfig: vi.fn(),
  setConfig: vi.fn(async () => {}),
  getAvailableShells: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.t }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/infrastructure/config/hooks/useConfigSeed', () => ({
  useConfigSeed: () => ({
    loaded: false,
    get: (_key: string, fallback: unknown) => fallback,
  }),
}));

vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    getConfig: (...args: unknown[]) => mocks.getConfig(...args),
    setConfig: (...args: unknown[]) => mocks.setConfig(...args),
  },
}));

vi.mock('@/tools/terminal/services', () => ({
  getTerminalService: () => ({
    getAvailableShells: () => mocks.getAvailableShells(),
  }),
}));

describe('TerminalSection cold-start anchor & i18n keys (P2-02 & P2-07)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useSettingsStore.setState({
      activePageId: 'development.workspace',
      activeSectionId: 'terminal',
      navigationRequestId: 1,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('activates section anchor after async cold-start loading finishes and renders i18n keys without hardcoded Chinese', async () => {
    let resolveConfig!: (val: Record<string, unknown>) => void;
    let resolveShells!: (val: Array<{ name: string; path: string; shellType: string; available: boolean }>) => void;

    mocks.getConfig.mockResolvedValue({
      default_shell: '',
      font_family: 'Fira Code',
      font_size: 14,
      cursor_style: 'block',
      cursor_blink: true,
      scrollback: 10000,
    });
    mocks.getAvailableShells.mockResolvedValue([
      { name: 'PowerShell', path: 'pwsh', shellType: 'PowerShell', available: true },
    ]);
    mocks.getConfig.mockImplementationOnce(
      () => new Promise((resolve) => { resolveConfig = resolve; }),
    );
    mocks.getAvailableShells.mockImplementationOnce(
      () => new Promise((resolve) => { resolveShells = resolve; }),
    );

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    await act(async () => {
      root.render(<TerminalSection />);
    });

    // 冷启动加载态期间目标锚点尚未挂载，不触发误定位
    expect(document.getElementById('settings-section-terminal')).toBeNull();
    expect(scrollSpy).not.toHaveBeenCalled();

    // 异步配置与 Shell 列表返回后，锚点挂载并立即触发冷启动定位与高亮
    await act(async () => {
      resolveConfig({
        default_shell: '',
        font_family: 'Fira Code',
        font_size: 14,
        cursor_style: 'block',
        cursor_blink: true,
        scrollback: 10000,
      });
      resolveShells([
        { name: 'PowerShell', path: 'pwsh', shellType: 'PowerShell', available: true },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });

    const anchor = document.getElementById('settings-section-terminal');
    expect(anchor).not.toBeNull();
    expect(scrollSpy).toHaveBeenCalled();
    expect(anchor?.getAttribute('data-settings-flash')).toBe('true');

    // 验证全部文案均来自 settings/application locale key，无残留硬编码中文
    const text = container.textContent ?? '';
    expect(text).toContain('terminal.appearance.fontFamilyLabel');
    expect(text).toContain('terminal.appearance.fontSizeLabel');
    expect(text).toContain('terminal.appearance.cursorStyleLabel');
    expect(text).toContain('terminal.appearance.cursorBlinkLabel');
    expect(text).toContain('terminal.buffer.disclosureSummary');
    expect(text).not.toMatch(/[\u4e00-\u9fff]/);
  });
});
