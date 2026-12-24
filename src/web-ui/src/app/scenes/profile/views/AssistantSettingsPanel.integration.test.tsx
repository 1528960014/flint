// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantSettingsPanel } from './AssistantSettingsPanel';
import { useSuperAgentStore } from '@/core/super-agent';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 注意：本集成测试故意不 mock useAgentIdentityDocument 与 runWithIdentityFileLock / waitForIdentityFileIdle，
// 仅 mock 底层文件 I/O，用于真实验证双入口锁互斥与恢复默认模板绝不自死锁（P1-R2-01 & P1-R2-03）。
const io = vi.hoisted(() => {
  const files = new Map<string, string>();
  let failNextWrite: Error | null = null;
  let failNextRead: Error | null = null;
  const t = (key: string) => key;
  return {
    files,
    t,
    setFailNextWrite: (err: Error | null) => { failNextWrite = err; },
    setFailNextRead: (err: Error | null) => { failNextRead = err; },
    readWorkspaceFile: vi.fn(async (_wsId: string, path: string) => {
      if (failNextRead) {
        const err = failNextRead;
        failNextRead = null;
        throw err;
      }
      if (!files.has(path)) throw new Error(`File does not exist: ${path}`);
      return files.get(path)!;
    }),
    writeWorkspaceFile: vi.fn(async (_wsId: string, path: string, content: string) => {
      if (failNextWrite) {
        const err = failNextWrite;
        failNextWrite = null;
        throw err;
      }
      files.set(path, content);
    }),
    resetWorkspacePersonaFiles: vi.fn(async () => {
      files.set('/assistants/real/SOUL.md', '# SOUL\n\nDefault Soul\n');
      files.set('/assistants/real/IDENTITY.md', '---\nname: Default Assistant\ncreature: Helper\nvibe: Calm\n---\n');
      files.delete('/assistants/real/USER.md');
    }),
    getFileMetadata: vi.fn(async (path: string) => ({ resolvedPath: path })),
    listen: vi.fn(() => () => {}),
    confirmDanger: vi.fn(async () => true),
    notifyError: vi.fn(),
    notifySuccess: vi.fn(),
    changeDocument: undefined as ((content: string) => void) | undefined,
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: io.t }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/infrastructure/i18n', () => ({ i18nService: { formatNumber: (n: number) => String(n) } }));
vi.mock('@/shared/types', () => ({ WorkspaceKind: { Assistant: 'assistant' } }));
vi.mock('@/infrastructure/api/service-api/WorkspaceAPI', () => ({
  workspaceAPI: {
    readWorkspaceFile: io.readWorkspaceFile,
    writeWorkspaceFile: io.writeWorkspaceFile,
    resetWorkspacePersonaFiles: io.resetWorkspacePersonaFiles,
    getFileMetadata: io.getFileMetadata,
    revealInExplorer: vi.fn(async () => {}),
  },
}));
vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({
  api: { listen: io.listen },
}));
vi.mock('@/features/memory-workbench/memoryWorkbenchApi', () => ({
  memoryWorkbenchApi: {
    listMemories: vi.fn(async () => ({
      entries: [],
      scopes: [{ id: 'assistant', entryCount: 0, evergreenCount: 0, episodicCount: 0 }],
      generatedAt: '',
    })),
  },
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { getOptionalConfig: vi.fn(async () => []) },
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({
  confirmDanger: (...args: unknown[]) => io.confirmDanger(...args),
}));
vi.mock('@/shared/notification-system', () => ({
  notificationService: { error: io.notifyError, success: io.notifySuccess },
}));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => ({
    allAssistantWorkspacesList: [
      {
        id: 'ws-real',
        assistantId: 'asst-real',
        name: 'Real Assistant',
        rootPath: '/assistants/real',
        workspaceKind: 'assistant',
        harnessType: 'builtin',
        harnessModelId: '',
        description: '',
      },
    ],
    primaryAssistantWorkspaceId: null,
    updateWorkspaceInfo: vi.fn(async () => ({})),
    renameWorkspace: vi.fn(async () => ({})),
    setActiveWorkspace: vi.fn(async () => ({})),
    setPrimaryAssistantWorkspace: vi.fn(async () => ({})),
    closeWorkspaceById: vi.fn(async () => {}),
    deleteAssistantWorkspace: vi.fn(async () => {}),
    resetAssistantWorkspace: vi.fn(async () => ({})),
  }),
}));
vi.mock('@/app/scenes/my-agent/myAgentStore', () => ({ useMyAgentStore: () => null }));
vi.mock('@/tools/editor/meditor/utils/tiptapMarkdown', () => ({
  analyzeMarkdownEditability: () => ({ mode: 'lossless' }),
}));
vi.mock('@/tools/editor/meditor', () => ({
  MEditor: ({ value, onChange }: { value: string; onChange: (content: string) => void }) => {
    io.changeDocument = onChange;
    return <div data-testid="mock-meditor">{value}</div>;
  },
  EditArea: () => null,
}));

function setNativeValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('AssistantSettingsPanel real Hook & real IDENTITY.md lock integration', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    io.files.clear();
    io.setFailNextWrite(null);
    io.setFailNextRead(null);
    io.changeDocument = undefined;
    io.files.set('/assistants/real/SOUL.md', '# Custom Soul\n');
    io.files.set(
      '/assistants/real/IDENTITY.md',
      '---\nname: Real Assistant\ncreature: Engineer\nvibe: Focused\n---\n',
    );
    useSuperAgentStore.setState({
      overview: null,
      loading: false,
      error: null,
      busyAction: null,
      busyActions: {},
      subscribed: true,
    });
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('completes template reset without self-deadlock using real useAgentIdentityDocument and real lock (P1-R2-01)', async () => {
    await act(async () => {
      root.render(<AssistantSettingsPanel workspaceId="ws-real" />);
    });

    // 切到人设 Tab
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-persona"]')?.click();
    });
    expect(container.querySelector('[data-testid="mock-meditor"]')?.textContent).toBe('# Custom Soul\n');

    // 点击恢复默认模板：真实 Hook 持锁，Panel 不重复取锁，绝不自死锁且立刻刷新内容
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-persona-reset"]')?.click();
    });

    await vi.waitFor(() => {
      expect(io.resetWorkspacePersonaFiles).toHaveBeenCalledWith('ws-real');
      expect(container.querySelector('[data-testid="mock-meditor"]')?.textContent).toContain('Default Soul');
    });
    expect(io.notifySuccess).toHaveBeenCalledWith('identity.resetSuccess');
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-persona-reset"]')?.disabled,
    ).toBe(false);
  });

  it('blocks entering persona tab on card flush failure and syncs hook baseline directly after IDENTITY.md source write (P1-R2-03)', async () => {
    await act(async () => {
      root.render(<AssistantSettingsPanel workspaceId="ws-real" />);
    });

    // 1. 修改名片 creature 字段，并让下一次 IDENTITY.md 写入失败
    const creatureInput =
      container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-creature"] input') ??
      container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-creature"]')!;
    io.setFailNextWrite(new Error('disk full'));
    await act(async () => {
      setNativeValue(creatureInput, 'Architect');
    });

    // 尝试切入人设 Tab：名片 flush 失败必须阻断切换并提示错误
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-persona"]')?.click();
    });
    expect(io.notifyError).toHaveBeenCalledWith('identity.avatarSaveFailed');
    expect(container.querySelector('[data-testid="assistant-settings-panel-general"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="assistant-settings-panel-persona"]')).toBeNull();

    // 2. 再次改名片成功并切入人设 Tab -> 切到 IDENTITY.md 源码模式并保存
    await act(async () => {
      setNativeValue(creatureInput, 'Staff Architect');
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-persona"]')?.click();
    });
    expect(container.querySelector('[data-testid="assistant-settings-panel-persona"]')).not.toBeNull();

    const identityRadio = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-testid="assistant-settings-persona-switcher"] button, [data-testid="assistant-settings-persona-switcher"] [role="radio"]',
      ),
    ).find((el) => el.textContent?.includes('settings.persona.tabs.identity'))!;
    await act(async () => { identityRadio.click(); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-persona-mode-toggle"]')?.click();
    });

    // 故意让后续 readWorkspaceFile 失败，验证源码写入后直接同步 Hook 基线而不依赖二次回读
    const nextIdentity = '---\nname: Source Updated\ncreature: Principal\nvibe: Sharp\n---\n';
    const sourceTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="assistant-settings-persona-source"]',
    )!;
    io.setFailNextRead(new Error('transient read failure'));
    await act(async () => {
      setNativeValue(sourceTextarea, nextIdentity);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-persona-save"]')?.click();
    });

    // 切回基础 Tab，验证名片已同步为源码保存的新值（绝不残留旧基线）
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="assistant-settings-tab-general"]')?.click();
    });
    const updatedCreature =
      container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-creature"] input') ??
      container.querySelector<HTMLInputElement>('[data-testid="assistant-settings-field-creature"]')!;
    expect(updatedCreature.value).toBe('Principal');
  });
});
