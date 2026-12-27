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
  it('groups flat pages by ownership across the redesigned 5 categories', () => {
    expect(Object.fromEntries(SETTINGS_CATEGORIES.map(category => [category.id, category.pages.map(page => page.id)]))).toEqual({
      application: ['application.general', 'application.appearance', 'application.input', 'application.network', 'application.remote'],
      ai: ['ai.models', 'ai.media', 'ai.session', 'ai.memory', 'ai.execution', 'ai.permissions'],
      development: ['development.editor', 'development.terminal', 'development.workspace'],
      tools: ['tools.mcp', 'tools.web-search', 'tools.desktop-control', 'tools.external-agents', 'tools.automation', 'tools.modules'],
      data: ['data.usage', 'data.storage', 'data.backup', 'data.archived', 'data.diagnostics'],
    });
    expect(new Set(SETTINGS_PAGE_MANIFESTS.map(page => page.id)).size).toBe(25);
    expect(SETTINGS_PAGE_MANIFESTS.filter(page => page.views?.length).map(page => page.id)).toEqual(['tools.external-agents']);
    expect(getSettingsPageManifest('tools.external-agents').views?.map(view => view.id)).toEqual(['local', 'accounts', 'ssh', 'json']);
    expect(getSettingsPageManifest('application.input').sections?.map(section => section.id)).toEqual(['message-sending', 'text-selection', 'shortcuts']);
    expect(getSettingsPageManifest('ai.session').sections?.map(section => section.id)).toEqual(['session', 'compaction', 'btw']);
    expect(getSettingsPageManifest('ai.memory').sections?.map(section => section.id)).toEqual(['memory', 'vector', 'memory-workbench']);
    expect(getSettingsPageManifest('tools.modules')).toBeDefined();
    expect(resolveSettingsDestination({ pageId: 'application.appearance', sectionId: 'sidebar-navigation' }))
      .toEqual({ pageId: 'application.appearance', sectionId: 'sidebar-navigation' });
    expect(getSettingsPageManifest('tools.automation').sections?.map(section => section.id)).toEqual(['quick-actions', 'hooks']);
  });

  it('keeps review with execution, permissions separate, and desktop/external control together', () => {
    expect(getSettingsPageManifest('ai.execution').searchPhrases).toContainEqual({ namespace: 'settings/agentic-tools', key: 'config.subagentMaxConcurrency' });
    expect(getSettingsPageManifest('ai.execution').searchPhrases).not.toContainEqual({ namespace: 'settings/review-capacity', key: 'capacity.title' });
    expect(getSettingsPageManifest('ai.execution').searchPhrases).not.toContainEqual({ namespace: 'settings/runtime', key: 'permissionPolicy.sectionTitle' });
    expect(getSettingsPageManifest('ai.permissions').searchPhrases).toContainEqual({ namespace: 'settings/runtime', key: 'permissionPolicy.sectionTitle' });
    expect(getSettingsPageManifest('tools.desktop-control').searchPhrases).toEqual(expect.arrayContaining([
      { namespace: 'settings/runtime', key: 'computerUse.sectionTitle' },
      { namespace: 'settings/runtime', key: 'externalControl.title' },
    ]));
  });

  it('separates network proxy from models and places backup/import under data', () => {
    expect(getSettingsPageManifest('ai.models').searchPhrases).toEqual(expect.arrayContaining([
      { namespace: 'settings/default-model', key: 'sections.defaults' },
    ]));
    expect(getSettingsPageManifest('application.network').searchPhrases).toEqual(expect.arrayContaining([
      { namespace: 'settings/default-model', key: 'sections.proxy' },
    ]));
    expect(SETTINGS_PAGE_MANIFESTS.some(page => /assistant|integrations|review/.test(page.id))).toBe(false);
    expect(getSettingsPageManifest('data.backup').categoryId).toBe('data');
    expect(isLegacyEcosystemCompatibilityDestination('external-sources')).toBe(true);
    expect(isLegacyEcosystemCompatibilityDestination({ pageId: 'tools.integrations' })).toBe(true);
  });

  it.each([
    ['external-sources', { pageId: 'data.backup', sectionId: 'external-import' }],
    ['tools.integrations', { pageId: 'data.backup', sectionId: 'external-import' }],
    ['tools.external-import', { pageId: 'data.backup', sectionId: 'external-import' }],
    ['application.voice', { pageId: 'application.input' }],
    ['shortcuts', { pageId: 'application.input', sectionId: 'shortcuts' }],
    ['application.shortcuts', { pageId: 'application.input', sectionId: 'shortcuts' }],
    ['application.development', { pageId: 'development.terminal' }],
    ['terminal', { pageId: 'development.terminal' }],
    ['editor', { pageId: 'development.editor' }],
    ['ai.memory', { pageId: 'ai.memory' }],
    ['memories', { pageId: 'ai.memory', sectionId: 'memory' }],
    ['ai.session-memory', { pageId: 'ai.session', sectionId: 'session' }],
    ['workspace.session', { pageId: 'ai.session', sectionId: 'session' }],
    ['workspace.worktrees', { pageId: 'development.workspace', sectionId: 'worktrees' }],
    ['tools.execution', { pageId: 'ai.execution' }],
    ['session-permissions', { pageId: 'ai.permissions' }],
    ['review', { pageId: 'ai.execution' }],
    ['tools.device-control', { pageId: 'tools.desktop-control' }],
    ['tools.browser-control', { pageId: 'tools.desktop-control' }],
    ['hooks', { pageId: 'tools.automation', sectionId: 'hooks' }],
    ['quick-actions', { pageId: 'tools.automation', sectionId: 'quick-actions' }],
    ['tools.webSearch', { pageId: 'tools.web-search' }],
    ['acp-agents', { pageId: 'tools.external-agents' }],
    ['mcp-tools', { pageId: 'tools.mcp' }],
    ['usage-statistics', { pageId: 'data.usage' }],
    ['archived-sessions', { pageId: 'data.archived' }],
    ['data.history', { pageId: 'data.usage' }],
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

  it('migrates old view payloads and drops targets that do not belong to the destination', () => {
    expect(resolveSettingsDestination({ pageId: 'tools.execution', viewId: 'common' })).toEqual({ pageId: 'ai.permissions' });
    expect(resolveSettingsDestination({ pageId: 'tools.execution', viewId: 'advanced' })).toEqual({ pageId: 'ai.execution' });
    expect(resolveSettingsDestination({ pageId: 'tools.automation', viewId: 'hooks' })).toEqual({ pageId: 'tools.automation', sectionId: 'hooks' });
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

  it('allows same-subPage row navigation without discarding edits and guards leaving the sub-page or page', () => {
    useSettingsStore.getState().openDestination({ pageId: 'application.input', sectionId: 'shortcuts' });
    const save = vi.fn();
    const discard = vi.fn();
    registerSettingsDraft({ id: 'shortcuts', pageId: 'application.input', label: 'Shortcuts', dirty: true, save, discard });
    useSettingsStore.getState().openDestination(
      { pageId: 'application.input', sectionId: 'shortcuts' },
      'instant',
      { subPage: 'shortcuts', rowId: 'shortcuts' },
    );
    expect(getSettingsDraftSnapshot().pendingNavigation).toBeNull();
    useSettingsStore.getState().openDestination({ pageId: 'application.input' });
    expect(useSettingsStore.getState().activeSectionId).toBe('shortcuts');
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
