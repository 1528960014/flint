import { getControllerStorage } from '@/core/modules/moduleRegistry';
import type { FlintPluginDeclaration } from '@/core/modules/panelSpec';
import { createModuleLoader } from '@/shared/utils/moduleLoader';
import { moduleRegistry, type FlintPluginModule } from '../modules';

const catalogKey = 'flint:plugin-declarations:v1';
const maxDeclarations = 16;
const sources = new Map<string, string>();
const storage = getControllerStorage();

type Parser = typeof import('@/core/modules/panelSpec').parseFlintPluginDeclaration;
let parser: Parser | undefined;
const loadParser = createModuleLoader(async () => {
  const { parseFlintPluginDeclaration } = await import('@/core/modules/panelSpec');
  parser = parseFlintPluginDeclaration;
  return parser;
});

function register(declaration: FlintPluginDeclaration) {
  const { pluginId, panel, placement } = declaration;
  const definition: FlintPluginModule = { kind: 'plugin', source: 'local', id: pluginId,
    label: panel.title, icon: 'extension', placement, defaultEnabled: false, panel };
  moduleRegistry.register(definition);
}

export let localPluginCatalogReadable = false;

async function restoreCatalog(): Promise<void> {
  try {
    const raw = storage?.getItem(catalogKey);
    const entries: unknown = raw == null ? [] : JSON.parse(raw);
    if (!Array.isArray(entries) || entries.length > maxDeclarations) return;
    if (entries.length) {
      if (!entries.every((entry): entry is string => typeof entry === 'string')) return;
      const parse = await loadParser();
      const ids = new Set(moduleRegistry.getSnapshot().map(entry => entry.definition.id));
      // Validate the entire catalog before publishing even one module.
      const parsed = entries.map(source => {
        const declaration = parse(source);
        if (ids.has(declaration.pluginId)) throw new Error('Duplicate plugin ID');
        ids.add(declaration.pluginId);
        return { source, declaration };
      });
      for (const { source, declaration } of parsed) {
        register(declaration);
        sources.set(declaration.pluginId, source);
      }
    }
    localPluginCatalogReadable = true;
  } catch {
    // Never overwrite an unreadable catalog, including after a failed import.
  }
}

const catalogReady = restoreCatalog();

/** The settings form consumes install results synchronously. Prepare its parser
 * only on the installer route (or above for a non-empty saved catalog). */
export async function prepareLocalPluginInstaller(): Promise<void> {
  await Promise.all([catalogReady, loadParser()]);
}

export function installLocalPlugin(source: string): 'invalid' | 'duplicate' | 'limit' | 'storage' | 'ok' {
  if (!localPluginCatalogReadable || !parser || !storage) return 'storage';
  let declaration: FlintPluginDeclaration;
  try { declaration = parser(source); }
  catch { return 'invalid'; }
  if (moduleRegistry.getSnapshot().some(entry => entry.definition.id === declaration.pluginId)) return 'duplicate';
  if (sources.size >= maxDeclarations) return 'limit';
  try { storage.setItem(catalogKey, JSON.stringify([...sources.values(), source])); }
  catch { return 'storage'; }
  sources.set(declaration.pluginId, source);
  register(declaration);
  return 'ok';
}
