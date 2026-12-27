// @vitest-environment jsdom
import React, { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatInputPage from './chat-input/ChatInputPage';
import DevToolsPage from './devtools/DevToolsPage';
import DiagnosticsPage from './diagnostics/DiagnosticsPage';
import MediaPage from './media/MediaPage';
import MemoryPage from './memory/MemoryPage';
import StoragePage from './storage/StoragePage';
import UpdatesAboutPage from './updates/UpdatesAboutPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  updateVectorConfig: vi.fn(),
  inspectConfigHealth: vi.fn(),
  openScene: vi.fn(),
}));

vi.mock('@/core/super-agent', () => ({
  useSuperAgentStore: (sel: (s: Record<string, unknown>) => unknown) => sel({
    overview: {
      vectorConfig: { enabled: true, providerKind: 'local_ollama', endpoint: 'http://127.0.0.1:11434/v1', model: 'bge', dimensions: 1024 },
    },
    ensureSubscribed: () => () => undefined,
    updateVectorConfig: mocks.updateVectorConfig,
  }),
}));
vi.mock('@/app/stores/sceneStore', () => ({
  useSceneStore: { getState: () => ({ openScene: mocks.openScene }) },
}));
vi.mock('@/infrastructure/config/components/image-generation/useImageGenerationSettings', () => ({
  useImageGenerationSettings: () => ({}),
}));
vi.mock('@/infrastructure/config/components/image-generation/ImageGenerationSection', () => ({
  ImageGenerationAcquisitionRow: () => <div data-testid="img-acq" />,
  ImageGenerationDefaultSlot: () => <div data-testid="img-slot" />,
  ImageGenerationDialogs: () => null,
}));
vi.mock('../pages/development/EditorSettingsPage', () => ({
  default: (p: { embedded?: boolean }) => (
    <div data-testid="editor-section" data-embedded={String(Boolean(p.embedded))}>
      {!p.embedded && <div className="openbitfun-config-page-layout"><div className="openbitfun-config-page-header"><h1>Legacy</h1></div></div>}
      <section className="openbitfun-config-page-section" />
    </div>
  ),
}));
vi.mock('../pages/development/TerminalSettingsPage', () => ({
  default: (p: { embedded?: boolean }) => (
    <div data-testid="terminal-section" data-embedded={String(Boolean(p.embedded))}>
      {!p.embedded && <div className="openbitfun-config-page-layout"><div className="openbitfun-config-page-header"><h1>Legacy</h1></div></div>}
      <section className="openbitfun-config-page-section" />
    </div>
  ),
}));
vi.mock('../pages/data/DiagnosticsSettingsPage', () => ({
  default: (p: { embedded?: boolean }) => (
    <div data-testid="diagnostics-section" data-embedded={String(Boolean(p.embedded))}>
      {!p.embedded && <div className="openbitfun-config-page-layout"><div className="openbitfun-config-page-header"><h1>Legacy</h1></div></div>}
      <section className="openbitfun-config-page-section" />
    </div>
  ),
}));
vi.mock('../pages/data/StorageSettingsPage', () => ({
  default: (p: { embedded?: boolean }) => (
    <div data-testid="storage-section" data-embedded={String(Boolean(p.embedded))}>
      {!p.embedded && <div className="openbitfun-config-page-layout"><div className="openbitfun-config-page-header"><h1>Legacy</h1></div></div>}
      <section className="openbitfun-config-page-section" />
    </div>
  ),
}));
vi.mock('../pages/data/UsageStatisticsSettingsPage', () => ({
  default: (p: { embedded?: boolean }) => (
    <div data-testid="usage-section" data-embedded={String(Boolean(p.embedded))}>
      {!p.embedded && <div className="openbitfun-config-page-layout"><div className="openbitfun-config-page-header"><h1>Legacy</h1></div></div>}
      <section className="openbitfun-config-page-section" />
    </div>
  ),
}));
vi.mock('../pages/data/BackupImportSettingsPage', () => ({
  default: (p: { embedded?: boolean; hideHealthCheck?: boolean }) => (
    <div data-testid="backup-section" data-embedded={String(Boolean(p.embedded))} data-hide-health={String(Boolean(p.hideHealthCheck))}>
      {!p.embedded && <div className="openbitfun-config-page-layout"><div className="openbitfun-config-page-header"><h1>Legacy</h1></div></div>}
      <section className="openbitfun-config-page-section">
        {!p.hideHealthCheck && <button type="button" data-health-check>Check now (legacy)</button>}
      </section>
    </div>
  ),
}));
vi.mock('./workspace/WorkspaceSettingsEntry', () => ({
  default: () => <div data-testid="workspace-entry" />,
}));
vi.mock('../pages/data/ArchivedSessionsSettingsPage', () => ({
  default: (p: { embedded?: boolean }) => (
    <div data-testid="archived-section" data-embedded={String(Boolean(p.embedded))}>
      {!p.embedded && <div className="openbitfun-config-page-layout"><div className="openbitfun-config-page-header"><h1>Legacy</h1></div></div>}
      <section className="openbitfun-config-page-section" />
    </div>
  ),
}));
vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: { invoke: vi.fn() } }));
vi.mock('@/infrastructure/api/service-api/AgentAPI', () => ({
  agentAPI: { getMemoryPaths: vi.fn().mockResolvedValue({ memoriesRootDir: '/mem' }) },
}));
vi.mock('@/infrastructure/api/service-api/ConfigAPI', () => ({
  configAPI: { getRuntimeLoggingInfo: vi.fn().mockResolvedValue({ sessionLogDir: '/logs' }) },
}));
vi.mock('@/infrastructure/api/service-api/SnapshotStorageAPI', () => ({
  snapshotStorageAPI: { inspect: vi.fn().mockResolvedValue({ totalBytes: 1024 }) },
}));
vi.mock('@/infrastructure/api/service-api/WorkspaceAPI', () => ({
  workspaceAPI: { revealInExplorer: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { exportConfig: vi.fn(), importConfig: vi.fn(), clearCache: vi.fn() },
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: vi.fn().mockResolvedValue(false) }));
vi.mock('@/infrastructure/runtime', () => ({ isDesktopRuntime: () => true }));
vi.mock('@/infrastructure/i18n', () => ({ i18nService: { formatNumber: String, t: (k: string) => k } }));
vi.mock('@/shared/notification-system', () => ({
  useNotification: () => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));
vi.mock('@/shared/utils/logger', () => ({ createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn() }) }));
vi.mock('@/infrastructure/config/services/AIExperienceConfigService', () => ({
  aiExperienceConfigService: {
    getSettingsAsync: vi.fn().mockResolvedValue({ voice_input: { enabled: true, provider: 'local' } }),
    saveSettings: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('@/infrastructure/api/service-api/VoiceInputAPI', () => ({
  voiceInputAPI: {
    getCatalog: vi.fn().mockResolvedValue({ supported: true, models: [] }),
    listVocabulary: vi.fn().mockResolvedValue({ terms: [] }),
  },
}));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => ({ currentWorkspace: null, openedWorkspacesList: [] }),
}));
vi.mock('@/flow_chat/features/voiceInput/shortcutGesture', () => ({
  formatVoiceShortcutLabel: (c: string) => c,
  setVoiceShortcutCaptureActive: vi.fn(),
}));
vi.mock('@/infrastructure/config/components/common', () => ({
  ConfigLoadingState: () => null,
  ConfigRetryState: () => null,
}));
vi.mock('../pages/ai/MemorySettingsSection', () => ({ default: () => <section className="openbitfun-config-page-section" data-testid="memory-section" /> }));
vi.mock('../pages/ai/DefaultHarnessSection', () => ({ default: () => <section className="openbitfun-config-page-section" data-testid="harness-section" /> }));
vi.mock('../pages/ai/SessionTitleSection', () => ({ default: () => <section className="openbitfun-config-page-section" data-testid="title-section" /> }));
vi.mock('../pages/ai/CompactionSection', () => ({ default: () => <section className="openbitfun-config-page-section" data-testid="compaction-section" /> }));
vi.mock('../pages/ai/PromptSuggestionSection', () => ({ default: () => <section className="openbitfun-config-page-section" data-testid="prompt-section" /> }));
vi.mock('../pages/ai/BtwSettingsSection', () => ({ default: () => <section className="openbitfun-config-page-section" data-testid="btw-section" /> }));
vi.mock('../pages/application/MessageSendingSettingsSection', () => ({ default: () => <section className="openbitfun-config-page-section" data-testid="sending-section" /> }));
vi.mock('../pages/application/TextSelectionSettingsSection', () => ({ default: () => <section className="openbitfun-config-page-section" data-testid="selection-section" /> }));
vi.mock('../pages/application/KeyboardShortcutsSection', () => ({ default: () => <section className="openbitfun-config-page-section" data-testid="shortcuts-section" /> }));
vi.mock('../pages/application/AppUpdateSettingsSection', () => ({ default: () => <section className="openbitfun-config-page-section" data-testid="update-section" /> }));
vi.mock('../pages/data/configHealth', () => ({ inspectConfigHealth: mocks.inspectConfigHealth }));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en-US' } }) };
});
vi.mock('@openbitfun/ui', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Button: ({ children, onClick }: React.ComponentProps<'button'>) => (
      <button type="button" onClick={onClick}>{children}</button>
    ),
    IconButton: ({ onClick, 'aria-label': label }: React.ComponentProps<'button'>) => (
      <button type="button" aria-label={label} onClick={onClick} />
    ),
    Input: ({ size: _s, ...props }: React.ComponentProps<'input'>) => <input {...props} />,
    Select: ({ options = [], value, onValueChange, 'aria-label': label }: {
      options: Array<{ value: string; label: string }>; value: string; onValueChange?: (v: string) => void; 'aria-label'?: string;
    }) => (
      <select aria-label={label} value={value} onChange={e => onValueChange?.(e.target.value)}>
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    ),
    Switch: ({ checked, onChange, 'aria-label': label }: React.ComponentProps<'input'>) => (
      <input type="checkbox" role="switch" aria-label={label} checked={Boolean(checked)} onChange={onChange} />
    ),
    StatusPill: ({ children }: PropsWithChildren) => <span data-pill>{children}</span>,
    Tooltip: wrap,
  };
});

async function flush() {
  for (let i = 0; i < 3; i += 1) await act(async () => { await Promise.resolve(); });
}

describe('Wave 4 v2 pages', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateVectorConfig.mockResolvedValue(undefined);
    mocks.inspectConfigHealth.mockResolvedValue({
      revision: 9,
      file: { ok: true, issues: [] },
      runtime: { ok: true, issues: [] },
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('drills from MemoryPage into ChiefVectorSubPage with all fields and commits dimensions on blur', async () => {
    await act(async () => { root.render(<MemoryPage />); });
    await flush();
    const drill = host.querySelector<HTMLButtonElement>('[data-drill="memory.dimensions"]')!;
    expect(drill).toBeTruthy();
    await act(async () => { drill.click(); });
    await flush();
    expect(host.querySelector('[data-testid="chief-vector-subpage"]')).toBeTruthy();
    expect(host.querySelector('[data-setting-row="memory.vectorEnabled"]')).toBeTruthy();
    expect(host.querySelector('[data-setting-row="memory.vectorProvider"]')).toBeTruthy();
    expect(host.querySelector('[data-setting-row="memory.vectorEndpoint"]')).toBeTruthy();
    expect(host.querySelector('[data-setting-row="memory.vectorModel"]')).toBeTruthy();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Vector dimensions"]')!;
    await act(async () => {
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, '1536');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.blur();
    });
    await flush();
    expect(mocks.updateVectorConfig).toHaveBeenCalledWith(expect.objectContaining({ dimensions: 1536 }));
  });

  it('runs Wave 3 split disk/runtime health check and keeps visible external-import anchor in StoragePage', async () => {
    await act(async () => { root.render(<StoragePage navigationRequestId={1} />); });
    await flush();
    const checkButtons = Array.from(host.querySelectorAll('button')).filter(b => b.textContent?.includes('Check now'));
    expect(checkButtons).toHaveLength(1);
    expect(host.querySelectorAll('.sv-group')).toHaveLength(3);
    expect(host.querySelector('[data-setting-row="external-import"]')).toBeTruthy();
    await act(async () => { checkButtons[0].click(); });
    await flush();
    expect(mocks.inspectConfigHealth).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('rev 9');
  });

  it('renders UpdatesAboutPage with MIT license facts', async () => {
    await act(async () => { root.render(<UpdatesAboutPage />); });
    await flush();
    expect(host.querySelector('[data-testid="update-section"]')).toBeTruthy();
    expect(host.textContent).toContain('MIT License');
  });

  it.each([
    ['DevToolsPage', () => <DevToolsPage />],
    ['StoragePage', () => <StoragePage />],
    ['DiagnosticsPage', () => <DiagnosticsPage />],
    ['ChatInputPage', () => <ChatInputPage />],
    ['MemoryPage', () => <MemoryPage />],
    ['MediaPage', () => <MediaPage />],
    ['UpdatesAboutPage', () => <UpdatesAboutPage />],
  ])('%s avoids card-in-card nesting and duplicate page headers', async (_name, renderPage) => {
    await act(async () => { root.render(renderPage()); });
    await flush();
    expect(host.querySelector('.sv-card .openbitfun-config-page-section')).toBeNull();
    expect(host.querySelector('.sv-card .openbitfun-config-page-layout')).toBeNull();
    expect(host.querySelector('.openbitfun-config-page-header')).toBeNull();
    expect(host.querySelectorAll('h1')).toHaveLength(1);
  });
});
