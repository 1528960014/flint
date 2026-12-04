import React, { act } from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { useAgentsStore } from './agentsStore';
import { isLocallyManageableSubagent } from './agentVisibility';

const useAgentsListMock = vi.hoisted(() => vi.fn());
const notificationInfoMock = vi.hoisted(() => vi.fn());
const notificationSuccessMock = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn(),
  },
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
  }),
}));

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('./components/CreateAgentPage', () => ({
  default: ({ kindPreset }: { kindPreset?: string }) => (
    <div data-testid="create-agent-page" data-kind-preset={kindPreset}>create agent</div>
  ),
}));

vi.mock('./components/AgentCard', () => ({
  default: ({
    agent,
    onOpenDetails,
  }: {
    agent: { name: string };
    onOpenDetails: (agent: unknown) => void;
  }) => (
    <button type="button" onClick={() => onOpenDetails(agent)}>
      {agent.name}
    </button>
  ),
}));

vi.mock('./components/useUserToolGroups', () => ({
  useUserToolGroups: () => ({
    groups: [],
    loading: false,
    saveGroups: vi.fn(),
  }),
}));

vi.mock('@/features/skill-groups/useUserSkillGroups', () => ({
  useUserSkillGroups: () => ({
    groups: [],
    loading: false,
    error: null,
    reload: vi.fn(),
  }),
}));

vi.mock('./components/SkillGroupPicker', () => ({
  SkillGroupPicker: () => <div data-testid="agent-detail-skill-groups">skill picker</div>,
  SkillGroupSummary: () => <div data-testid="agent-detail-skill-summary">skill summary</div>,
}));

vi.mock('./components/ToolGroupPicker', () => ({
  ToolGroupPicker: ({ tools }: { tools: Array<{ name: string }> }) => (
    <div data-testid="agent-detail-tool-groups">
      {tools.map((tool) => tool.name).join(',')}
    </div>
  ),
  ToolGroupSummary: ({ tools }: { tools: Array<{ name: string }> }) => (
    <div data-testid="agent-detail-tool-summary">
      {tools.map((tool) => tool.name).join(',')}
    </div>
  ),
}));

vi.mock('@openbitfun/ui', async importOriginal => ({
  ...await importOriginal<typeof import('@openbitfun/ui')>(),
  Select: () => <div />,
  Switch: () => <input type="checkbox" readOnly />,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/infrastructure/confirm-dialog', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/infrastructure/confirm-dialog')>(),
  confirmDanger: vi.fn(async () => false),
}));

vi.mock('@/app/components/GalleryLayout', () => ({
  GalleryEmpty: () => <div />,
  GalleryGrid: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  GalleryLayout: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <main className={className}>{children}</main>
  ),
  GalleryPageHeader: () => <header />,
  GallerySkeleton: () => <div />,
  GalleryZone: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
}));

vi.mock('./hooks/useAgentsList', () => ({
  useAgentsList: (options: unknown) => useAgentsListMock(options),
}));

function mockAgentsList(overrides: Record<string, unknown> = {}) {
  useAgentsListMock.mockReturnValue({
    hiddenAgentIds: new Set<string>(),
    allAgents: [],
    filteredAgents: [],
    loading: false,
    availableTools: [],
    toolCatalogStatus: 'available',
    getModeProfile: () => null,
    getAgentSkillCount: (id: string) => ((overrides.getAgentSkills as ((id: string) => { effectiveEnabled: boolean }[]) | undefined)?.(id) ?? []).filter(skill => skill.effectiveEnabled).length,
    getAgentSubagentCount: (id: string) => ((overrides.allAgents as {id: string;visibleSubagentCount?: number}[] | undefined)?.find(agent => agent.id === id)?.visibleSubagentCount ?? 0),
    getAgentSkills: () => [],
    getModeManageableSubagents: () => [],
    counts: { builtin: 0, user: 0, project: 0, mode: 0, subagent: 0 },
    loadAgents: vi.fn(),
    getModeConfig: () => undefined,
    handleSetTools: vi.fn(),
    handleResetTools: vi.fn(),
    handleSetSkills: vi.fn(),
    handleResetSkills: vi.fn(),
    handleSetSubagentEnabled: vi.fn(),
    handleSetSubagentModel: vi.fn(),
    ...overrides,
  });
}

vi.mock('@/app/hooks/useGallerySceneAutoRefresh', () => ({
  useGallerySceneAutoRefresh: vi.fn(),
}));

vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useCurrentWorkspace: () => ({ workspacePath: 'D:/workspace/project' }),
}));

vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    getConfig: vi.fn(async () => false),
    onConfigChange: vi.fn(() => () => {}),
  },
}));

vi.mock('@/shared/notification-system', () => ({
  useNotification: () => ({
    success: notificationSuccessMock,
    error: vi.fn(),
    warning: vi.fn(),
    info: notificationInfoMock,
  }),
}));

vi.mock('@/infrastructure/api/service-api/SubagentAPI', () => ({
  SubagentAPI: {
    deleteSubagent: vi.fn(),
  },
}));

let JSDOMCtor: (new (
  html?: string,
  options?: { pretendToBeVisual?: boolean }
) => { window: Window & typeof globalThis }) | null = null;

try {
  const jsdom = await import('jsdom');
  JSDOMCtor = jsdom.JSDOM as typeof JSDOMCtor;
} catch {
  JSDOMCtor = null;
}

const describeWithJsdom = JSDOMCtor ? describe : describe.skip;

describe('agent editability', () => {
  it('keeps external subagents visible but outside local mutations', () => {
    expect(isLocallyManageableSubagent({ source: 'external' })).toBe(false);
    expect(isLocallyManageableSubagent({ subagentSource: 'external', source: 'user' })).toBe(false);
    expect(isLocallyManageableSubagent({ source: 'builtin' })).toBe(true);
  });
});

describeWithJsdom('AgentsScene', () => {
  let dom: { window: Window & typeof globalThis };
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    dom = new JSDOMCtor!('<!doctype html><html><body></body></html>', {
      pretendToBeVisual: true,
      url: 'http://localhost',
    });

    const { window } = dom;
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', window.document);
    vi.stubGlobal('navigator', window.navigator);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('MutationObserver', window.MutationObserver);
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    useAgentsStore.getState().openHome();
    notificationInfoMock.mockReset();
    notificationSuccessMock.mockReset();
    mockAgentsList();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    // Transform the scene after DOM setup, outside the interaction deadline.
    // A cold module import must not outlive a test and mutate the next DOM.
    await import('./AgentsScene');
  }, 60000);

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    dom.window.close();
    vi.unstubAllGlobals();
    useAgentsStore.getState().openHome();
  });

  it('keeps agent creation inside a full-height scene page wrapper', async () => {
    useAgentsStore.getState().openCreateAgent();
    const { default: AgentsScene } = await import('./AgentsScene');

    await act(async () => {
      root.render(<AgentsScene />);
    });

    const createPage = container.querySelector<HTMLElement>('[data-testid="create-agent-page"]');
    expect(createPage).toBeTruthy();
    expect(createPage?.dataset.kindPreset).toBe('subagent');
    expect(container.querySelector('.openbitfun-agents-scene--page')).toBeTruthy();
  }, 10_000);

  it('keeps agent subpages stretched across the active scene viewport', () => {
    const stylesheet = readFileSync(
      fileURLToPath(new URL('./AgentsScene.scss', import.meta.url)),
      'utf8',
    );

    expect(stylesheet).toContain('width: 100%;');
    expect(stylesheet).toContain('flex: 1 1 auto;');
    expect(stylesheet).toContain('min-width: 0;');
  });

  it('uses one responsive catalog without overview category navigation', () => {
    const sceneSource = readFileSync(
      fileURLToPath(new URL('./AgentsScene.tsx', import.meta.url)),
      'utf8',
    );

    expect(sceneSource.match(/<GalleryGrid\b[^>]*\bminCardWidth=\{300\}[^>]*>/g)).toHaveLength(1);
    expect(sceneSource).toContain('catalogAgents.map');
    expect(sceneSource).not.toContain('gallery-anchor-bar');
    expect(sceneSource).not.toContain('agents-core-zone');
  });

  it('renders only thin subagents and excludes primary assistants, builtin modes, and harness presets', async () => {
    const builtinSubagent = {
      key: 'builtin::Explore', id: 'Explore', name: 'Explore', description: 'Read-only search.',
      source: 'builtin', agentKind: 'subagent' as const, capabilities: [], defaultTools: [],
    };
    const builtinMode = {
      key: 'builtin::Cowork', id: 'Cowork', name: 'Cowork', description: 'Marketing mode.',
      source: 'builtin', agentKind: 'agent' as const, capabilities: [], defaultTools: [],
    };
    const harness = {
      key: 'harness::Standard', id: 'Standard', name: 'Standard', description: 'Runtime policy.',
      agentKind: 'harness' as const, source: 'builtin', capabilities: [], defaultTools: [],
    };
    const userAssistant = {
      key: 'user::xiaoying', id: 'xiaoying', name: 'Xiaoying', description: 'Personal assistant.',
      source: 'user', agentKind: 'agent' as const, capabilities: [], defaultTools: [],
    };
    const userSubagent = {
      key: 'user::writer-subagent', id: 'writer-subagent', name: 'Writer Subagent', description: 'Drafts copy.',
      source: 'user', agentKind: 'subagent' as const, capabilities: [], defaultTools: [],
    };
    const externalAgent = {
      key: 'external::reviewer', id: 'reviewer', name: 'Reviewer', description: 'External review.',
      source: 'external', agentKind: 'subagent' as const, capabilities: [], defaultTools: [],
    };
    const allAgents = [builtinSubagent, builtinMode, harness, userAssistant, userSubagent, externalAgent];
    mockAgentsList({ allAgents, filteredAgents: allAgents });
    const { default: AgentsScene } = await import('./AgentsScene');

    await act(async () => {
      root.render(<AgentsScene />);
    });

    const names = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .map((button) => button.textContent);
    expect(names).toContain('Explore');
    expect(names).toContain('Writer Subagent');
    expect(names).toContain('Reviewer');
    expect(names).not.toContain('Xiaoying');
    expect(names).not.toContain('Cowork');
    expect(names).not.toContain('Standard');
    expect(container.querySelector('[data-openbitfun-component="harness-profile-step"]')).toBeNull();
    expect(container.querySelector('.openbitfun-agents-scene__header-avatar')).toBeNull();
    expect(notificationInfoMock).not.toHaveBeenCalled();
    expect(notificationSuccessMock).not.toHaveBeenCalled();
  });

  it('shows skill grouping and editing for a custom subagent with the Skill tool', async () => {
    const subagent = {
      key: 'user::skill-worker',
      id: 'skill-worker',
      name: 'Skill worker',
      description: 'Uses specialized workflows.',
      isReadonly: false,
      isReview: false,
      toolCount: 1,
      defaultTools: ['Skill'],
      defaultEnabled: true,
      effectiveEnabled: true,
      source: 'user',
      agentKind: 'subagent' as const,
      capabilities: [],
    };
    mockAgentsList({
      allAgents: [subagent],
      filteredAgents: [subagent],
      getAgentSkills: (agentId: string) => agentId === subagent.id
        ? [{ key: 'user::custom::workflow', effectiveEnabled: true }]
        : [],
    });
    const { default: AgentsScene } = await import('./AgentsScene');

    await act(async () => {
      root.render(<AgentsScene />);
    });
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === subagent.name)
        ?.click();
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.getAttribute('aria-labelledby')).toBe(
      document.querySelector('[data-testid="agent-detail-title"]')?.id,
    );
    expect(dialog?.querySelector('[role="tablist"]')).toBeNull();
    expect(dialog?.querySelectorAll('[data-detail-section]')).toHaveLength(3);
    expect(dialog?.querySelector('[data-testid="agent-detail-description"]')?.textContent)
      .toBe(subagent.description);
    expect(dialog?.querySelector('[data-testid="agent-detail-capabilities-section"]')).toBeNull();

    const skillsTab = dialog?.querySelector<HTMLButtonElement>('[data-detail-section="skills"]');
    expect(skillsTab).toBeTruthy();

    await act(async () => {
      skillsTab?.click();
    });
    expect(dialog?.querySelector('[data-testid="agent-detail-skill-summary"]')).toBeTruthy();
    expect(dialog?.querySelector('[data-detail-page="skills"]')?.getAttribute('aria-labelledby'))
      .toBe(dialog?.querySelector('.agent-detail-dialog__section-title')?.id);
    expect(dialog?.querySelector('[data-testid="agent-detail-basic-section"]')).toBeNull();

    const manageButton = Array.from(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])
      .find((button) => button.textContent === 'manage');
    expect(manageButton).toBeTruthy();
    await act(async () => {
      manageButton?.click();
    });
    expect(dialog?.querySelector('[data-testid="agent-detail-skill-groups"]')).toBeTruthy();
    const footer = dialog?.querySelector(':scope > footer');
    expect(footer?.getAttribute('data-appearance')).toBe('floating');
    expect(footer?.previousElementSibling?.getAttribute('role')).toBe('region');
    const cancelButton = Array.from(footer?.querySelectorAll<HTMLButtonElement>('button') ?? [])
      .find((button) => button.textContent === 'agentsOverview.cancel');
    expect(cancelButton).toBeTruthy();
    await act(async () => { cancelButton?.click(); });
    expect(dialog?.querySelector('footer')).toBeNull();
    expect(dialog?.querySelector('[data-testid="agent-detail-skill-summary"]')).toBeTruthy();
  });

  it.each([false, true])('shows an overview with capability cards and navigates within the same centered dialog (skills: %s)', async withSkills => {
    const agent = {
      key: 'user::research-helper', id: 'research-helper', name: 'Research Helper', description: 'Daily research and coding.',
      source: 'user', agentKind: 'subagent' as const, capabilities: [{ category: 'coding', level: 4 }],
      defaultTools: ['Read', ...(withSkills ? ['Skill'] : [])],
    };
    mockAgentsList({
      allAgents: [agent], filteredAgents: [agent],
      availableTools: [{ name: 'Read', description: 'Read files.', is_readonly: true }],
      getAgentSkills: () => [{ key: 'user::custom::workflow', effectiveEnabled: true }],
    });
    const { default: AgentsScene } = await import('./AgentsScene');
    await act(async () => { root.render(<AgentsScene />); });
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent === agent.name)?.click();
    });
    const dialog = document.querySelector<HTMLElement>('[data-testid="agent-detail-panel"]')!;
    const overlay = dialog.closest('[data-openbitfun-part="overlay"]');
    expect(dialog.dataset.size).toBe('lg');
    expect(dialog.querySelector('[data-testid="agent-detail-basic-section"]')).toBeTruthy();
    expect(dialog.querySelector('[data-testid="agent-detail-description"]')?.textContent).toBe(agent.description);
    expect(dialog.querySelector('[data-testid="agent-detail-capabilities-section"]')).toBeNull();
    expect(dialog.querySelector('[data-testid="agent-detail-basic-section"] h3')).toBeNull();
    // Subagents display tools + model (plus skills when Skill tool is enabled).
    expect(dialog.querySelectorAll('[data-detail-section]')).toHaveLength(withSkills ? 3 : 2);
    expect(dialog.querySelector('[role="tablist"]')).toBeNull();
    expect(dialog.querySelector('[data-testid="agent-detail-back"]')).toBeNull();
    const tools = dialog.querySelector<HTMLElement>('[data-detail-section="tools"]')!;
    await act(async () => { tools.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(document.querySelector('[data-testid="agent-detail-panel"]')).toBe(dialog);
    expect(dialog.closest('[data-openbitfun-part="overlay"]')).toBe(overlay);
    expect(dialog.dataset.size).toBe('lg');
    expect(dialog.querySelector('[data-detail-page="tools"]')).toBeTruthy();
    expect(dialog.querySelector('[data-testid="agent-detail-capability-cards"]')).toBeNull();
    expect(dialog.querySelector('[data-testid="agent-detail-tool-summary"]')).toBeTruthy();
    expect(dialog.querySelector('[data-testid="agent-detail-title"]')).toBeNull();
    expect(dialog.querySelector('[data-openbitfun-component="assistant-avatar"]')).toBeNull();
    expect(dialog.getAttribute('aria-labelledby')).toBe(dialog.querySelector('.agent-detail-dialog__section-title')?.id);
    const back = dialog.querySelector<HTMLButtonElement>('[data-testid="agent-detail-back"]')!;
    expect(back.getAttribute('aria-label')).toBe('agentsOverview.detail.backToOverview');
    expect(back.textContent).toBe('');
    expect(document.activeElement).toBe(back);
    await act(async () => { back.click(); });
    expect(dialog.querySelector('[data-testid="agent-detail-basic-section"]')).toBeTruthy();
    expect(dialog.querySelector('[data-testid="agent-detail-title"]')?.textContent).toBe(agent.name);
    expect(document.activeElement).toBe(dialog.querySelector('[data-detail-section="tools"]'));
    expect(document.querySelectorAll('[data-openbitfun-component="dialog"][data-openbitfun-part="overlay"]')).toHaveLength(1);
  });

  it('keeps the model capability entry available when a custom subagent has no tools enabled', async () => {
    const agent = {
      key: 'user::custom-sub', id: 'custom-sub', name: 'Custom Subagent', description: 'Custom subagent.',
      source: 'user', agentKind: 'subagent' as const, capabilities: [], defaultTools: [],
    };
    mockAgentsList({
      allAgents: [agent], filteredAgents: [agent],
      availableTools: [{ name: 'Read', description: 'Read files.', is_readonly: true }],
    });
    const { default: AgentsScene } = await import('./AgentsScene');
    await act(async () => { root.render(<AgentsScene />); });
    await act(async () => { Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent === agent.name)?.click(); });
    const dialog = document.querySelector<HTMLElement>('[data-testid="agent-detail-panel"]')!;
    const model = dialog.querySelector<HTMLElement>('[data-detail-section="model"]');
    expect(model).toBeTruthy();
  });

  it('keeps MCP tools out of subagent cards and tool details', async () => {
    const subagent = {
      key: 'subagent::custom-sub',
      id: 'custom-sub',
      name: 'Custom subagent',
      description: 'General coding subagent.',
      isReadonly: false,
      isReview: false,
      toolCount: 2,
      defaultTools: ['Read', 'mcp__github__list_issues'],
      defaultEnabled: true,
      effectiveEnabled: true,
      source: 'user',
      agentKind: 'subagent' as const,
      capabilities: [],
    };
    mockAgentsList({
      allAgents: [subagent],
      filteredAgents: [subagent],
      availableTools: [
        { name: 'Read', description: 'Read files.', is_readonly: true },
        {
          name: 'mcp__github__list_issues',
          description: 'List issues.',
          is_readonly: true,
        },
      ],
    });
    const { default: AgentsScene } = await import('./AgentsScene');

    await act(async () => {
      root.render(<AgentsScene />);
    });

    const card = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent === subagent.name);
    expect(card).toBeTruthy();

    await act(async () => {
      card?.click();
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-detail-section="tools"]')?.click();
    });

    const summary = document.querySelector('[data-testid="agent-detail-tool-summary"]');
    expect(summary?.textContent).toBe('Read');
    expect(summary?.textContent).not.toContain('mcp__github__list_issues');
  });

  it('surfaces an unsupported tool catalog on the tools page instead of an empty list', async () => {
    // When the host can't answer get_all_tools_info the tools tab must say so
    // and disable editing, rather than rendering as "no tools". See PR #2428
    // round 5 #2.
    const subagent = {
      key: 'subagent::custom-sub',
      id: 'custom-sub',
      name: 'Custom subagent',
      description: 'General coding subagent.',
      isReadonly: false,
      isReview: false,
      toolCount: 1,
      defaultTools: ['Read'],
      defaultEnabled: true,
      effectiveEnabled: true,
      source: 'user',
      agentKind: 'subagent' as const,
      capabilities: [],
    };
    mockAgentsList({
      allAgents: [subagent],
      filteredAgents: [subagent],
      availableTools: [],
      toolCatalogStatus: 'unsupported',
    });
    const { default: AgentsScene } = await import('./AgentsScene');

    await act(async () => {
      root.render(<AgentsScene />);
    });
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === subagent.name)
        ?.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-detail-section="tools"]')
        ?.click();
    });

    const status = document.querySelector('[data-testid="agent-detail-tools-catalog-status"]');
    expect(status?.textContent).toContain('agentsOverview.toolsUnsupported');
    // The tool summary picker must not render — the catalog is not available.
    expect(document.querySelector('[data-testid="agent-detail-tool-summary"]')).toBeNull();
  });

  it('renders a Periodic Table Element foil badge instead of an assistant mascot in subagent detail modal', async () => {
    const computerUse = {
      key: 'builtin::ComputerUse',
      id: 'ComputerUse',
      name: 'Computer Use',
      description: 'Automates desktop interaction.',
      isReadonly: false,
      isReview: false,
      toolCount: 1,
      defaultTools: ['Read'],
      defaultEnabled: true,
      effectiveEnabled: true,
      source: 'builtin',
      agentKind: 'subagent' as const,
      capabilities: [],
    };
    mockAgentsList({
      allAgents: [computerUse],
      filteredAgents: [computerUse],
      availableTools: [{ name: 'Read', description: 'Read files.', is_readonly: true }],
    });
    const { default: AgentsScene } = await import('./AgentsScene');

    await act(async () => {
      root.render(<AgentsScene />);
    });
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === computerUse.name)
        ?.click();
    });

    const dialog = document.querySelector<HTMLElement>('[data-testid="agent-detail-panel"]')!;
    const badge = dialog.querySelector<HTMLElement>('[data-testid="agent-detail-element-badge"]');
    expect(badge).not.toBeNull();
    expect(badge?.dataset.elementSymbol).toBe('Si');
    expect(badge?.textContent).toContain('014');
    expect(badge?.textContent).toContain('Si');
    expect(dialog.querySelector('[data-openbitfun-component="assistant-avatar"]')).toBeNull();
  });
});
