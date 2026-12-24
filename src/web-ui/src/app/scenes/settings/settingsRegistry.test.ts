import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerSettingsDraft, resetSettingsDraftRegistryForTests, getSettingsDraftSnapshot } from '@/infrastructure/config/settingsDraftRegistry';
import { isLegacyEcosystemCompatibilityDestination, resolveSettingsDestination } from './settingsDestination';
import { SETTINGS_CATEGORIES, SETTINGS_PAGE_MANIFESTS, getSettingsPageManifest, isSettingsPageId, preloadSettingsPage, isSettingsPageReady } from './settingsRegistry';
import { useSettingsStore } from './settingsStore';
import { i18nService } from '@/infrastructure/i18n/core/I18nService';
import migrations from './settingsDestinationMigrations.json';
import type { SettingsDestinationInput } from './settingsDestination';

vi.mock('./settingsDataPreload', () => ({ preloadSettingsData: vi.fn(async () => undefined) }));

vi.mock('@/infrastructure/i18n/core/I18nService', () => ({
  i18nService: { loadNamespace: vi.fn(async () => undefined) },
}));

afterEach(() => {
  vi.restoreAllMocks();
  resetSettingsDraftRegistryForTests();
  useSettingsStore.setState(useSettingsStore.getInitialState());
});

describe('settings information architecture', () => {
  it('groups consolidated pages cleanly across 5 categories (13 top-level pages)', () => {
    expect(Object.fromEntries(SETTINGS_CATEGORIES.map(category => [category.id, category.pages.map(page => page.id)]))).toEqual({
      application: ['application.general', 'application.appearance', 'application.input'],
      ai: ['ai.models', 'ai.session', 'ai.memory', 'ai.execution'],
      development: ['development.workspace'],
      tools: ['tools.mcp', 'tools.desktop-control', 'tools.external-agents'],
      data: ['data.storage', 'data.diagnostics'],
    });
    expect(new Set(SETTINGS_PAGE_MANIFESTS.map(page => page.id)).size).toBe(13);
    expect(SETTINGS_PAGE_MANIFESTS.filter(page => page.views?.length).map(page => page.id)).toEqual(['tools.external-agents']);
    expect(getSettingsPageManifest('tools.external-agents').views?.map(view => view.id)).toEqual(['local', 'accounts', 'ssh', 'json']);
    expect(getSettingsPageManifest('application.general').sections?.map(section => section.id)).toEqual(['updates', 'proxy', 'proxy-auth']);
    expect(getSettingsPageManifest('application.input').sections?.map(section => section.id)).toEqual(['message-sending', 'text-selection', 'shortcuts']);
    expect(getSettingsPageManifest('ai.session').sections?.map(section => section.id)).toEqual(['session', 'compaction', 'btw', 'voice-input', 'image-generation']);
    expect(getSettingsPageManifest('ai.memory').sections?.map(section => section.id)).toEqual(['memory', 'vector', 'memory-workbench']);
    expect(getSettingsPageManifest('ai.execution').sections?.map(section => section.id)).toEqual([
      'permissions', 'execution-budget', 'subagents', 'chief', 'automation', 'quick-actions', 'hooks',
    ]);
    expect(getSettingsPageManifest('development.workspace').sections?.map(section => section.id)).toEqual([
      'editor', 'terminal', 'workspace-search', 'git', 'worktrees',
    ]);
    expect(getSettingsPageManifest('tools.mcp').sections?.map(section => section.id)).toEqual(['mcp', 'web-search', 'modules']);
    expect(getSettingsPageManifest('tools.desktop-control').sections?.map(section => section.id)).toEqual([
      'desktop-control', 'remote-devices', 'weixin',
    ]);
    expect(getSettingsPageManifest('data.storage').sections?.map(section => section.id)).toEqual([
      'storage', 'backup', 'external-import', 'archived',
    ]);
    expect(getSettingsPageManifest('data.diagnostics').sections?.map(section => section.id)).toEqual(['usage', 'diagnostics']);
    expect(resolveSettingsDestination({ pageId: 'application.appearance', sectionId: 'sidebar-navigation' }))
      .toEqual({ pageId: 'application.appearance', sectionId: 'sidebar-navigation' });
  });

  it('keeps permissions, execution, and automation under ai.execution and desktop/remote under tools.desktop-control', () => {
    expect(getSettingsPageManifest('ai.execution').searchPhrases).toContainEqual({ namespace: 'settings/agentic-tools', key: 'config.subagentMaxConcurrency' });
    expect(getSettingsPageManifest('ai.execution').searchPhrases).toContainEqual({ namespace: 'settings/runtime', key: 'permissionPolicy.sectionTitle' });
    expect(getSettingsPageManifest('ai.execution').searchPhrases).not.toContainEqual({ namespace: 'settings/review-capacity', key: 'capacity.title' });
    expect(getSettingsPageManifest('tools.desktop-control').searchPhrases).toEqual(expect.arrayContaining([
      { namespace: 'settings/runtime', key: 'computerUse.sectionTitle' },
      { namespace: 'settings/runtime', key: 'externalControl.title' },
    ]));
  });

  it('consolidates network proxy into general and backup/archived into data.storage', () => {
    expect(getSettingsPageManifest('ai.models').searchPhrases).toEqual(expect.arrayContaining([
      { namespace: 'settings/default-model', key: 'sections.defaults' },
    ]));
    expect(getSettingsPageManifest('application.general').searchPhrases).toEqual(expect.arrayContaining([
      { namespace: 'settings/default-model', key: 'sections.proxy' },
    ]));
    expect(SETTINGS_PAGE_MANIFESTS.some(page => /assistant|integrations|review/.test(page.id))).toBe(false);
    expect(getSettingsPageManifest('data.storage').categoryId).toBe('data');
    expect(isLegacyEcosystemCompatibilityDestination('external-sources')).toBe(true);
    expect(isLegacyEcosystemCompatibilityDestination({ pageId: 'tools.integrations' })).toBe(true);
  });

  it.each([
    ['external-sources', { pageId: 'data.storage', sectionId: 'external-import' }],
    ['tools.integrations', { pageId: 'data.storage', sectionId: 'external-import' }],
    ['tools.external-import', { pageId: 'data.storage', sectionId: 'external-import' }],
    ['application.network', { pageId: 'application.general', sectionId: 'proxy' }],
    ['proxy', { pageId: 'application.general', sectionId: 'proxy' }],
    ['application.remote', { pageId: 'tools.desktop-control', sectionId: 'remote-devices' }],
    ['application.voice', { pageId: 'application.input' }],
    ['shortcuts', { pageId: 'application.input', sectionId: 'shortcuts' }],
    ['application.shortcuts', { pageId: 'application.input', sectionId: 'shortcuts' }],
    ['ai.media', { pageId: 'ai.session', sectionId: 'voice-input' }],
    ['ai.permissions', { pageId: 'ai.execution', sectionId: 'permissions' }],
    ['application.development', { pageId: 'development.workspace', sectionId: 'terminal' }],
    ['development.terminal', { pageId: 'development.workspace', sectionId: 'terminal' }],
    ['development.editor', { pageId: 'development.workspace', sectionId: 'editor' }],
    ['terminal', { pageId: 'development.workspace', sectionId: 'terminal' }],
    ['editor', { pageId: 'development.workspace', sectionId: 'editor' }],
    ['ai.memory', { pageId: 'ai.memory' }],
    ['memories', { pageId: 'ai.memory', sectionId: 'memory' }],
    ['ai.session-memory', { pageId: 'ai.session', sectionId: 'session' }],
    ['workspace.session', { pageId: 'ai.session', sectionId: 'session' }],
    ['workspace.worktrees', { pageId: 'development.workspace', sectionId: 'worktrees' }],
    ['tools.execution', { pageId: 'ai.execution' }],
    ['session-permissions', { pageId: 'ai.execution', sectionId: 'permissions' }],
    ['review', { pageId: 'ai.execution' }],
    ['tools.device-control', { pageId: 'tools.desktop-control' }],
    ['tools.browser-control', { pageId: 'tools.desktop-control' }],
    ['tools.automation', { pageId: 'ai.execution', sectionId: 'automation' }],
    ['hooks', { pageId: 'ai.execution', sectionId: 'hooks' }],
    ['quick-actions', { pageId: 'ai.execution', sectionId: 'quick-actions' }],
    ['tools.web-search', { pageId: 'tools.mcp', sectionId: 'web-search' }],
    ['tools.webSearch', { pageId: 'tools.mcp', sectionId: 'web-search' }],
    ['tools.modules', { pageId: 'tools.mcp', sectionId: 'modules' }],
    ['acp-agents', { pageId: 'tools.external-agents' }],
    ['mcp-tools', { pageId: 'tools.mcp', sectionId: 'mcp' }],
    ['data.usage', { pageId: 'data.diagnostics', sectionId: 'usage' }],
    ['usage-statistics', { pageId: 'data.diagnostics', sectionId: 'usage' }],
    ['data.backup', { pageId: 'data.storage', sectionId: 'backup' }],
    ['data.archived', { pageId: 'data.storage', sectionId: 'archived' }],
    ['archived-sessions', { pageId: 'data.storage', sectionId: 'archived' }],
    ['data.history', { pageId: 'data.diagnostics', sectionId: 'usage' }],
  ])('migrates an existing %s link and round-trips the new destination', (oldId, expected) => {
    const destination = resolveSettingsDestination(oldId);
    expect(destination).toEqual(expected);
    expect(resolveSettingsDestination(destination)).toEqual(destination);
    useSettingsStore.getState().openDestination({ pageId: oldId });
    expect(useSettingsStore.getState().activePageId).toBe(destination.pageId);
    expect(useSettingsStore.getState().activeSectionId).toBe(destination.sectionId ?? null);
  });

  it.each(['application.input', 'application.voice'])('migrates the old BTW section on %s without redirecting the whole input page', pageId => {
    const destination = resolveSettingsDestination({ pageId, sectionId: 'btw-close-confirmation' });
    expect(destination).toEqual({ pageId: 'ai.session', sectionId: 'btw' });
    expect(resolveSettingsDestination(destination)).toEqual(destination);
    useSettingsStore.getState().openDestination({ pageId, sectionId: 'btw-close-confirmation' });
    expect(useSettingsStore.getState().activePageId).toBe('ai.session');
    expect(useSettingsStore.getState().activeSectionId).toBe('btw');
    expect(resolveSettingsDestination({ pageId: 'application.input' })).toEqual({ pageId: 'application.input' });
  });

  it('migrates old view and section payloads and drops targets that do not belong to the destination', () => {
    expect(resolveSettingsDestination({ pageId: 'tools.execution', viewId: 'common' })).toEqual({ pageId: 'ai.execution', sectionId: 'permissions' });
    expect(resolveSettingsDestination({ pageId: 'tools.execution', viewId: 'advanced' })).toEqual({ pageId: 'ai.execution' });
    expect(resolveSettingsDestination({ pageId: 'tools.automation', viewId: 'hooks' })).toEqual({ pageId: 'ai.execution', sectionId: 'hooks' });
    expect(resolveSettingsDestination({ pageId: 'application.network', sectionId: 'proxy-auth' })).toEqual({ pageId: 'application.general', sectionId: 'proxy-auth' });
    expect(resolveSettingsDestination({ pageId: 'application.remote', sectionId: 'weixin' })).toEqual({ pageId: 'tools.desktop-control', sectionId: 'weixin' });
    expect(resolveSettingsDestination({ pageId: 'ai.media', sectionId: 'image-generation' })).toEqual({ pageId: 'ai.session', sectionId: 'image-generation' });
    expect(resolveSettingsDestination({ pageId: 'data.backup', sectionId: 'external-import' })).toEqual({ pageId: 'data.storage', sectionId: 'external-import' });
    expect(resolveSettingsDestination({ pageId: 'tools.acp', viewId: 'ssh' })).toEqual({ pageId: 'tools.external-agents', viewId: 'ssh' });
    expect(resolveSettingsDestination({ pageId: 'ai.models', sectionId: 'hooks', viewId: 'json' })).toEqual({ pageId: 'ai.models' });
  });

  it('keeps shared catalog migrations on real pages and their owned sections', () => {
    const targets: SettingsDestinationInput[] = [
      ...Object.values(migrations.pages),
      ...Object.values(migrations.views).flatMap(Object.values),
      ...Object.values(migrations.sections).flatMap(Object.values),
      ...Object.values(migrations.capabilities).flatMap((migration) => [
        ...('destination' in migration ? [migration.destination] : []),
        ...('items' in migration ? Object.values(migration.items) : []),
      ]),
    ];
    for (const target of targets) {
      expect(isSettingsPageId(target.pageId), target.pageId).toBe(true);
      expect(resolveSettingsDestination(target)).toEqual(target);
    }
  });

  it('allows inline navigation without discarding edits and guards leaving the merged page', () => {
    useSettingsStore.getState().openDestination({ pageId: 'application.input', sectionId: 'shortcuts' });
    const save = vi.fn();
    const discard = vi.fn();
    registerSettingsDraft({ id: 'shortcuts', pageId: 'application.input', label: 'Shortcuts', dirty: true, save, discard });
    useSettingsStore.getState().openDestination({ pageId: 'application.voice' });
    expect(useSettingsStore.getState().activeSectionId).toBeNull();
    expect(getSettingsDraftSnapshot().pendingNavigation).toBeNull();
    useSettingsStore.getState().openPage('application.general');
    expect(useSettingsStore.getState().activePageId).toBe('application.input');
    expect(getSettingsDraftSnapshot().pendingNavigation).not.toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
  });
});


describe('settings page preparation', () => {
  it('shares preparation and resolves warm pages without suspending through React.lazy', async () => {
    const page = getSettingsPageManifest('application.appearance');
    const component = () => null;
    const load = vi.spyOn(page, 'load').mockResolvedValue({ default: component });
    const first = preloadSettingsPage(page.id);
    expect(preloadSettingsPage(page.id)).toBe(first);
    await first;
    expect(isSettingsPageReady(page.id)).toBe(true);
    expect(page.resolvedComponent).toBe(component);
    await preloadSettingsPage(page.id);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('keeps namespace failures retryable instead of marking the destination ready', async () => {
    const page = getSettingsPageManifest('application.general');
    vi.spyOn(page, 'load').mockResolvedValue({ default: () => null });
    vi.mocked(i18nService.loadNamespace).mockRejectedValueOnce(new Error('offline'));
    await expect(preloadSettingsPage(page.id)).rejects.toThrow('offline');
    expect(isSettingsPageReady(page.id)).toBe(false);
    await preloadSettingsPage(page.id);
    expect(isSettingsPageReady(page.id)).toBe(true);
  });
});
