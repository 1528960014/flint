// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AssistantConfigPage, { AssistantSettingsPanel } from './AssistantConfigPage';
import { useAssistantProfileStore } from '../assistantProfileStore';
import { useMemoryWorkbenchNavigationStore } from '@/features/memory-workbench/memoryWorkbenchNavigation';
import { useSceneStore } from '@/app/stores/sceneStore';
import { useSettingsStore } from '@/app/scenes/settings/settingsStore';
import { useSuperAgentStore } from '@/core/super-agent';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(async (_wsId: string, path: string) => `# Content of ${path}`),
  writeFile: vi.fn(async () => {}),
  resetPersonaFiles: vi.fn(async () => {}),
  revealInExplorer: vi.fn(async () => {}),
  updateWorkspaceInfo: vi.fn(async () => ({})),
  renameWorkspace: vi.fn(async () => ({})),
  setActiveWorkspace: vi.fn(async () => ({})),
  setPrimaryAssistantWorkspace: vi.fn(async () => ({})),
  closeWorkspaceById: vi.fn(async () => {}),
  deleteAssistantWorkspace: vi.fn(async () => {}),
  resetAssistantWorkspace: vi.fn(async () => ({})),
  reloadIdentity: vi.fn(async () => {}),
  flushIdentitySave: vi.fn(async () => true),
  updateIdentityField: vi.fn(),
  identityLoading: false,
  openGallery: vi.fn(),
  openChief: vi.fn(),
  openAssistant: vi.fn(),
  scheduledMount: vi.fn(),
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
  confirmDanger: vi.fn(async () => true),
  listMemories: vi.fn(async (options?: { assistantId?: string; workspaceId?: string }) => {
    const count = options?.assistantId === 'assistant-two-id' || options?.workspaceId === 'assistant-2' ? 7 : 3;
    return {
      entries: Array.from({ length: count }, (_, idx) => ({
        id: `m-${idx}`,
        scope: 'assistant' as const,
        title: `Memory ${idx}`,
        text: 'fact',
        durability: 'evergreen' as const,
        pinned: false,
        tags: [],
        createdAt: '',
        updatedAt: '',
      })),
      scopes: [{ id: 'assistant' as const, entryCount: count, evergreenCount: count, episodicCount: 0 }],
      generatedAt: '',
    };
  }),
  getOptionalConfig: vi.fn(async (key: string) => {
    if (key === 'ai.models') {
      return [
        { id: 'gpt-5', name: 'GPT-5', model_name: 'gpt-5', provider: 'openai', enabled: true },
        { id: 'claude-sonnet', name: 'Claude Sonnet', model_name: 'claude-sonnet', provider: 'anthropic', enabled: true },
      ];
    }
    return undefined;
  }),
  activeWorkspaceId: 'assistant-1' as string | null,
  primaryAssistantWorkspaceId: null as string | null,
  changeDocument: undefined as ((content: string) => void) | undefined,
  sessionsRendered: vi.fn(),
}));

vi.mock('@/infrastructure/i18n', () => ({ i18nService: { formatNumber: (n: number) => String(n) } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts.count === 'number' ? `${key}:${opts.count}` : key,
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/shared/types', () => ({ WorkspaceKind: { Assistant: 'assistant' } }));
vi.mock('@/infrastructure/api/service-api/WorkspaceAPI', () => ({
  workspaceAPI: {
    readWorkspaceFile: mocks.readFile,
    writeWorkspaceFile: mocks.writeFile,
    resetWorkspacePersonaFiles: mocks.resetPersonaFiles,
    revealInExplorer: mocks.revealInExplorer,
  },
}));
vi.mock('@/features/memory-workbench/memoryWorkbenchApi', () => ({
  memoryWorkbenchApi: {
    listMemories: mocks.listMemories,
  },
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    getOptionalConfig: mocks.getOptionalConfig,
  },
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({
  confirmDanger: (...args: unknown[]) => mocks.confirmDanger(...args),
}));
vi.mock('@/shared/notification-system', () => ({
  notificationService: { error: mocks.notifyError, success: mocks.notifySuccess },
}));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => ({
    allAssistantWorkspacesList: [
      {
        id: 'assistant-1',
        assistantId: 'assistant-one-id',
        name: 'Xiaoying',
        rootPath: '/assistants/one',
        workspaceKind: 'assistant',
        harnessType: 'builtin',
        harnessModelId: '',
        description: 'First assistant',
      },
      {
        id: 'assistant-2',
        assistantId: 'assistant-two-id',
        name: 'Lumi',
        rootPath: '/assistants/two',
        workspaceKind: 'assistant',
        harnessType: 'codex',
        harnessModelId: 'gpt-5',
        description: 'Second assistant',
      },
    ],
    primaryAssistantWorkspaceId: mocks.primaryAssistantWorkspaceId,
    updateWorkspaceInfo: mocks.updateWorkspaceInfo,
    renameWorkspace: mocks.renameWorkspace,
    setActiveWorkspace: mocks.setActiveWorkspace,
    setPrimaryAssistantWorkspace: mocks.setPrimaryAssistantWorkspace,
    closeWorkspaceById: mocks.closeWorkspaceById,
    deleteAssistantWorkspace: mocks.deleteAssistantWorkspace,
    resetAssistantWorkspace: mocks.resetAssistantWorkspace,
  }),
}));
vi.mock('../nurseryStore', () => ({
  useNurseryStore: () => ({
    activeWorkspaceId: mocks.activeWorkspaceId,
    openGallery: mocks.openGallery,
    openChief: mocks.openChief,
    openAssistant: mocks.openAssistant,
  }),
}));
vi.mock('@/app/scenes/my-agent/myAgentStore', () => ({ useMyAgentStore: () => null }));
vi.mock('@/app/scenes/my-agent/useAgentIdentityDocument', () => ({
  runWithIdentityFileLock: async (_wsId: string, _path: string, task: () => Promise<unknown>) => task(),
  waitForIdentityFileIdle: async () => {},
  useAgentIdentityDocument: () => ({
    document: { name: 'Xiaoying', creature: 'Engineer', vibe: 'Calm', avatar: '', emoji: '' },
    saveStatus: 'idle',
    loading: mocks.identityLoading,
    hasUnsavedChanges: false,
    updateField: mocks.updateIdentityField,
    flushSave: mocks.flushIdentitySave,
    reload: mocks.reloadIdentity,
    resetPersonaFiles: mocks.resetPersonaFiles,
  }),
}));
vi.mock('@/app/components/NavPanel/sections/sessions/SessionsSection', () => ({
  default: () => {
    mocks.sessionsRendered();
    return <div data-testid="legacy-sessions-section" />;
  },
}));
vi.mock('@/app/components/scheduled-jobs/ScheduledJobsView', () => ({
  default: () => {
    React.useEffect(() => { mocks.scheduledMount(); }, []);
    return <div data-testid="scheduled-jobs-tab-view">Schedules</div>;
  },
}));
vi.mock('@/tools/editor/meditor/utils/tiptapMarkdown', () => ({
  analyzeMarkdownEditability: () => ({ mode: 'lossless' }),
}));
vi.mock('@/tools/editor/meditor', () => ({
  MEditor: ({ value, onChange }: { value: string; onChange: (content: string) => void }) => {
    mocks.changeDocument = onChange;
    return <div data-testid="mock-meditor">{value}</div>;
  },
  EditArea: () => null,
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.activeWorkspaceId = 'assistant-1';
  mocks.primaryAssistantWorkspaceId = null;
  mocks.changeDocument = undefined;
  mocks.identityLoading = false;
  mocks.flushIdentitySave.mockResolvedValue(true);
  window.localStorage.clear();
  useAssistantProfileStore.setState({ profiles: {} });
  useMemoryWorkbenchNavigationStore.setState({ pendingScope: null, pendingTarget: null });
  useSuperAgentStore.setState({
    overview: {
      chiefConfig: {
        engine: 'acp:antigravity',
        displayName: 'Chief',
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
      profiles: [
        {
          assistantId: 'assistant-one-id',
          displayName: 'Xiaoying',
          engine: 'Standard',
          specialties: ['Frontend'],
          preferredWorkerEngines: ['acp:codex'],
          notes: 'Initial note',
          totalCompleted: 5,
          totalFailed: 1,
          totalRejected: 0,
          recentPitfalls: [],
          updatedAt: '2026-12-25T00:00:00Z',
        },
      ],
      timeline: [],
      threads: [],
    },
    loading: false,
    error: null,
    busyAction: null,
    subscribed: true,
  });
  vi.useFakeTimers();
  const media = new EventTarget();
  Object.defineProperty(media, 'matches', { value: false });
  vi.stubGlobal('matchMedia', () => media);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AssistantConfigPage (Plan B)', () => {
  it('renders 4 tabs, real model/reasoning selects, removes fake switch & SessionsSection, and routes global links', async () => {
    const openSceneSpy = vi.spyOn(useSceneStore.getState(), 'openScene').mockImplementation(() => {});
    const openDestinationSpy = vi.spyOn(useSettingsStore.getState(), 'openDestination').mockImplementation(() => {});

    try {
      await act(async () => { root.render(<AssistantConfigPage />); });

      // 顶栏与 4 个专注 Tab
      expect(container.querySelector('[data-testid="assistant-settings-page"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-switcher"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-start-chat"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-tab-general"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-tab-persona"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-tab-schedules"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-tab-advanced"]')).not.toBeNull();

      // 核心行存在（已彻底移除无真实消费者的假思考强度控件）
      expect(container.querySelector('[data-testid="assistant-settings-row-engine"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-row-model"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-row-reasoning"]')).toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-row-memory"]')).not.toBeNull();

      // 彻底移除假开关、6 行跳转占位行与 SessionsSection
      expect(container.querySelector('[data-testid="assistant-settings-row-enabled"]')).toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-row-permission"]')).toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-row-soul"]')).toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-row-tools"]')).toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-row-mcp"]')).toBeNull();
      expect(container.querySelector('[data-testid="assistant-settings-row-skills"]')).toBeNull();
      expect(container.querySelector('[data-testid="legacy-sessions-section"]')).toBeNull();
      expect(mocks.sessionsRendered).not.toHaveBeenCalled();

      // 切换默认模型使用真实模型下拉
      const modelTrigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="assistant-settings-row-model"] button',
      )!;
      await act(async () => { modelTrigger.click(); });
      const gpt5Option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find((opt) => opt.textContent?.includes('GPT-5'));
      expect(gpt5Option).toBeTruthy();
      await act(async () => { gpt5Option?.click(); });
      expect(mocks.updateWorkspaceInfo).toHaveBeenCalledWith('assistant-1', { harnessModelId: 'gpt-5' });

      // 底部极简全局链接直达阶段一收拢后的规范目标
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-link-permissions"]')?.click();
      });
      expect(openDestinationSpy).toHaveBeenCalledWith({ pageId: 'ai.execution', sectionId: 'permissions' });

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-link-mcp"]')?.click();
      });
      expect(openDestinationSpy).toHaveBeenCalledWith({ pageId: 'tools.mcp' });

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-link-skills"]')?.click();
      });
      expect(openSceneSpy).toHaveBeenCalledWith('skills');
    } finally {
      openSceneSpy.mockRestore();
      openDestinationSpy.mockRestore();
    }
  });

  it('queries real assistant-scoped memory count per assistant and forwards assistant context to Memory Workbench', async () => {
    const openSceneSpy = vi.spyOn(useSceneStore.getState(), 'openScene').mockImplementation(() => {});
    const openDestinationSpy = vi.spyOn(useSettingsStore.getState(), 'openDestination').mockImplementation(() => {});

    try {
      await act(async () => {
        root.render(<AssistantSettingsPanel workspaceId="assistant-1" />);
      });

      expect(mocks.listMemories).toHaveBeenCalledWith({
        scope: 'assistant',
        includeSuperseded: false,
        workspaceId: 'assistant-1',
        workspacePath: '/assistants/one',
        assistantId: 'assistant-one-id',
        isAssistantWorkspace: true,
      });
      expect(container.querySelector('[data-testid="assistant-settings-memory-count"]')?.textContent)
        .toContain('settings.rows.memory.count:3');

      // 切换到第二个助理，验证传参切换到 assistant-2 且计数独立刷新为 7
      await act(async () => {
        root.render(<AssistantSettingsPanel workspaceId="assistant-2" />);
      });

      expect(mocks.listMemories).toHaveBeenLastCalledWith({
        scope: 'assistant',
        includeSuperseded: false,
        workspaceId: 'assistant-2',
        workspacePath: '/assistants/two',
        assistantId: 'assistant-two-id',
        isAssistantWorkspace: true,
      });
      expect(container.querySelector('[data-testid="assistant-settings-memory-count"]')?.textContent)
        .toContain('settings.rows.memory.count:7');

      // 打开记忆工作台时携带该助理上下文
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-open-memory"]')?.click();
      });
      expect(useMemoryWorkbenchNavigationStore.getState().consumeScope()).toBe('assistant');
      expect(useMemoryWorkbenchNavigationStore.getState().consumeTarget()).toEqual({
        workspaceId: 'assistant-2',
        workspacePath: '/assistants/two',
        assistantId: 'assistant-two-id',
        isAssistantWorkspace: true,
      });
      expect(openDestinationSpy).toHaveBeenCalledWith({
        pageId: 'ai.memory',
        sectionId: 'memory-workbench',
      });
      expect(openSceneSpy).toHaveBeenCalledWith('settings');
    } finally {
      openSceneSpy.mockRestore();
      openDestinationSpy.mockRestore();
    }
  });

  it('edits persona docs inline without modal dialog, flushes edits before switching doc or assistant, and resets template', async () => {
    await act(async () => { root.render(<AssistantConfigPage />); });

    // 切到 Tab 2（人设与提示词），默认就地加载 SOUL.md，无全屏弹窗
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-persona"]')?.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.readFile).toHaveBeenCalledWith('assistant-1', '/assistants/one/SOUL.md');

    // 修改正文后立即切换至 USER.md，应先自动保存 SOUL.md 再加载 USER.md
    act(() => { mocks.changeDocument?.('# Updated Soul'); });
    const userRadio = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid="assistant-settings-persona-switcher"] button, [data-testid="assistant-settings-persona-switcher"] [role="radio"]'),
    ).find((el) => el.textContent?.includes('settings.persona.tabs.user'));
    expect(userRadio).toBeTruthy();
    await act(async () => { userRadio?.click(); });
    expect(mocks.writeFile).toHaveBeenCalledWith('assistant-1', '/assistants/one/SOUL.md', '# Updated Soul');
    expect(mocks.readFile).toHaveBeenCalledWith('assistant-1', '/assistants/one/USER.md');

    // 切换到源码模式并修改内容，点击顶栏切人前先落盘保护
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-persona-mode-toggle"]')?.click();
    });
    const sourceTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="assistant-settings-persona-source"]',
    );
    expect(sourceTextarea).not.toBeNull();

    // 点击恢复默认模板
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-persona-reset"]')?.click();
    });
    expect(mocks.confirmDanger).toHaveBeenCalled();
    expect(mocks.resetPersonaFiles).toHaveBeenCalled();

    // 顶栏下拉切换到 Chief
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-switcher"]')?.click();
    });
    const chiefItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
      .find((el) => el.textContent?.includes('chief.tierBadge'));
    expect(chiefItem).toBeTruthy();
    await act(async () => { chiefItem?.click(); });
    expect(mocks.openChief).toHaveBeenCalledOnce();
  });

  it('hosts ScheduledJobsView cleanly in Tab 3 and supports specialty Tag input add/remove in Tab 4', async () => {
    const updateProfileSpy = vi
      .spyOn(useSuperAgentStore.getState(), 'updateProfile')
      .mockResolvedValue(null);

    try {
      await act(async () => { root.render(<AssistantConfigPage />); });

      // 切到 Tab 3（定时任务）
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-schedules"]')?.click();
      });
      expect(container.querySelector('[data-testid="scheduled-jobs-tab-view"]')).not.toBeNull();
      expect(mocks.scheduledMount).toHaveBeenCalledOnce();

      // 切到 Tab 4（协作与高级）
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-advanced"]')?.click();
      });
      expect(container.querySelector('[data-testid="assistant-settings-collaboration-section"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="chief-orchestration-section"]')).toBeNull();
      expect(container.querySelector('[data-testid="assistant-specialty-tag-Frontend"]')).not.toBeNull();

      // 添加新标签并移除旧标签
      const tagInput = container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-specialty-input"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(tagInput, 'Rust');
        tagInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        tagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(container.querySelector('[data-testid="assistant-specialty-tag-Rust"]')).not.toBeNull();

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-specialty-tag-Frontend"] button')?.click();
      });
      expect(container.querySelector('[data-testid="assistant-specialty-tag-Frontend"]')).toBeNull();

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-save-profile"]')?.click();
      });
      expect(updateProfileSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          assistantId: 'assistant-one-id',
          specialties: ['Rust'],
        }),
      );

      // 点击打开目录与隐藏助理
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-open-folder"]')?.click();
      });
      expect(mocks.revealInExplorer).toHaveBeenCalledWith('/assistants/one', 'assistant-1');

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-hide"]')?.click();
      });
      expect(mocks.closeWorkspaceById).toHaveBeenCalledWith('assistant-1');
      expect(mocks.openGallery).toHaveBeenCalledOnce();
    } finally {
      updateProfileSpy.mockRestore();
    }
  });

  it('supports compact drawer layout without back breadcrumb for chat right-panel reuse', async () => {
    await act(async () => {
      root.render(
        <AssistantSettingsPanel
          layout="drawer"
          workspaceId="assistant-1"
          onBack={mocks.openGallery}
        />,
      );
    });

    const panel = container.querySelector<HTMLElement>('[data-testid="assistant-settings-page"]')!;
    expect(panel.getAttribute('data-layout')).toBe('drawer');
    expect(container.querySelector('[data-testid="assistant-settings-back"]')).toBeNull();
    expect(container.querySelector('[data-testid="assistant-settings-switcher"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="assistant-settings-tab-general"]')).not.toBeNull();
  });

  it('blocks file/tab/assistant switching and preserves draft when persona autosave fails (P1-02)', async () => {
    mocks.writeFile.mockRejectedValue(new Error('disk readonly'));
    await act(async () => { root.render(<AssistantConfigPage />); });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-persona"]')?.click();
    });
    expect(mocks.flushIdentitySave).toHaveBeenCalled();

    // 编辑草稿后尝试切到 USER.md，因保存失败必须阻止切换并保留草稿
    act(() => { mocks.changeDocument?.('# Unsaved Critical Draft'); });
    const userRadio = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid="assistant-settings-persona-switcher"] button, [data-testid="assistant-settings-persona-switcher"] [role="radio"]'),
    ).find((el) => el.textContent?.includes('settings.persona.tabs.user'))!;
    await act(async () => { userRadio.click(); });

    expect(mocks.notifyError).toHaveBeenCalled();
    // 仍停留在 SOUL.md，未读取 USER.md，且草稿完好保留
    expect(mocks.readFile).not.toHaveBeenCalledWith('assistant-1', '/assistants/one/USER.md');
    expect(container.querySelector('[data-testid="mock-meditor"]')?.textContent).toBe('# Unsaved Critical Draft');

    // 磁盘仍不可写时，尝试切 Tab 也必须被阻止并继续保留草稿
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-general"]')?.click();
    });
    expect(container.querySelector('[data-testid="assistant-settings-panel-persona"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-meditor"]')?.textContent).toBe('# Unsaved Critical Draft');

    // 尝试切助理也必须被阻止
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-switcher"]')?.click();
    });
    const chiefItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
      .find((el) => el.textContent?.includes('chief.tierBadge'))!;
    await act(async () => { chiefItem.click(); });
    expect(mocks.openChief).not.toHaveBeenCalled();

    // 保存恢复成功后，再次切换即放行并写出完整草稿
    mocks.writeFile.mockResolvedValue(undefined);
    await act(async () => { userRadio.click(); });
    expect(mocks.writeFile).toHaveBeenLastCalledWith('assistant-1', '/assistants/one/SOUL.md', '# Unsaved Critical Draft');
    expect(mocks.readFile).toHaveBeenCalledWith('assistant-1', '/assistants/one/USER.md');
  });

  it('disables identity inputs until baseline loads and matches profile busy key (P1-04 & P1-06)', async () => {
    mocks.identityLoading = true;
    useSuperAgentStore.setState({ busyAction: 'profile:assistant-one-id' });
    await act(async () => { root.render(<AssistantConfigPage />); });

    const nameInput = container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-name"] input')
      ?? container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-name"]');
    const creatureInput = container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-creature"] input')
      ?? container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-creature"]');
    const vibeInput = container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-vibe"] input')
      ?? container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-vibe"]');
    expect(nameInput?.disabled).toBe(true);
    expect(creatureInput?.disabled).toBe(true);
    expect(vibeInput?.disabled).toBe(true);

    // 切到高级 Tab，验证 profile:${assistantId} 忙态准确禁用保存按钮
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-advanced"]')?.click();
    });
    const saveProfileBtn = container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-save-profile"]')!;
    expect(saveProfileBtn.disabled).toBe(true);
  });

  it('serializes persona template reset after in-flight writes and locks switching/editing during reset (P1-03)', async () => {
    let resolveInFlightWrite!: () => void;
    let resolveReset!: () => void;
    const callOrder: string[] = [];

    mocks.writeFile.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          callOrder.push('write:start');
          resolveInFlightWrite = () => {
            callOrder.push('write:end');
            resolve();
          };
        }),
    );
    mocks.resetPersonaFiles.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          callOrder.push('reset:start');
          resolveReset = () => {
            callOrder.push('reset:end');
            resolve();
          };
        }),
    );

    await act(async () => { root.render(<AssistantConfigPage />); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-persona"]')?.click();
    });

    // 触发一次在途手动保存
    act(() => { mocks.changeDocument?.('# In-flight edit'); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-persona-save"]')?.click();
    });
    expect(callOrder).toEqual(['write:start']);

    // 在途写入尚未完成时点击恢复默认模板：reset 必须等待在途写入结束才执行，且期间禁用重置按钮与切换器
    await act(async () => {
      const btn = container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-persona-reset"]')!;
      btn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(callOrder).toEqual(['write:start']);
    const resetBtn = container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-persona-reset"]')!;
    expect(resetBtn.disabled).toBe(true);

    // 放行在途写入，验证 reset 紧随其后启动
    await act(async () => {
      resolveInFlightWrite();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(callOrder).toEqual(['write:start', 'write:end', 'reset:start']);

    // 放行 reset，完成后按钮恢复可用
    await act(async () => {
      resolveReset();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(callOrder).toEqual(['write:start', 'write:end', 'reset:start', 'reset:end']);
    expect(resetBtn.disabled).toBe(false);
  });

  it('drains edits typed while awaiting flush before switching files so no draft is lost (P1-R2-02)', async () => {
    let resolveDraftA!: () => void;
    mocks.writeFile
      .mockImplementationOnce(
        () => new Promise<void>((resolve) => { resolveDraftA = resolve; }),
      )
      .mockResolvedValue(undefined);

    await act(async () => { root.render(<AssistantConfigPage />); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-persona"]')?.click();
    });

    // 输入草稿 A 并触发切文件（开始等待 A 落盘）
    act(() => { mocks.changeDocument?.('# Draft A'); });
    const userRadio = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-testid="assistant-settings-persona-switcher"] button, [data-testid="assistant-settings-persona-switcher"] [role="radio"]',
      ),
    ).find((el) => el.textContent?.includes('settings.persona.tabs.user'))!;

    let switchPromise!: Promise<void>;
    await act(async () => {
      switchPromise = Promise.resolve().then(() => { userRadio.click(); });
      await switchPromise;
    });
    expect(mocks.writeFile).toHaveBeenCalledWith('assistant-1', '/assistants/one/SOUL.md', '# Draft A');

    // 在 A 尚未落盘完成时继续输入草稿 B，随后放行 A
    act(() => { mocks.changeDocument?.('# Draft B - must not be lost'); });
    await act(async () => {
      resolveDraftA();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 必须把 B 也落盘到 SOUL.md 后才切换到 USER.md
    expect(mocks.writeFile).toHaveBeenCalledWith(
      'assistant-1',
      '/assistants/one/SOUL.md',
      '# Draft B - must not be lost',
    );
    expect(mocks.readFile).toHaveBeenCalledWith('assistant-1', '/assistants/one/USER.md');
  });

  it('shares the reset transaction with top-bar Reset Primary Assistant so stale failed SOUL drafts are never written back (P1-R2-04)', async () => {
    mocks.primaryAssistantWorkspaceId = 'assistant-1';
    mocks.writeFile.mockRejectedValueOnce(new Error('disk readonly'));

    await act(async () => { root.render(<AssistantConfigPage />); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-persona"]')?.click();
    });

    // 1. 编辑 SOUL.md 并触发保存失败，保留 pending
    act(() => { mocks.changeDocument?.('# Stale Failed Soul Draft'); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-persona-save"]')?.click();
    });
    expect(mocks.writeFile).toHaveBeenCalledTimes(1);

    // 2. 通过顶部溢出菜单执行“重置默认助理”
    mocks.writeFile.mockResolvedValue(undefined);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-overflow"]')?.click();
    });
    const resetMenuItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((el) => el.textContent?.includes('settings.actions.reset'))!;
    expect(resetMenuItem).toBeTruthy();
    await act(async () => { resetMenuItem.click(); });
    expect(mocks.resetAssistantWorkspace).toHaveBeenCalledWith('assistant-1');

    // 3. 重置后切换文件，严禁将之前失败的旧草稿回写覆盖
    const userRadio = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-testid="assistant-settings-persona-switcher"] button, [data-testid="assistant-settings-persona-switcher"] [role="radio"]',
      ),
    ).find((el) => el.textContent?.includes('settings.persona.tabs.user'))!;
    await act(async () => { userRadio.click(); });
    expect(mocks.writeFile).toHaveBeenCalledTimes(1);
    expect(mocks.readFile).toHaveBeenCalledWith('assistant-1', '/assistants/one/USER.md');
  });
});
