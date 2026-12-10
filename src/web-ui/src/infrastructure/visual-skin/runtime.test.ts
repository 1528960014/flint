// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VisualSkinPackageParser } from './parser';
import type { VisualSkinStorage, VisualSkinStorageListing } from './storage';
import type { StoredVisualSkin } from './types';
import { VisualSkinRuntime } from './runtime';

// Runtime fixtures inject storage; production always uses IndexedDB.
class MemoryVisualSkinStorage implements VisualSkinStorage {
  private readonly values = new Map<string, StoredVisualSkin>();
  private selection: string | null = null;

  async list(): Promise<VisualSkinStorageListing> { return { skins: [...this.values.values()], invalidRecords: [] }; }
  async get(id: string) { return this.values.get(id) ?? null; }
  async put(value: StoredVisualSkin) { this.values.set(value.manifest.id, value); }
  async delete(id: string) { this.values.delete(id); if (this.selection === id) this.selection = null; }
  async getSelection() { return this.selection; }
  async setSelection(id: string | null) { this.selection = id; }
}

const packageSource = {
  manifest: {
    schema: 'openbitfun.visual-skin',
    schemaVersion: 1,
    id: 'runtime-skin',
    name: 'Runtime Skin',
    version: '1.0.0',
  },
  modes: {
    light: { tokens: { 'color.content.primary': '#101010' } },
    dark: { tokens: { 'color.content.primary': '#fefefe' } },
  },
};

function packageBytes(id: string): ArrayBuffer {
  return new TextEncoder().encode(JSON.stringify({
    ...packageSource, manifest: { ...packageSource.manifest, id },
  })).buffer;
}

async function install(storage: VisualSkinStorage, id: string) {
  await storage.put(await new VisualSkinPackageParser().parse(packageBytes(id)));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const projectionPackageSource = {
  manifest: {
    schema: 'openbitfun.visual-skin',
    schemaVersion: 1,
    id: 'projection-skin',
    name: 'Projection Skin',
    version: '1.0.0',
  },
  modes: {
    light: {
      slots: {
        'shell-background': { 'background-color': '#010203', custom: '#fff' },
      },
    },
  },
  assets: {
    backdrop: {
      mimeType: 'image/svg+xml',
      source: { kind: 'data', data: 'data:image/svg+xml;base64,PHN2Zy8+' },
    },
  },
  components: [{
    component: 'app-layout',
    tokens: { 'color.content.primary': '#fefefe' },
    states: {
      selected: { tokens: { 'color.selection.surface': '#123456' } },
      active: { tokens: { 'color.accent.default': '#456789' } },
    },
  }],
  surfaces: [{
    surface: 'shell',
    baseToken: 'color.surface.canvas',
    backgroundAssetId: 'backdrop',
    backgroundOpacity: 0.8,
    scrimToken: 'color.surface.canvas',
    backgroundPosition: 'center top',
  }],
};

const runtimes: VisualSkinRuntime[] = [];
function runtimeWith(storage: VisualSkinStorage) { const runtime = new VisualSkinRuntime(storage); runtimes.push(runtime); return runtime; }

describe('VisualSkinRuntime', () => {
  afterEach(() => { runtimes.splice(0).forEach(runtime => runtime.dispose()); });
  beforeEach(() => {
    document.documentElement.removeAttribute('data-openbitfun-skin-id');
    document.documentElement.removeAttribute('data-color-scheme');
    document.documentElement.removeAttribute('data-contrast');
    document.querySelectorAll('style[data-openbitfun-skin-runtime]').forEach(node => node.remove());
  });

  it('shares the selected package read before appearance, then paints once in the final scheme', async () => {
    const storage = new MemoryVisualSkinStorage();
    await install(storage, 'saved');
    await storage.setSelection('saved');
    const key = vi.spyOn(storage, 'getSelection');
    const get = vi.spyOn(storage, 'get');
    const set = vi.spyOn(storage, 'setSelection');
    const list = vi.spyOn(storage, 'list');
    const runtime = runtimeWith(storage);
    const appearance = deferred<void>();
    const ready = runtime.initialize({ afterAppearance: appearance.promise, deferCatalog: true });
    expect(runtime.initialize()).toBe(ready);
    expect(key).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(get.mock.calls).toEqual([['saved']]);
    expect(runtime.getSnapshot().initialized).toBe(false);
    expect(document.documentElement.hasAttribute('data-openbitfun-skin-id')).toBe(false);
    expect(document.querySelector('style[data-openbitfun-skin-runtime]')).toBeNull();

    document.documentElement.setAttribute('data-color-scheme', 'dark');
    appearance.resolve();
    await ready;
    expect(runtime.initialize()).toBe(ready);
    expect(runtime.getSnapshot()).toMatchObject({ initialized: true, activeSkinId: 'saved', status: 'ready', catalog: [] });
    expect(document.documentElement.getAttribute('data-openbitfun-skin-id')).toBe('saved');
    expect(document.querySelector('style[data-openbitfun-skin-runtime]')?.textContent).toContain('--openbitfun-color-content-primary:#fefefe');
    expect(key).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
    expect(set).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('skips all package I/O on startup without a selection; hydration only publishes diagnostics and catalog entries', async () => {
    const storage = new MemoryVisualSkinStorage();
    await install(storage, 'active');
    await install(storage, 'preview');
    const installed = await storage.list();
    const key = vi.spyOn(storage, 'getSelection');
    const get = vi.spyOn(storage, 'get');
    const set = vi.spyOn(storage, 'setSelection');
    const list = vi.spyOn(storage, 'list');
    const runtime = runtimeWith(storage);
    await runtime.initialize({ afterAppearance: Promise.resolve(), deferCatalog: true });
    expect(get).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({ initialized: true, activeSkinId: null, status: 'ready', catalog: [] });

    expect(set).not.toHaveBeenCalled();
    await runtime.activate('active');
    await runtime.preview('preview');
    const before = runtime.getSnapshot();
    const style = document.querySelector('style[data-openbitfun-skin-runtime]');
    const invalidRecords = [{ key: 'broken', error: 'Invalid record' }];
    list.mockResolvedValueOnce({ ...installed, invalidRecords });
    await runtime.hydrateCatalog();
    expect(runtime.getSnapshot()).toEqual({
      ...before,
      catalog: [expect.objectContaining({ id: 'active' }), expect.objectContaining({ id: 'preview' })],
      invalidRecords,
    });
    expect(document.documentElement.getAttribute('data-openbitfun-skin-id')).toBe('preview');
    expect(document.querySelector('style[data-openbitfun-skin-runtime]')).toBe(style);
    expect(list).toHaveBeenCalledTimes(1);
    expect(key).toHaveBeenCalledTimes(1);
    expect(get.mock.calls).toEqual([['active'], ['preview']]);
    expect(set.mock.calls).toEqual([['active']]);
  });

  it.each(['missing', 'invalid'] as const)('repairs a missing selection but preserves a rejected package: %s', async kind => {
    const storage = new MemoryVisualSkinStorage();
    await storage.setSelection('saved');
    const get = vi.spyOn(storage, 'get');
    if (kind === 'invalid') get.mockRejectedValueOnce(new Error('Invalid package'));
    const set = vi.spyOn(storage, 'setSelection');
    const runtime = runtimeWith(storage);
    await runtime.initialize({ afterAppearance: Promise.resolve(), deferCatalog: true });
    expect(get.mock.calls).toEqual([['saved']]);
    expect(set.mock.calls).toEqual(kind === 'missing' ? [[null]] : []);
    expect(await storage.getSelection()).toBe(kind === 'missing' ? null : 'saved');
    expect(runtime.getSnapshot()).toMatchObject({
      initialized: true, status: kind === 'missing' ? 'ready' : 'degraded', activeSkinId: null,
    });
  });

  it.each(['import', 'remove'] as const)('ignores a catalog scan that finishes after a newer %s', async operation => {
    const storage = new MemoryVisualSkinStorage();
    await install(storage, 'first');
    await install(storage, 'other');
    const runtime = runtimeWith(storage);
    await runtime.initialize({ deferCatalog: true });
    const old = await storage.list();
    const scan = deferred<VisualSkinStorageListing>();
    vi.spyOn(storage, 'list').mockReturnValueOnce(scan.promise);
    const hydrating = runtime.hydrateCatalog();

    if (operation === 'import') await runtime.importPackage(packageBytes('second'));
    else await runtime.remove('first');
    scan.resolve({ ...old, invalidRecords: [{ key: 'stale', error: 'Old diagnostics' }] });
    await hydrating;
    expect(runtime.getSnapshot().catalog.map(entry => entry.id)).toEqual(
      operation === 'import' ? ['first', 'other', 'second'] : ['other'],
    );
    expect(runtime.getSnapshot().invalidRecords).toEqual([]);
    expect(runtime.getSnapshot().activeSkinId).toBe(operation === 'import' ? 'second' : null);
  });

  it('imports and activates a skin without waiting on its own initializer', async () => {
    const runtime = runtimeWith(new MemoryVisualSkinStorage());
    const result = await runtime.importPackage(new TextEncoder().encode(JSON.stringify(packageSource)).buffer);
    expect(result.id).toBe('runtime-skin');
    expect(runtime.getSnapshot().activeSkinId).toBe('runtime-skin');
    expect(runtime.getSnapshot().catalog.map(entry => entry.id)).toContain('runtime-skin');
    expect(document.documentElement.getAttribute('data-openbitfun-skin-id')).toBe('runtime-skin');
    expect(document.querySelector('style[data-openbitfun-skin-runtime]')?.textContent).toContain('--openbitfun-color-content-primary:#101010');
  });

  it('recompiles token values when the host switches color scheme', async () => {
    const runtime = runtimeWith(new MemoryVisualSkinStorage());
    await runtime.importPackage(new TextEncoder().encode(JSON.stringify(packageSource)).buffer);
    document.documentElement.setAttribute('data-color-scheme', 'dark');
    await new Promise<void>(resolve => queueMicrotask(resolve));
    expect(document.querySelector('style[data-openbitfun-skin-runtime]')?.textContent).toContain('--openbitfun-color-content-primary:#fefefe');
  });

  it('deactivates paint and restores the host theme without removing the package', async () => {
    const storage = new MemoryVisualSkinStorage();
    const runtime = runtimeWith(storage);
    document.documentElement.setAttribute('data-color-scheme', 'dark');
    const nativeStyle = document.createElement('style');
    nativeStyle.textContent = ':root { --openbitfun-color-content-primary: #6789ab; }';
    const surface = document.createElement('main');
    surface.setAttribute('data-openbitfun-surface', 'shell');
    document.head.appendChild(nativeStyle);
    document.body.appendChild(surface);
    try {
      await runtime.importPackage(new TextEncoder().encode(JSON.stringify(projectionPackageSource)).buffer);
      expect(surface.hasAttribute('data-openbitfun-skin-artwork')).toBe(true);
      await runtime.deactivate();
      expect(await storage.getSelection()).toBeNull();
      expect(await storage.get('projection-skin')).not.toBeNull();
      expect(runtime.getSnapshot()).toMatchObject({ activeSkinId: null, activeSkin: null, previewSkinId: null, projection: null, status: 'ready' });
      expect(runtime.getSnapshot().catalog.map(entry => entry.id)).toEqual(['projection-skin']);
      expect(document.documentElement.getAttribute('data-color-scheme')).toBe('dark');
      expect(getComputedStyle(document.documentElement).getPropertyValue('--openbitfun-color-content-primary')).toBe('#6789ab');
      expect(document.querySelector('style[data-openbitfun-skin-runtime]')).toBeNull();
      expect(document.querySelector('[data-openbitfun-skin-id], [data-openbitfun-skin-surface], [data-openbitfun-skin-artwork], [data-openbitfun-skin-node], [data-openbitfun-skin-background-source]')).toBeNull();
      await runtime.activate('projection-skin');
      expect(runtime.getSnapshot().activeSkinId).toBe('projection-skin');
    } finally { nativeStyle.remove(); surface.remove(); }
  });

  it('projects named slots, product components, and surfaces through fixed selectors', async () => {
    const runtime = runtimeWith(new MemoryVisualSkinStorage());
    const component = document.createElement('div');
    component.setAttribute('data-openbitfun-component', 'app-layout');
    component.setAttribute('data-openbitfun-state', 'active');
    const surface = document.createElement('div');
    surface.setAttribute('data-openbitfun-surface', 'shell');
    document.body.appendChild(component);
    document.body.appendChild(surface);
    await runtime.importPackage(new TextEncoder().encode(JSON.stringify(projectionPackageSource)).buffer);
    const css = document.querySelector('style[data-openbitfun-skin-runtime]')?.textContent ?? '';
    expect(css).toContain('[data-openbitfun-skin-slot="shell-background"]');
    expect(css).toContain('--openbitfun-skin-slot-shell-background-background-color');
    expect(css).toContain(':is([data-openbitfun-component="app-layout"],[data-openbitfun-product-component="app-layout"],[data-openbitfun-scene="app-layout"])');
    expect(css).toContain('--openbitfun-color-selection-surface:#123456 !important;');
    expect(css).toContain('[data-openbitfun-state~="active"]');
    expect(css).toContain('[data-openbitfun-surface="shell"]');
    expect(surface.getAttribute('data-openbitfun-skin-surface')).toBe('shell');
    expect(css).toContain('background-color:var(--openbitfun-color-surface-canvas) !important;');
    expect(css).toContain('--openbitfun-skin-surface-background-opacity:0.8 !important;');
    expect(css).toContain('--openbitfun-skin-surface-scrim-color:var(--openbitfun-color-surface-canvas) !important;');
    expect(css).toContain('--openbitfun-skin-surface-scrim-opacity:0 !important;');
    expect(css).toContain('--openbitfun-skin-surface-background-position:center top !important;');
    expect(css).not.toMatch(/(?:^|;)opacity:0\.8 !important;/);
    expect(runtime.getSnapshot().projection?.projected).toBeGreaterThan(0);
    expect(runtime.getSnapshot().projection?.entries).toContainEqual(expect.objectContaining({
      path: 'modes.light.slots.shell-background.custom',
      status: 'unsupported',
    }));
    component.remove();
    surface.remove();
  });

  it('falls back to the opposite color scheme when a package supplies one mode', async () => {
    const runtime = runtimeWith(new MemoryVisualSkinStorage());
    document.documentElement.setAttribute('data-color-scheme', 'dark');
    const lightOnly = {
      ...packageSource,
      manifest: { ...packageSource.manifest, id: 'light-only-skin' },
      modes: { light: { tokens: { 'color.content.primary': '#abcdef' } } },
    };
    await runtime.importPackage(new TextEncoder().encode(JSON.stringify(lightOnly)).buffer);
    expect(document.querySelector('style[data-openbitfun-skin-runtime]')?.textContent).toContain('--openbitfun-color-content-primary:#abcdef');
  });

  it('uses an available high-contrast mode when the standard scheme is absent', async () => {
    const runtime = runtimeWith(new MemoryVisualSkinStorage());
    const highContrastOnly = {
      ...packageSource,
      manifest: { ...packageSource.manifest, id: 'high-contrast-only-skin' },
      modes: { highContrastDark: { tokens: { 'color.content.primary': '#fedcba' } } },
    };
    await runtime.importPackage(new TextEncoder().encode(JSON.stringify(highContrastOnly)).buffer);
    expect(document.querySelector('style[data-openbitfun-skin-runtime]')?.textContent).toContain('--openbitfun-color-content-primary:#fedcba');
  });

  it('uses a deterministic fallback when the package mode order is reversed', async () => {
    const runtime = runtimeWith(new MemoryVisualSkinStorage());
    document.documentElement.setAttribute('data-color-scheme', 'dark');
    const reversed = {
      ...packageSource,
      manifest: { ...packageSource.manifest, id: 'reversed-mode-skin' },
      modes: {
        highContrastLight: { tokens: { 'color.content.primary': '#aaaaaa' } },
        light: { tokens: { 'color.content.primary': '#abcdef' } },
      },
    };
    await runtime.importPackage(new TextEncoder().encode(JSON.stringify(reversed)).buffer);
    expect(document.querySelector('style[data-openbitfun-skin-runtime]')?.textContent).toContain('--openbitfun-color-content-primary:#abcdef');
  });

  it('previews a skin without changing the persisted active selection', async () => {
    const runtime = runtimeWith(new MemoryVisualSkinStorage());
    await runtime.importPackage(new TextEncoder().encode(JSON.stringify(packageSource)).buffer);
    await runtime.preview('runtime-skin');
    expect(runtime.getSnapshot().previewSkinId).toBe('runtime-skin');
    expect(runtime.getSnapshot().activeSkinId).toBe('runtime-skin');
    await runtime.cancelPreview();
    expect(runtime.getSnapshot().previewSkinId).toBeNull();
    expect(runtime.getSnapshot().status).toBe('ready');
  });

  it('restores the active skin when a previewed package is removed', async () => {
    const runtime = runtimeWith(new MemoryVisualSkinStorage());
    await runtime.importPackage(new TextEncoder().encode(JSON.stringify(packageSource)).buffer);
    const previewSource = {
      ...packageSource,
      manifest: { ...packageSource.manifest, id: 'preview-only-skin' },
      modes: { light: { tokens: { 'color.content.primary': '#abcdef' } } },
    };
    await runtime.importPackage(new TextEncoder().encode(JSON.stringify(previewSource)).buffer);
    await runtime.activate('runtime-skin');
    await runtime.preview('preview-only-skin');
    await runtime.remove('preview-only-skin');
    expect(runtime.getSnapshot().activeSkinId).toBe('runtime-skin');
    expect(runtime.getSnapshot().previewSkinId).toBeNull();
    expect(document.querySelector('style[data-openbitfun-skin-runtime]')?.textContent).toContain('--openbitfun-color-content-primary:#101010');
  });

  it('cancels a preview after the active package is removed without restoring a stale selection', async () => {
    const storage = new MemoryVisualSkinStorage();
    const runtime = runtimeWith(storage);
    await runtime.importPackage(new TextEncoder().encode(JSON.stringify(packageSource)).buffer);
    await runtime.importPackage(new TextEncoder().encode(JSON.stringify({
      ...packageSource, manifest: { ...packageSource.manifest, id: 'preview-skin' },
    })).buffer);
    await runtime.activate('runtime-skin');
    await runtime.preview('preview-skin');
    await runtime.remove('runtime-skin');
    expect(runtime.getSnapshot()).toMatchObject({
      activeSkinId: null, activeSkin: null, previewSkinId: 'preview-skin', status: 'previewing',
    });
    await runtime.cancelPreview();
    expect(runtime.getSnapshot()).toMatchObject({ activeSkinId: null, previewSkinId: null, status: 'ready' });
    expect(await storage.getSelection()).toBeNull();
    expect(document.documentElement.hasAttribute('data-openbitfun-skin-id')).toBe(false);
    expect(document.querySelector('style[data-openbitfun-skin-runtime]')).toBeNull();
    expect(await storage.get('preview-skin')).not.toBeNull();
  });
});
