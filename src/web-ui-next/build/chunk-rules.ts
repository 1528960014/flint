/**
 * Chunk-assignment rules for the renderer build. Pure: no Vite, no fs, no Rollup import, so the
 * rule table and the closure algorithm can be unit-tested without running a build.
 *
 * Two layers:
 *  1. `explicitChunkFor` — heavy engines get one lazy chunk each, UI runtimes keep their family.
 *  2. `computeChunkAssignments` — closure over the module graph: every static dependency of a
 *     chunked module is chunked too. Without this, Rollup hoists the shared dependency into the
 *     common ancestor (the entry chunk) and the vendor chunk ends up importing the entry, i.e.
 *     entry -> vendor -> entry, which breaks ESM/CJS evaluation order and leaves a white screen.
 */

import { stronglyConnectedComponents } from './chunk-graph';

export const VENDOR_RUNTIME_CHUNK = 'vendor-runtime';
export const VENDOR_REACT_CHUNK = 'vendor-react';
export const VENDOR_BASE_UI_CHUNK = 'vendor-base-ui';
export const VENDOR_SKIN_CHUNK = 'vendor-skin';
export const VENDOR_SHARED_CHUNK = 'vendor-shared';
export const LAZY_SHARED_CHUNK = 'lazy-shared';
export const SHIKI_LANG_PREFIX = 'shiki-lang-';
export const LAZY_CHUNK_PREFIX = 'lazy-';

// In pnpm's virtual store the *innermost* node_modules owns the file, not the package or peer
// versions encoded in its .pnpm directory name.
export function dependencyPath(id: string): string {
  const normalized = id.replaceAll('\\', '/');
  const marker = '/node_modules/';
  const index = normalized.lastIndexOf(marker);
  return index < 0 ? '' : normalized.slice(index + marker.length);
}

/** The stub Vite substitutes for a Node builtin (postcss requires `path`). No \u0000 prefix. */
const VITE_BROWSER_EXTERNAL = '__vite-browser-external';

/**
 * Vite's own virtual modules — `__vite-browser-external`, `?commonjs-proxy` facades,
 * `\u0000commonjsHelpers`, `\u0000vite/preload-helper`. They have no node_modules path, but
 * node_modules code imports them, so they must follow the closure like a package module.
 */
export function isVirtualModule(id: string): boolean {
  return id.startsWith('\u0000') || id.startsWith(VITE_BROWSER_EXTERNAL);
}

export const HEAVY_CHUNK_MATCHERS: ReadonlyArray<{ chunk: string; test: RegExp }> = [
  { chunk: 'lazy-monaco', test: /^(?:monaco-editor|@monaco-editor)\// },
  { chunk: 'lazy-xterm', test: /^@xterm\// },
  { chunk: 'lazy-mermaid', test: /^mermaid\// },
  { chunk: 'lazy-echarts', test: /^(?:echarts|zrender)\// },
  // A Vite ?url worker stays a separate asset; don't co-locate its JS facade with the reader.
  {
    chunk: 'lazy-pdf-worker',
    test: /^pdfjs-dist\/(?:legacy\/)?build\/pdf\.worker(?:\.min)?\.m?js(?:[?#]|$)/,
  },
  { chunk: 'lazy-pdf-reader', test: /^pdfjs-dist\// },
  { chunk: 'lazy-pdf-export', test: /^pdf-lib\// },
  { chunk: 'lazy-tiptap', test: /^(?:@tiptap|prosemirror-[^/]+)\// },
  { chunk: 'lazy-genui', test: /^@openuidev\/lang-core\// },
  { chunk: 'lazy-katex', test: /^katex\// },
  { chunk: 'lazy-screenshot', test: /^modern-screenshot\// },
  { chunk: 'lazy-shiki', test: /^(?:shiki|@shikijs)\// },
];

export function lazyChunkFor(pkgPath: string): string | undefined {
  const lang = pkgPath.match(/^(?:@shikijs\/langs\/dist|shiki\/dist\/langs)\/([^/]+)\.mjs$/)?.[1];
  if (lang) return `${SHIKI_LANG_PREFIX}${lang}`;
  return HEAVY_CHUNK_MATCHERS.find(({ test }) => test.test(pkgPath))?.chunk;
}

export function vendorFamilyFor(pkgPath: string): string | undefined {
  if (/^(?:react|react-dom|scheduler)\//.test(pkgPath)) return VENDOR_REACT_CHUNK;
  if (/^@base-ui\//.test(pkgPath)) return VENDOR_BASE_UI_CHUNK;
  if (/^(?:postcss|colorjs\.io)\//.test(pkgPath)) return VENDOR_SKIN_CHUNK;
  return undefined;
}

/** Rules that hold regardless of who imports the module. */
export function explicitChunkFor(id: string): string | undefined {
  if (id.includes('vite/preload-helper') || id.includes('commonjsHelpers')) return VENDOR_RUNTIME_CHUNK;
  const pkgPath = dependencyPath(id);
  if (pkgPath === '') return undefined;
  return lazyChunkFor(pkgPath) ?? vendorFamilyFor(pkgPath);
}

export function isLazyChunk(chunk: string): boolean {
  return chunk.startsWith(LAZY_CHUNK_PREFIX) || chunk.startsWith(SHIKI_LANG_PREFIX);
}

export interface ModuleGraphAccess {
  getModuleIds(): Iterable<string>;
  getModuleInfo(id: string): { readonly importers: readonly string[] } | null;
}

function decideChunk(
  externalImporters: readonly string[],
  assignments: ReadonlyMap<string, string>,
): string | undefined {
  const eagerFamilies = new Set<string>();
  const lazyFamilies = new Set<string>();
  let appImporter = false;
  for (const importer of externalImporters) {
    const group = assignments.get(importer);
    if (group === undefined) {
      // App source is eager unless we know better: never hide an eagerly needed module in a
      // lazy chunk.
      appImporter = true;
    } else if (isLazyChunk(group)) {
      lazyFamilies.add(group);
    } else {
      eagerFamilies.add(group);
    }
  }
  if (eagerFamilies.size === 0 && lazyFamilies.size === 0) return undefined;
  if (eagerFamilies.size === 0 && !appImporter) {
    // Reachable only from lazy engines: stay lazy, the engine keeps its own weight.
    return lazyFamilies.size === 1 ? [...lazyFamilies][0] : LAZY_SHARED_CHUNK;
  }
  // Reachable eagerly too: one deterministic eager bucket, so families only ever point into it
  // and never at each other.
  if (!appImporter && lazyFamilies.size === 0 && eagerFamilies.size === 1) return [...eagerFamilies][0];
  return VENDOR_SHARED_CHUNK;
}

export function computeChunkAssignments(graph: ModuleGraphAccess): Map<string, string> {
  const assignments = new Map<string, string>();
  const importersOf = new Map<string, readonly string[]>();

  for (const id of graph.getModuleIds()) {
    const explicit = explicitChunkFor(id);
    if (explicit !== undefined) {
      assignments.set(id, explicit);
      continue;
    }
    // App source and CSS stay with Rollup's default allocation; Vite virtual modules are shared
    // implementation glue (the __vite-browser-external stub for `path`, ?commonjs-* facades) and
    // follow the closure like a package module.
    if (dependencyPath(id) === '' && !isVirtualModule(id)) continue;
    // Rollup lists static and dynamic importers separately. If the same importer uses both
    // forms, its static edge still constrains evaluation order.
    importersOf.set(id, graph.getModuleInfo(id)?.importers ?? []);
  }

  const candidates = new Set(importersOf.keys());
  // Nodes import their dependencies, so a module's decision needs its importers' decisions. Tarjan
  // emits components with the importers first, which is exactly the order required; a circular
  // node_modules pair stays in one component, so both sides land in the same chunk.
  const components = stronglyConnectedComponents([...candidates], id =>
    (importersOf.get(id) ?? []).filter(importer => candidates.has(importer)),
  );
  for (const component of components) {
    const members = new Set(component);
    const externalImporters: string[] = [];
    for (const id of component) {
      for (const importer of importersOf.get(id) ?? []) {
        if (!members.has(importer)) externalImporters.push(importer);
      }
    }
    const decided = decideChunk(externalImporters, assignments);
    if (decided === undefined) continue;
    for (const id of component) assignments.set(id, decided);
  }
  return assignments;
}

/**
 * `manualChunks` is called per module while chunks are generated, so the module graph is already
 * complete: build the whole assignment map on the first call and answer from it afterwards.
 * `reset()` drops the memo so a watch rebuild sees the edited module graph.
 */
export interface ChunkAssigner {
  (id: string, graph: ModuleGraphAccess): string | undefined;
  reset(): void;
}

export function createChunkAssigner(): ChunkAssigner {
  let assignments: Map<string, string> | undefined;
  const assigner = (id: string, graph: ModuleGraphAccess): string | undefined => {
    assignments ??= computeChunkAssignments(graph);
    return assignments.get(id);
  };
  return Object.assign(assigner, {
    reset(): void {
      assignments = undefined;
    },
  });
}
