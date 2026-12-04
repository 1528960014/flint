import { getControllerStorage } from '@/core/modules/moduleRegistry';
import { parseFlintPluginDeclaration, type FlintPluginDeclaration } from '@/core/modules/panelSpec';
import { moduleRegistry, type FlintPluginModule } from '../modules';

const catalogKey = 'flint:plugin-declarations:v1';
const maxDeclarations = 16;
const sources = new Map<string, string>();
const storage = getControllerStorage();

function register(declaration: FlintPluginDeclaration) {
  const { pluginId, panel, placement } = declaration;
  const definition: FlintPluginModule = { kind: 'plugin', source: 'local', id: pluginId,
    label: panel.title, icon: 'extension', placement, defaultEnabled: false, panel };
  moduleRegistry.register(definition);
}

function restoreCatalog(): boolean {
  try {
    const raw = storage?.getItem(catalogKey);
    if (!raw) return true;
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries) || entries.length > maxDeclarations) return false;
    const parsed = entries.map((source: unknown) => {
      if (typeof source !== 'string') throw new Error('Invalid declaration catalog');
      return { source, declaration: parseFlintPluginDeclaration(source) };
    });
    const ids = new Set(moduleRegistry.getSnapshot().map(entry => entry.definition.id));
    for (const { declaration } of parsed) {
      if (ids.has(declaration.pluginId)) return false;
      ids.add(declaration.pluginId);
    }
    for (const { source, declaration } of parsed) {
      register(declaration);
      sources.set(declaration.pluginId, source);
    }
    return true;
  } catch { return false; }
}

export const localPluginCatalogReadable = restoreCatalog();

export function installLocalPlugin(source: string): 'invalid' | 'duplicate' | 'limit' | 'storage' | 'ok' {
  let declaration: FlintPluginDeclaration;
  try { declaration = parseFlintPluginDeclaration(source); }
  catch { return 'invalid'; }
  if (moduleRegistry.getSnapshot().some(entry => entry.definition.id === declaration.pluginId)) return 'duplicate';
  if (sources.size >= maxDeclarations) return 'limit';
  if (!localPluginCatalogReadable || !storage) return 'storage';
  try { storage.setItem(catalogKey, JSON.stringify([...sources.values(), source])); }
  catch { return 'storage'; }
  sources.set(declaration.pluginId, source);
  register(declaration);
  return 'ok';
}
