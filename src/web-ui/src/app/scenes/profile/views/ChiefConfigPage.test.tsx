// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChiefConfigPage from './ChiefConfigPage';
import { useSuperAgentStore } from '@/core/super-agent';
import { useSceneStore } from '@/app/stores/sceneStore';
import {
  activateSurface,
  LOCAL_SURFACE_ID,
} from '@/infrastructure/peer-device/deviceSurface';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  updateWorkspaceInfo: vi.fn(async () => ({})),
  renameWorkspace: vi.fn(async () => ({})),
  syncChiefWorkspaceWithConfig: vi.fn(async (ws: unknown) => ws),
  openGallery: vi.fn(),
  openChief: vi.fn(),
  openAssistant: vi.fn(),
  getOptionalConfig: vi.fn(async (key: string) => {
    if (key === 'ai.models') {
      return [
        { id: 'chief-model-a', name: 'Chief Model A', model_name: 'chief-model-a', provider: 'openai', enabled: true },
        { id: 'chief-model-b', name: 'Chief Model B', model_name: 'chief-model-b', provider: 'anthropic', enabled: true },
      ];
    }
    return undefined;
  }),
  listMemories: vi.fn(async () => ({
    entries: [],
    scopes: [{ id: 'assistant' as const, entryCount: 4, evergreenCount: 4, episodicCount: 0 }],
    generatedAt: '',
  })),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => ({
    allAssistantWorkspacesList: [
      {
        id: 'chief-ws',
        assistantId: 'chief',
        name: 'Super Agent',
        rootPath: '/assistants/chief',
        workspaceKind: 'assistant',
        harnessType: 'builtin',
        harnessModelId: '',
        tags: ['flint-chief'],
      },
    ],
    updateWorkspaceInfo: mocks.updateWorkspaceInfo,
    renameWorkspace: mocks.renameWorkspace,
  }),
}));

vi.mock('../nurseryStore', () => ({
  useNurseryStore: () => ({
    openGallery: mocks.openGallery,
    openChief: mocks.openChief,
    openAssistant: mocks.openAssistant,
  }),
}));

vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    getOptionalConfig: mocks.getOptionalConfig,
  },
}));

vi.mock('@/features/memory-workbench/memoryWorkbenchApi', () => ({
  memoryWorkbenchApi: {
    listMemories: mocks.listMemories,
  },
}));

vi.mock('@/app/scenes/my-agent/useAgentIdentityDocument', () => ({
  runWithIdentityFileLock: async (_wsId: string, _path: string, task: () => Promise<unknown>) => task(),
  waitForIdentityFileIdle: async () => {},
  useAgentIdentityDocument: () => ({
    document: { name: 'Super Agent', creature: 'Coordinator', vibe: 'Steady', avatar: '', emoji: '' },
    saveStatus: 'idle',
    loading: false,
    hasUnsavedChanges: false,
    updateField: vi.fn(),
    flushSave: vi.fn(async () => true),
    reload: vi.fn(async () => {}),
    resetPersonaFiles: vi.fn(async () => {}),
  }),
}));

vi.mock('@/core/super-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/super-agent')>();
  return {
    ...actual,
    ensureChiefAssistantWorkspace: vi.fn(async () => null),
    syncChiefWorkspaceWithConfig: (...args: unknown[]) => mocks.syncChiefWorkspaceWithConfig(...args),
  };
});

vi.mock('@/shared/notification-system', () => ({
  notificationService: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

describe('ChiefConfigPage (merged into unified AssistantSettingsPanel)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    activateSurface(LOCAL_SURFACE_ID, () => {});
    window.localStorage.clear();
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    useSuperAgentStore.setState({
      overview: {
        chiefConfig: {
          engine: 'Standard',
          displayName: 'Super Agent',
          modelId: '',
          maxConcurrentWriteWorkers: 4,
          maxRetryRounds: 2,
          proactiveEnabled: true,
          updatedAt: '2026-12-25T00:00:00Z',
        },
        vectorConfig: {
          enabled: false,
          providerKind: 'cloud_open_ai',
          endpoint: '',
          model: '',
          dimensions: null,
          hasApiKey: false,
        },
        poolStats: {
          activeWriteWorkers: 1,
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
      lastBatchResult: null,
      searchResult: null,
      searching: false,
      subscribed: true,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('renders Chief with coordinator badge, real model dropdown, orchestration tab, and hides self-routing notes', async () => {
    const updateChiefSpy = vi
      .spyOn(useSuperAgentStore.getState(), 'updateChiefConfig')
      .mockImplementation(async (patch) => {
        const current = useSuperAgentStore.getState().overview!;
        useSuperAgentStore.setState({
          overview: {
            ...current,
            chiefConfig: { ...current.chiefConfig, ...patch },
          },
        });
        return useSuperAgentStore.getState().overview!.chiefConfig;
      });
    const runPatrolSpy = vi
      .spyOn(useSuperAgentStore.getState(), 'runPatrol')
      .mockResolvedValue([]);
    const openSceneSpy = vi.spyOn(useSceneStore.getState(), 'openScene').mockImplementation(() => {});

    try {
      await act(async () => {
        root.render(<ChiefConfigPage />);
      });

      const page = container.querySelector<HTMLElement>('[data-testid="chief-config-page"]')!;
      expect(page).not.toBeNull();
      expect(page.getAttribute('data-chief-mode')).toBe('true');

      // Chief 徽章正确显示 chief.tierBadge，绝不误标 L1
      const roleBadge = container.querySelector('[data-testid="assistant-settings-role-badge"]')!;
      expect(roleBadge.textContent).toBe('chief.tierBadge');
      expect(container.textContent).not.toContain('settings.superAgent.l1TierBadge');

      // Chief 默认模型是真实 Select 下拉（无手敲文本 input）
      const modelRow = container.querySelector('[data-testid="assistant-settings-row-model"]')!;
      expect(modelRow.querySelector('input[type="text"]')).toBeNull();
      const modelTrigger = modelRow.querySelector<HTMLButtonElement>('button')!;
      await act(async () => { modelTrigger.click(); });
      const optionA = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((opt) => opt.textContent?.includes('Chief Model A'));
      expect(optionA).toBeTruthy();
      await act(async () => { optionA?.click(); });
      expect(updateChiefSpy).toHaveBeenCalledWith({ modelId: 'chief-model-a' });

      // 切到 Tab 4（协作与高级）：展示 Chief 统筹区，屏蔽“给自己写调度备注”
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-advanced"]')?.click();
      });
      expect(container.querySelector('[data-testid="chief-orchestration-section"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="chief-row-max-write-workers"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="chief-row-max-retry-rounds"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="chief-row-proactive"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-collaboration-section"]')).toBeNull();

      // 一键巡检与进入 Super Agent 指挥中心
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="chief-run-patrol-btn"]')?.click();
      });
      expect(runPatrolSpy).toHaveBeenCalledOnce();

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="chief-open-command-center"]')?.click();
      });
      expect(openSceneSpy).toHaveBeenCalledWith('super-agent');
    } finally {
      updateChiefSpy.mockRestore();
      runPatrolSpy.mockRestore();
      openSceneSpy.mockRestore();
    }
  });

  it('aligns Chief limits (1-32 workers, 0-5 retries), patches only changed field, respects chiefConfig busy key, and preserves model on engine switch (P1-05/06/07)', async () => {
    const updateChiefSpy = vi
      .spyOn(useSuperAgentStore.getState(), 'updateChiefConfig')
      .mockImplementation(async (patch) => {
        const current = useSuperAgentStore.getState().overview!;
        useSuperAgentStore.setState({
          overview: {
            ...current,
            chiefConfig: { ...current.chiefConfig, ...patch },
          },
        });
        return useSuperAgentStore.getState().overview!.chiefConfig;
      });

    useSuperAgentStore.setState((state) => ({
      overview: state.overview
        ? {
            ...state.overview,
            chiefConfig: {
              ...state.overview.chiefConfig,
              engine: 'Standard',
              modelId: 'chief-model-a',
              maxConcurrentWriteWorkers: 16,
              maxRetryRounds: 1,
            },
          }
        : null,
    }));

    try {
      await act(async () => {
        root.render(<ChiefConfigPage />);
      });

      // P1-07：切换引擎时绝不发送 modelId: '' 清空已持久化模型
      const engineTrigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="chief-row-engine"] button',
      )!;
      await act(async () => { engineTrigger.click(); });
      const freehandOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((opt) => opt.textContent?.includes('settings.harnesses.freehand'));
      expect(freehandOption).toBeTruthy();
      await act(async () => { freehandOption?.click(); });
      expect(updateChiefSpy).toHaveBeenCalledWith({ engine: 'acp:freehand' });
      expect(updateChiefSpy).not.toHaveBeenCalledWith(expect.objectContaining({ modelId: '' }));
      // Chief 模式统一经 syncChiefWorkspaceWithConfig 单一路径同步工作区，绝不重复调 updateWorkspaceInfo
      expect(mocks.syncChiefWorkspaceWithConfig).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'chief-ws' }),
        { engine: 'acp:freehand' },
      );
      expect(mocks.updateWorkspaceInfo).not.toHaveBeenCalled();

      // P1-05：进入高级 Tab，验证并发写槽可超过 12（16 -> 17），自动重试允许设为 0（1 -> 0），且每次仅 patch 改动的单个字段
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-advanced"]')?.click();
      });
      const workersInput = container.querySelector<HTMLInputElement>(
        '[data-testid="chief-row-max-write-workers"] input',
      )!;
      const retriesInput = container.querySelector<HTMLInputElement>(
        '[data-testid="chief-row-max-retry-rounds"] input',
      )!;
      const workerButtons = container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="chief-row-max-write-workers"] button',
      );
      const retryButtons = container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="chief-row-max-retry-rounds"] button',
      );
      expect(workersInput.value).toBe('16');
      expect(retriesInput.value).toBe('1');

      // 点击并发写槽 + 按钮（16 -> 17），断言仅 patch maxConcurrentWriteWorkers 且不截断到 12
      await act(async () => { workerButtons[1].click(); });
      expect(updateChiefSpy).toHaveBeenLastCalledWith({ maxConcurrentWriteWorkers: 17 });

      // 点击重试 − 按钮（1 -> 0），断言仅提交 { maxRetryRounds: 0 }，绝不覆盖为 2 也不附带 maxConcurrentWriteWorkers
      await act(async () => { retryButtons[0].click(); });
      expect(updateChiefSpy).toHaveBeenLastCalledWith({ maxRetryRounds: 0 });
      expect(retryButtons[0].disabled).toBe(true);

      // P1-06：验证 busyAction === 'chiefConfig' 时精准禁用统筹控件
      await act(async () => {
        useSuperAgentStore.setState({ busyAction: 'chiefConfig' });
      });
      expect(workersInput.disabled).toBe(true);
      expect(retriesInput.disabled).toBe(true);
    } finally {
      updateChiefSpy.mockRestore();
    }
  });

  it('locks engine and model selects across slow workspace sync so model switch cannot race old engine sync (P1-R2-05)', async () => {
    let resolveSlowSync!: () => void;
    mocks.syncChiefWorkspaceWithConfig.mockImplementationOnce(
      (ws: unknown) => new Promise((resolve) => { resolveSlowSync = () => resolve(ws); }),
    );
    const updateChiefSpy = vi
      .spyOn(useSuperAgentStore.getState(), 'updateChiefConfig')
      .mockImplementation(async (patch) => {
        const current = useSuperAgentStore.getState().overview!;
        const next = { ...current.chiefConfig, ...patch };
        useSuperAgentStore.setState({ overview: { ...current, chiefConfig: next } });
        return next;
      });

    try {
      await act(async () => {
        root.render(<ChiefConfigPage />);
      });

      const engineTrigger = container.querySelector<HTMLButtonElement>('[data-testid="chief-row-engine"] button')!;
      const modelTrigger = container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-row-model"] button')!;

      await act(async () => { engineTrigger.click(); });
      const freehandOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((opt) => opt.textContent?.includes('settings.harnesses.freehand'))!;
      await act(async () => {
        freehandOption.click();
        await Promise.resolve();
      });

      // 慢工作区同步未结束前，引擎与模型下拉均处于禁用锁定态
      expect(engineTrigger.disabled).toBe(true);
      expect(modelTrigger.disabled).toBe(true);
      expect(mocks.updateWorkspaceInfo).not.toHaveBeenCalled();

      // 放行慢同步后，控件解锁，再选模型 M2（chief-model-b）
      await act(async () => {
        resolveSlowSync();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(engineTrigger.disabled).toBe(false);
      expect(modelTrigger.disabled).toBe(false);
    } finally {
      updateChiefSpy.mockRestore();
    }
  });

  it('aborts Chief displayName persistence when active device surface changes mid-rename (P1-R2-06)', async () => {
    let resolveRename!: () => void;
    mocks.renameWorkspace.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveRename = resolve; }),
    );
    const updateChiefSpy = vi
      .spyOn(useSuperAgentStore.getState(), 'updateChiefConfig')
      .mockResolvedValue(useSuperAgentStore.getState().overview!.chiefConfig);

    try {
      await act(async () => {
        root.render(<ChiefConfigPage />);
      });

      const nameInput =
        container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-name"] input') ??
        container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-name"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(nameInput, 'Renamed Chief');
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        nameInput.focus();
        nameInput.blur();
        await Promise.resolve();
      });
      expect(mocks.renameWorkspace).toHaveBeenCalledWith('chief-ws', 'Renamed Chief');

      // renameWorkspace 尚未完成时切换活跃设备，随后放行旧 renameWorkspace
      activateSurface('peer-device-new', () => {});
      await act(async () => {
        resolveRename();
        await Promise.resolve();
        await Promise.resolve();
      });

      // 严禁继续向新设备写入旧 Chief 改名配置
      expect(updateChiefSpy).not.toHaveBeenCalled();
    } finally {
      updateChiefSpy.mockRestore();
    }
  });
});
