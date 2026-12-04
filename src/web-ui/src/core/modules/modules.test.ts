import { describe, expect, it } from 'vitest';
import { createFlintModuleRegistry, MODULE_PREFERENCES_KEY, type FlintModuleDefinition } from './moduleRegistry';
import { FlintPluginStorage, type FlintPluginJson } from './pluginStorage';
import { panelFormValues, parseFlintPluginDeclaration, validateFlintPanelSpec, type FlintDeclarativePanelSpec } from './panelSpec';

function memoryStorage() {
  const records = new Map<string, string>();
  return { getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => { records.set(key, value); },
    removeItem: (key: string) => { records.delete(key); } };
}

const optional: FlintModuleDefinition = { id: 'plugin.sample', label: 'Sample', icon: 'extension', placement: 'drawer', defaultEnabled: false };
const required: FlintModuleDefinition = { ...optional, id: 'builtin.sample', required: true };

describe('Flint module registry', () => {
  it('restores an explicit choice after unregistering and restarting', () => {
    const storage = memoryStorage();
    const registry = createFlintModuleRegistry([], storage);
    const unregister = registry.register(optional);
    const snapshots: boolean[] = [];
    const unsubscribe = registry.subscribe(() => snapshots.push(registry.isEnabled(optional.id)));
    expect(registry.setEnabled(optional.id, true)).toBe('ok');
    unregister();
    expect(snapshots).toEqual([true, false]);
    unsubscribe();
    const reopened = createFlintModuleRegistry([optional], storage);
    expect(reopened.isEnabled(optional.id)).toBe(true);
    reopened.setEnabled(optional.id, false);
    expect(JSON.parse(storage.getItem(MODULE_PREFERENCES_KEY)!)).toEqual({});
  });

  it('protects required modules even when old stored preferences or a disposer try to disable them', () => {
    const storage = memoryStorage();
    storage.setItem(MODULE_PREFERENCES_KEY, JSON.stringify({ [required.id]: false }));
    const registry = createFlintModuleRegistry([], storage);
    const unregister = registry.register(required);
    unregister();
    expect(registry.setEnabled(required.id, false)).toBe('protected');
    expect(registry.isEnabled(required.id)).toBe(true);
  });

  it('rejects duplicate identities and leaves an active registration intact', () => {
    const registry = createFlintModuleRegistry([optional], memoryStorage());
    expect(() => registry.register({ ...optional, defaultEnabled: true })).toThrow();
    expect(registry.isEnabled(optional.id)).toBe(false);
    expect(registry.setEnabled('plugin.missing', true)).toBe('unknown');
  });

  it('retains unreadable data instead of claiming a toggle was saved', () => {
    const storage = memoryStorage();
    storage.setItem(MODULE_PREFERENCES_KEY, '{broken');
    const registry = createFlintModuleRegistry([optional], storage);
    expect(registry.setEnabled(optional.id, true)).toBe('storage-error');
    expect(registry.isEnabled(optional.id)).toBe(false);
    expect(storage.getItem(MODULE_PREFERENCES_KEY)).toBe('{broken');
  });
});

describe('Flint plugin storage', () => {
  it('reopens, exports and clears only its own namespace', () => {
    const storage = memoryStorage();
    storage.setItem('app-settings', 'unchanged');
    const first = new FlintPluginStorage('plugin.first', storage);
    const second = new FlintPluginStorage('plugin.second', storage);
    first.set('state', { notes: ['a', true, null] });
    second.set('state', 'b');
    const reopened = new FlintPluginStorage('plugin.first', storage);
    expect(JSON.parse(reopened.export())).toEqual({ state: { notes: ['a', true, null] } });
    reopened.clear();
    expect(first.get('state')).toBeUndefined();
    expect(second.get('state')).toBe('b');
    expect(storage.getItem('app-settings')).toBe('unchanged');
  });

  it('enforces a UTF-8 byte quota without overwriting prior data', () => {
    const plugin = new FlintPluginStorage('plugin.sample', memoryStorage(), 13);
    plugin.set('note', 'é');
    expect(plugin.inspect().usedBytes).toBe(13);
    expect(() => plugin.set('note', 'éé')).toThrow(expect.objectContaining({ reason: 'quota' }));
    expect(plugin.get('note')).toBe('é');
    expect(() => plugin.set('note', new Date() as unknown as FlintPluginJson)).toThrow(expect.objectContaining({ reason: 'invalid' }));
    expect(plugin.get('note')).toBe('é');
  });
});

const spec: FlintDeclarativePanelSpec = { version: 1, title: 'Example', blocks: [
  { type: 'text', id: 'note', label: 'Note', initial: 'Draft' },
  { type: 'toggle', id: 'ready', label: 'Ready', initial: true },
  { type: 'action', id: 'check', label: 'Check', effect: 'dispatch' },
] };

describe('Flint panel schema', () => {
  it('validates a versioned JSON declaration before registration', () => {
    expect(parseFlintPluginDeclaration(JSON.stringify({ pluginId: 'plugin.valid', panel: spec })))
      .toEqual({ pluginId: 'plugin.valid', placement: 'workbench-tab', panel: spec });
    expect(() => parseFlintPluginDeclaration(JSON.stringify({ pluginId: 'builtin.settings', panel: spec }))).toThrow();
    expect(() => parseFlintPluginDeclaration(' '.repeat(65_537))).toThrow(/byte limit/);
  });

  it.each([
    { ...spec, version: 2 },
    { ...spec, blocks: [{ type: 'unknown', value: 'x' }] },
    { ...spec, blocks: [{ ...spec.blocks[2], effect: 'open-url' }] },
    { ...spec, blocks: [{ ...spec.blocks[0], style: {} }] },
    { ...spec, blocks: [...spec.blocks, { ...spec.blocks[2], id: 'note' }] },
    { ...spec, blocks: [{ type: 'table', columns: ['A', 'B'], rows: [['one']] }] },
  ])('rejects incompatible or ambiguous declarations: %j', candidate => {
    expect(validateFlintPanelSpec(candidate).success).toBe(false);
  });

  it('restores only declared fields of the expected type', () => {
    expect(panelFormValues(spec, { note: 'Saved', ready: 'false', removed: true })).toEqual({ note: 'Saved', ready: true });
  });
});
