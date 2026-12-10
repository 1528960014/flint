// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const parserImported = vi.hoisted(() => vi.fn());
vi.mock('@/core/modules/panelSpec', async importOriginal => {
  parserImported();
  return importOriginal<typeof import('@/core/modules/panelSpec')>();
});

const key = 'flint:plugin-declarations:v1';
const declaration = (id: string) => JSON.stringify({
  pluginId: id,
  panel: { version: 1, title: 'Test panel', blocks: [{ type: 'markdown', text: 'Example' }] },
});

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  parserImported.mockClear();
});

describe('local plugin catalog', () => {
  it.each([null, '[]'])('does not import the validator for an empty catalog (%s)', async raw => {
    if (raw !== null) localStorage.setItem(key, raw);
    const catalog = await import('./localPlugins');
    expect(catalog.localPluginCatalogReadable).toBe(true);
    expect(parserImported).not.toHaveBeenCalled();
  });

  it('validates the first interactive install and subsequent installs synchronously', async () => {
    const catalog = await import('./localPlugins');
    await catalog.prepareLocalPluginInstaller();
    expect(catalog.installLocalPlugin('{"pluginId":"not-a-plugin"}')).toBe('invalid');
    expect(localStorage.getItem(key)).toBeNull();
    const source = declaration('plugin.first');
    expect(catalog.installLocalPlugin(source)).toBe('ok');
    expect(catalog.installLocalPlugin(source)).toBe('duplicate');
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([source]);
  });

  it('restores validated declarations before permitting an install', async () => {
    const saved = declaration('plugin.saved');
    localStorage.setItem(key, JSON.stringify([saved]));
    const catalog = await import('./localPlugins');
    const { moduleRegistry } = await import('../modules');
    // Restore must start even if the installer is never opened.
    await vi.waitFor(() => expect(moduleRegistry.getSnapshot()
      .some(({ definition }) => definition.id === 'plugin.saved')).toBe(true));
    expect(catalog.installLocalPlugin(saved)).toBe('duplicate');
    expect(catalog.installLocalPlugin(declaration('plugin.second'))).toBe('ok');
  });

  it.each(['{}', declaration('plugin.saved')])('never partially registers or overwrites a bad catalog', async bad => {
    const raw = JSON.stringify([declaration('plugin.saved'), bad]);
    localStorage.setItem(key, raw);
    const catalog = await import('./localPlugins');
    const { moduleRegistry } = await import('../modules');
    await catalog.prepareLocalPluginInstaller();
    expect(catalog.localPluginCatalogReadable).toBe(false);
    expect(moduleRegistry.getSnapshot().some(({ definition }) => definition.id === 'plugin.saved')).toBe(false);
    expect(catalog.installLocalPlugin(declaration('plugin.new'))).toBe('storage');
    expect(localStorage.getItem(key)).toBe(raw);
  });
});
