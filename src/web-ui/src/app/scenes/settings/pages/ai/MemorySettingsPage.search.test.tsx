// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigPageSearchProvider } from '@/infrastructure/config/components/common';
import { useSuperAgentStore } from '@/core/super-agent';
import MemorySettingsPage from './MemorySettingsPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
    i18n: { language: 'zh-CN' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/shared/notification-system', () => ({
  useNotification: () => ({
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  }),
}));

vi.mock('@/infrastructure/config/settingsDraftRegistry', () => ({
  useSettingsDraft: () => {},
}));

vi.mock('./MemorySettingsSection', () => ({
  default: () => <div data-testid="memory-settings-section-stub" />,
}));

describe('MemorySettingsPage real vector search preserve behavior (P2-01)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useSuperAgentStore.setState({
      overview: {
        chiefConfig: {
          engine: 'Standard',
          displayName: 'Chief',
          modelId: '',
          maxConcurrentWriteWorkers: 4,
          maxRetryRounds: 2,
          proactiveEnabled: true,
          updatedAt: '2026-12-25T00:00:00Z',
        },
        vectorConfig: {
          enabled: true,
          providerKind: 'local_ollama',
          endpoint: 'http://127.0.0.1:11434/v1',
          model: 'bge-m3',
          dimensions: 1024,
          hasApiKey: false,
        },
        poolStats: {
          activeWriteWorkers: 0,
          maxConcurrentWriteWorkers: 4,
          activeReadonlyWorkers: 0,
          pendingApprovals: 0,
          activeAlerts: 0,
        },
        missions: [],
        workers: [],
        approvals: [],
        alerts: [],
        profiles: [],
        timeline: [],
        threads: [],
      },
      loading: false,
      error: null,
      busyAction: null,
      busyActions: {},
      subscribed: true,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('auto-expands vector disclosure and keeps the save row visible when searching "向量维度"', async () => {
    await act(async () => {
      root.render(
        <ConfigPageSearchProvider query="向量维度" mode="filter">
          <MemorySettingsPage pageId="ai.memory" navigationRequestId={1} />
        </ConfigPageSearchProvider>,
      );
    });

    const disclosure = container.querySelector<HTMLElement>('[data-openbitfun-component="disclosure"]')!;
    expect(disclosure).not.toBeNull();
    expect(disclosure.getAttribute('data-open')).toBe('true');

    const rows = Array.from(container.querySelectorAll<HTMLElement>('.openbitfun-config-page-row'));
    const dimensionRow = rows.find((row) => row.textContent?.includes('向量维度'))!;
    const saveRow = rows.find((row) => row.textContent?.includes('保存向量检索配置'))!;
    const endpointRow = rows.find((row) => row.textContent?.includes('服务地址'))!;

    expect(dimensionRow.getAttribute('data-settings-search-match')).toBe('true');
    expect(dimensionRow.getAttribute('data-settings-search-hidden')).toBeNull();
    expect(endpointRow.getAttribute('data-settings-search-hidden')).toBe('true');
    // 向量保存行必须保持可见，方便用户改完维度直接点击保存
    expect(saveRow.getAttribute('data-settings-search-preserve')).toBe('true');
    expect(saveRow.getAttribute('data-settings-search-hidden')).toBeNull();
    expect(saveRow.textContent).toContain('保存配置');
  });
});
