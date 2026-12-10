// @vitest-environment node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'vite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  findHeavyStaticEntryDependencies,
  findStaticCycles,
  type ChunkGraphNode,
} from '../build/chunk-graph';
import {
  LAZY_SHARED_CHUNK,
  VENDOR_BASE_UI_CHUNK,
  VENDOR_REACT_CHUNK,
  VENDOR_RUNTIME_CHUNK,
  VENDOR_SHARED_CHUNK,
  VENDOR_SKIN_CHUNK,
  computeChunkAssignments,
  dependencyPath,
  explicitChunkFor,
  isLazyChunk,
  vendorFamilyFor,
  lazyChunkFor,
  type ModuleGraphAccess,
} from '../build/chunk-rules';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const pnpmRoot = path.join(pkgRoot, 'node_modules');
const store = path.join(pkgRoot, 'node_modules/.pnpm');

/** A real id, as Rollup reports it: absolute path inside pnpm's virtual store. */
const storeId = (storeDir: string, file = 'index.mjs'): string =>
  path.join(store, storeDir, 'node_modules', file);
const plainId = (pkgPath: string): string => path.join(pnpmRoot, pkgPath);

describe('chunk rule table', () => {
  it('resolves the innermost node_modules owner', () => {
    expect(dependencyPath('C:/w/src/web-ui-next/src/app/App.tsx')).toBe('');
    expect(dependencyPath(String.raw`C:\w\src\app\App.tsx`)).toBe('');
    expect(dependencyPath(plainId('react/index.js'))).toBe('react/index.js');
    expect(dependencyPath(storeId('react@19.2.0', 'react/index.js'))).toBe('react/index.js');
    expect(dependencyPath(storeId('@base-ui+react@1.9.0', '@base-ui/react/esm/index.js'))).toBe(
      '@base-ui/react/esm/index.js',
    );
    expect(dependencyPath('/virtual/vite/preload-helper.js')).toBe('');
    expect(dependencyPath('\u0000commonjsHelpers.js')).toBe('');
  });

  it.each([
    // theme/skin runtime
    ['colorjs.io/src/index.js', VENDOR_SKIN_CHUNK],
    ['colorjs.io/dist/color.js', VENDOR_SKIN_CHUNK],
    ['postcss/lib/postcss.mjs', VENDOR_SKIN_CHUNK],
    ['postcss/lib/css-syntax-error.js', VENDOR_SKIN_CHUNK],
    // react family
    ['react/index.js', VENDOR_REACT_CHUNK],
    ['react/jsx-runtime.js', VENDOR_REACT_CHUNK],
    ['react-dom/client.js', VENDOR_REACT_CHUNK],
    ['react-dom/server.browser.js', VENDOR_REACT_CHUNK],
    ['scheduler/index.js', VENDOR_REACT_CHUNK],
    // base ui
    ['@base-ui/react/esm/index.js', VENDOR_BASE_UI_CHUNK],
    ['@base-ui/react/esm/dialog/index.js', VENDOR_BASE_UI_CHUNK],
    // everything else in node_modules is left to the closure, not to a family
    ['zustand/index.js', undefined],
    ['clsx/dist/clsx.mjs', undefined],
    ['tailwind-merge/dist/bundle-mjs.mjs', undefined],
    ['i18next/dist/esm/i18next.js', undefined],
    ['zod/v4/index.js', undefined],
    ['nanoid/non-secure/index.js', undefined],
    ['source-map-js/lib/source-map-consumer.js', undefined],
    ['dompurify/dist/purify.es.mjs', undefined],
    // app source and virtual modules never get a manual chunk
    ['C:/w/src/web-ui-next/src/app/App.tsx', undefined],
    ['C:/w/src/web-ui-next/src/ui/markdown/MarkdownRenderer.tsx?used', undefined],
    ['\u0000vite/modulepreload-polyfill.js', undefined],
  ])('maps %s without any importer context', (pkgPath, expected) => {
    expect(explicitChunkFor(plainId(pkgPath))).toBe(expected);
  });

  it('keeps the CommonJS/preload interop helpers out of the entry', () => {
    expect(explicitChunkFor('\u0000commonjsHelpers.js')).toBe(VENDOR_RUNTIME_CHUNK);
    expect(explicitChunkFor('/@fs/w/node_modules/vite/dist/node/chunks/preload-helper.js')).toBe(
      undefined,
    );
    expect(explicitChunkFor('/@id/\u0000vite/preload-helper.js')).toBe(VENDOR_RUNTIME_CHUNK);
  });

  it.each([
    // monaco
    ['monaco-editor/esm/vs/editor/editor.api.js', 'lazy-monaco'],
    ['monaco-editor/min/vs/loader.js', 'lazy-monaco'],
    ['@monaco-editor/loader/lib/es/loader/index.js', 'lazy-monaco'],
    ['@monaco-editor/react/dist/index.mjs', 'lazy-monaco'],
    // xterm
    ['@xterm/xterm/lib/xterm.js', 'lazy-xterm'],
    ['@xterm/addon-fit/lib/addon-fit.js', 'lazy-xterm'],
    ['@xterm/addon-webgl/lib/addon-webgl.js', 'lazy-xterm'],
    ['@xterm/xterm/css/xterm.css', 'lazy-xterm'],
    // mermaid
    ['mermaid/dist/mermaid.core.mjs', 'lazy-mermaid'],
    ['mermaid/dist/chunks/mermaid.core/chunk-ABC.mjs', 'lazy-mermaid'],
    // echarts
    ['echarts/core.js', 'lazy-echarts'],
    ['echarts/charts.js', 'lazy-echarts'],
    ['zrender/lib/zrender.js', 'lazy-echarts'],
    // katex
    ['katex/dist/katex.mjs', 'lazy-katex'],
    ['katex/dist/katex.min.css', 'lazy-katex'],
    // screenshot
    ['modern-screenshot/dist/index.mjs', 'lazy-screenshot'],
    // pdf reader / worker / export
    ['pdfjs-dist/build/pdf.mjs', 'lazy-pdf-reader'],
    ['pdfjs-dist/build/pdf.worker.min.mjs?url', 'lazy-pdf-worker'],
    ['pdfjs-dist/build/pdf.worker.mjs', 'lazy-pdf-worker'],
    ['pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', 'lazy-pdf-worker'],
    ['pdfjs-dist/legacy/build/pdf.mjs', 'lazy-pdf-reader'],
    ['pdfjs-dist/web/pdf_viewer.mjs', 'lazy-pdf-reader'],
    ['pdfjs-dist/cmaps/UniGB-UCS2-H.bcmap', 'lazy-pdf-reader'],
    ['pdfjs-dist/standard_fonts/FoxitSans.pfb', 'lazy-pdf-reader'],
    ['pdf-lib/cjs/index.js', 'lazy-pdf-export'],
    ['pdf-lib/es/index.js', 'lazy-pdf-export'],
    // tiptap / prosemirror
    ['@tiptap/core/dist/index.js', 'lazy-tiptap'],
    ['@tiptap/react/dist/index.js', 'lazy-tiptap'],
    ['@tiptap/starter-kit/dist/index.js', 'lazy-tiptap'],
    ['@tiptap/pm/state/index.ts', 'lazy-tiptap'],
    ['@tiptap/extension-link/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-model/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-view/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-state/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-transform/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-keymap/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-schema-list/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-gapcursor/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-history/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-commands/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-dropcursor/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-inputrules/dist/index.js', 'lazy-tiptap'],
    ['prosemirror-tables/dist/index.js', 'lazy-tiptap'],
    // openui lang core (genui)
    ['@openuidev/lang-core/dist/index.mjs', 'lazy-genui'],
    // shiki engine personalities
    ['shiki/dist/index.mjs', 'lazy-shiki'],
    ['shiki/core.mjs', 'lazy-shiki'],
    ['shiki/engine/javascript.mjs', 'lazy-shiki'],
    ['@shikijs/core/dist/index.mjs', 'lazy-shiki'],
    ['@shikijs/themes/dist/vitesse-dark.mjs', 'lazy-shiki'],
    ['@shikijs/vscode-textmate/dist/index.mjs', 'lazy-shiki'],
    // shiki languages are one chunk each: a single engine does not carry 40 grammars
    ['shiki/dist/langs/rust.mjs', 'shiki-lang-rust'],
    ['shiki/dist/langs/typescript.mjs', 'shiki-lang-typescript'],
    ['shiki/dist/langs/tsx.mjs', 'shiki-lang-tsx'],
    ['shiki/dist/langs/json.mjs', 'shiki-lang-json'],
    ['shiki/dist/langs/yaml.mjs', 'shiki-lang-yaml'],
    ['shiki/dist/langs/bash.mjs', 'shiki-lang-bash'],
    ['shiki/dist/langs/shellscript.mjs', 'shiki-lang-shellscript'],
    ['shiki/dist/langs/python.mjs', 'shiki-lang-python'],
    ['shiki/dist/langs/go.mjs', 'shiki-lang-go'],
    ['shiki/dist/langs/css.mjs', 'shiki-lang-css'],
    ['shiki/dist/langs/html.mjs', 'shiki-lang-html'],
    ['shiki/dist/langs/markdown.mjs', 'shiki-lang-markdown'],
    ['shiki/dist/langs/sql.mjs', 'shiki-lang-sql'],
    ['shiki/dist/langs/diff.mjs', 'shiki-lang-diff'],
    ['@shikijs/langs/dist/jsx.mjs', 'shiki-lang-jsx'],
    // lookalikes must not be swallowed by a prefix rule
    ['monaco-editor-core/index.js', undefined],
    ['monaco-editor.worker/index.js', undefined],
    ['echarts-for-react/lib/index.js', undefined],
    ['katex-html/index.js', undefined],
    ['shiki-thing/index.js', undefined],
    ['pdfjs-dist-legacy/index.js', undefined],
    ['react-markdown/index.js', undefined],
    ['@base-ui-something/react/index.js', undefined],
    ['postcss-loader/index.js', undefined],
  ])('keeps %s in %s', (pkgPath, expected) => {
    expect(explicitChunkFor(plainId(pkgPath))).toBe(expected);
  });

  it('reads heavy packages out of a pnpm store path', () => {
    expect(
      explicitChunkFor(storeId('monaco-editor@0.52.2', 'monaco-editor/esm/vs/editor/editor.api.js')),
    ).toBe('lazy-monaco');
    expect(explicitChunkFor(storeId('@tiptap+core@3.20.4', '@tiptap/core/dist/index.js'))).toBe(
      'lazy-tiptap',
    );
    expect(
      explicitChunkFor(storeId('@shikijs+langs@4.6.1', '@shikijs/langs/dist/rust.mjs')),
    ).toBe('shiki-lang-rust');
  });

  it('keeps the vendor families disjoint from the lazy engines', () => {
    for (const family of [VENDOR_REACT_CHUNK, VENDOR_BASE_UI_CHUNK, VENDOR_SKIN_CHUNK]) {
      expect(isLazyChunk(family)).toBe(false);
    }
    expect(isLazyChunk('lazy-monaco')).toBe(true);
    expect(isLazyChunk('shiki-lang-rust')).toBe(true);
    expect(vendorFamilyFor('react/index.js')).toBe(VENDOR_REACT_CHUNK);
    expect(vendorFamilyFor('clsx/dist/clsx.mjs')).toBeUndefined();
    expect(lazyChunkFor('mermaid/dist/mermaid.core.mjs')).toBe('lazy-mermaid');
  });
});

type Graph = Record<string, { importers?: string[]; dynamicImporters?: string[] }>;

function graphOf(entries: Graph): ModuleGraphAccess {
  return {
    getModuleIds: () => Object.keys(entries),
    getModuleInfo: (id: string) => {
      const entry = entries[id];
      if (!entry) return null;
      return { importers: entry.importers ?? [], dynamicImporters: entry.dynamicImporters ?? [] };
    },
  };
}

describe('chunk assignment closure', () => {
  const appEntry = path.join(pkgRoot, 'src/main.tsx');
  const baseUi = plainId('@base-ui/react/esm/index.js');
  const skin = plainId('postcss/lib/postcss.mjs');
  const sharedHelper = plainId('clsx/dist/clsx.mjs');
  const mermaidModule = plainId('mermaid/dist/mermaid.core.mjs');
  const shikiModule = plainId('shiki/dist/index.mjs');
  const d3 = plainId('d3/index.js');
  const sanitizer = plainId('dompurify/dist/purify.es.mjs');

  it('gives a helper shared by the entry and a vendor family its own eager bucket', () => {
    // The regression: Rollup hoisted clsx into the entry chunk, so vendor-base-ui imported
    // the entry chunk, which is then evaluated last -> "setting 'exports' of undefined".
    const assignments = computeChunkAssignments(
      graphOf({
        [appEntry]: {},
        [baseUi]: { importers: [appEntry] },
        [sharedHelper]: { importers: [appEntry, baseUi] },
      }),
    );
    expect(assignments.get(sharedHelper)).toBe(VENDOR_SHARED_CHUNK);
    expect(assignments.has(appEntry)).toBe(false);
  });

  it('keeps a skin-only helper inside the skin family', () => {
    const assignments = computeChunkAssignments(
      graphOf({
        [appEntry]: {},
        [skin]: { importers: [appEntry] },
        [sharedHelper]: { importers: [skin] },
      }),
    );
    expect(assignments.get(sharedHelper)).toBe(VENDOR_SKIN_CHUNK);
  });

  it('never statically pulls an engine dependency into an eager chunk', () => {
    // d3 is only reachable from mermaid, so it must stay lazy and must not be eager-loaded.
    expect(
      computeChunkAssignments(
        graphOf({
          [appEntry]: {},
          [mermaidModule]: { dynamicImporters: [appEntry] },
          [d3]: { importers: [mermaidModule] },
        }),
      ).get(d3),
    ).toBe('lazy-mermaid');

    // ...but a dependency the app also needs eagerly stays eager, without dragging mermaid in.
    expect(
      computeChunkAssignments(
        graphOf({
          [appEntry]: {},
          [mermaidModule]: { dynamicImporters: [appEntry] },
          [sanitizer]: { importers: [appEntry, mermaidModule] },
        }),
      ).get(sanitizer),
    ).toBe(VENDOR_SHARED_CHUNK);
  });

  it('keeps dependencies shared by two engines in a lazy bucket', () => {
    const assignments = computeChunkAssignments(
      graphOf({
        [appEntry]: {},
        [mermaidModule]: { dynamicImporters: [appEntry] },
        [shikiModule]: { dynamicImporters: [appEntry] },
        [d3]: { importers: [mermaidModule, shikiModule] },
      }),
    );
    expect(assignments.get(d3)).toBe(LAZY_SHARED_CHUNK);
    expect(isLazyChunk(LAZY_SHARED_CHUNK)).toBe(true);
  });

  it('follows a chain of closure decisions to the family that owns it', () => {
    // The shipped failure mode: @floating-ui/core and @floating-ui/dom are not matched by a rule,
    // so an early decision on @floating-ui/utils would see unassigned importers and spill into
    // vendor-shared. Importers must be decided first, transitively.
    const core = plainId('@floating-ui/core/dist/floating-ui.core.mjs');
    const utils = plainId('@floating-ui/utils/dist/floating-ui.utils.mjs');
    const assignments = computeChunkAssignments(
      graphOf({
        [appEntry]: {},
        [baseUi]: { importers: [appEntry] },
        [core]: { importers: [baseUi] },
        [utils]: { importers: [core] },
      }),
    );
    expect(assignments.get(core)).toBe(VENDOR_BASE_UI_CHUNK);
    expect(assignments.get(utils)).toBe(VENDOR_BASE_UI_CHUNK);
  });

  it('keeps a whole lazy dependency chain lazy instead of spilling it eagerly', () => {
    // shiki's oniguruma parser: tokenize -> utils, none of them matched by a rule.
    const tokenize = plainId('oniguruma-parser/dist/tokenizer/tokenize.js');
    const utils = plainId('oniguruma-parser/dist/utils.js');
    const shikiCore = plainId('@shikijs/core/dist/index.mjs');
    const assignments = computeChunkAssignments(
      graphOf({
        [appEntry]: {},
        [shikiCore]: { dynamicImporters: [appEntry] },
        [tokenize]: { importers: [shikiCore] },
        [utils]: { importers: [tokenize] },
      }),
    );
    expect(assignments.get(tokenize)).toBe('lazy-shiki');
    expect(assignments.get(utils)).toBe('lazy-shiki');
  });

  it('chunks the Vite stub for a Node builtin instead of leaving it in the entry', () => {
    // postcss requires `path`; Vite substitutes __vite-browser-external. It has no node_modules
    // path, so an app-source-shaped rule would drop it back into the entry chunk.
    const input = plainId('postcss/lib/input.js');
    const assignments = computeChunkAssignments(
      graphOf({
        [appEntry]: {},
        [skin]: { importers: [appEntry] },
        [input]: { importers: [skin] },
        ['\u0000__vite-browser-external?commonjs-proxy']: { importers: [input] },
        ['__vite-browser-external']: { importers: [input] },
      }),
    );
    expect(assignments.get(input)).toBe(VENDOR_SKIN_CHUNK);
    expect(assignments.get('\u0000__vite-browser-external?commonjs-proxy')).toBe(VENDOR_SKIN_CHUNK);
    expect(assignments.get('__vite-browser-external')).toBe(VENDOR_SKIN_CHUNK);
  });

  it('keeps the CommonJS helpers in the runtime chunk whatever imports them', () => {
    const helper = '\u0000commonjsHelpers.js';
    const assignments = computeChunkAssignments(
      graphOf({ [appEntry]: {}, [helper]: { importers: [appEntry] } }),
    );
    expect(assignments.get(helper)).toBe(VENDOR_RUNTIME_CHUNK);
  });

  it('leaves app-only dependencies on the default allocation', () => {
    const appModule = path.join(pkgRoot, 'src/ui/primitives/Button.tsx');
    const ownHelper = plainId('tailwind-merge/dist/bundle-mjs.mjs');
    const assignments = computeChunkAssignments(
      graphOf({ [appEntry]: {}, [appModule]: { importers: [appEntry] }, [ownHelper]: { importers: [appModule] } }),
    );
    expect(assignments.has(ownHelper)).toBe(false);
  });

  it('treats a dynamic edge as no evaluation-order constraint', () => {
    const dynamicallyUsed = plainId('some-observer/index.js');
    const usedBothWays = plainId('mixed-usage/index.js');
    const assignments = computeChunkAssignments(
      graphOf({
        [appEntry]: {},
        [baseUi]: { importers: [appEntry] },
        [dynamicallyUsed]: { dynamicImporters: [baseUi] },
        [usedBothWays]: { importers: [baseUi], dynamicImporters: [baseUi] },
      }),
    );
    expect(assignments.has(dynamicallyUsed)).toBe(false);
    expect(assignments.get(usedBothWays)).toBe(VENDOR_BASE_UI_CHUNK);
  });

  it('closes circular node_modules imports instead of leaving one side in the entry', () => {
    // Neither side has an explicit rule: this exercises propagation through the SCC.
    const first = plainId('transitive-a/index.js');
    const second = plainId('transitive-b/index.js');
    const assignments = computeChunkAssignments(
      graphOf({
        [appEntry]: {},
        [skin]: { importers: [appEntry] },
        [first]: { importers: [second, skin] },
        [second]: { importers: [first] },
      }),
    );
    expect(assignments.get(first)).toBe(VENDOR_SKIN_CHUNK);
    expect(assignments.get(second)).toBe(VENDOR_SKIN_CHUNK);
  });

  it('leaves no chunked module with an unchunked static dependency', () => {
    const deep = plainId('nanoid/non-secure/index.js');
    const middle = plainId('postcss/lib/previous-map.js');
    const graph = graphOf({
      [appEntry]: {},
      [baseUi]: { importers: [appEntry] },
      [skin]: { importers: [appEntry] },
      [sharedHelper]: { importers: [appEntry, baseUi, skin] },
      [middle]: { importers: [skin, sharedHelper] },
      [deep]: { importers: [middle] },
    });
    const assignments = computeChunkAssignments(graph);
    for (const id of graph.getModuleIds()) {
      for (const importer of graph.getModuleInfo(id)?.importers ?? []) {
        if (assignments.has(importer)) expect(assignments.has(id), `${importer} -> ${id}`).toBe(true);
      }
    }
  });
});

const chunk = (
  fileName: string,
  imports: string[],
  extra: Partial<ChunkGraphNode> = {},
): ChunkGraphNode => ({
  fileName,
  isEntry: false,
  imports,
  dynamicImports: [],
  modules: {},
  ...extra,
});

describe('chunk graph guards', () => {
  it('finds the regression cycle: entry -> vendor-base-ui -> entry', () => {
    const cycles = findStaticCycles([
      chunk('assets/index-entry.js', ['assets/vendor-base-ui.js'], { isEntry: true }),
      chunk('assets/vendor-base-ui.js', ['assets/index-entry.js']),
    ]);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]?.chunks).toEqual(['assets/index-entry.js', 'assets/vendor-base-ui.js']);
    expect(cycles[0]?.path[0]).toBe(cycles[0]?.path.at(-1));
    expect(cycles[0]?.path.length).toBeGreaterThan(2);
  });

  it('finds the whole three-chunk component that broke the default build', () => {
    const cycles = findStaticCycles([
      chunk('assets/index-entry.js', ['assets/vendor-base-ui.js', 'assets/vendor-skin.js'], {
        isEntry: true,
      }),
      chunk('assets/vendor-base-ui.js', ['assets/vendor-react.js', 'assets/index-entry.js']),
      chunk('assets/vendor-skin.js', ['assets/vendor-runtime.js', 'assets/index-entry.js']),
      chunk('assets/vendor-react.js', []),
      chunk('assets/vendor-runtime.js', []),
    ]);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]?.chunks).toHaveLength(3);
  });

  it('accepts a diamond and the normal entry -> scene dynamic edge', () => {
    expect(
      findStaticCycles([
        chunk('assets/index-entry.js', ['assets/vendor-react.js', 'assets/vendor-base-ui.js'], {
          isEntry: true,
        }),
        chunk('assets/vendor-base-ui.js', ['assets/vendor-react.js', 'assets/vendor-shared.js']),
        chunk('assets/vendor-shared.js', ['assets/vendor-react.js']),
        chunk('assets/vendor-react.js', []),
      ]),
    ).toEqual([]);
    expect(
      findStaticCycles([
        chunk('assets/index-entry.js', [], { isEntry: true, dynamicImports: ['assets/chat.js'] }),
        chunk('assets/chat.js', ['assets/index-entry.js']),
      ]),
    ).toEqual([]);
  });

  it('reports a heavy engine that is reached statically from the entry', () => {
    const heavy = (id: string): string | undefined =>
      id.includes('monaco-editor') ? 'lazy-monaco' : undefined;
    const nodes = [
      chunk('assets/index-entry.js', ['assets/chat.js'], { isEntry: true }),
      chunk('assets/chat.js', ['assets/lazy-monaco.js'], {
        modules: { [plainId('monaco-editor/esm/vs/editor/editor.api.js')]: 12 },
      }),
      chunk('assets/lazy-monaco.js', []),
    ];
    const conflicts = findHeavyStaticEntryDependencies(nodes, heavy);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.path).toEqual(['assets/index-entry.js', 'assets/chat.js']);
    expect(conflicts[0]?.chunk).toBe('lazy-monaco');

    // The same engine behind a dynamic import is fine.
    expect(
      findHeavyStaticEntryDependencies(
        [
          chunk('assets/index-entry.js', [], { isEntry: true, dynamicImports: ['assets/lazy-monaco.js'] }),
          chunk('assets/lazy-monaco.js', [], {
            modules: { [plainId('monaco-editor/esm/vs/editor/editor.api.js')]: 12 },
          }),
        ],
        heavy,
      ),
    ).toEqual([]);
  });
});

// Exercise the real production config even in a clean checkout. write:false returns the
// final Rollup outputs without replacing dist/ (which an Electron test may be using).
const engineIntents = [
  ['pdfjs-dist', 'lazy-pdf-reader'],
  ['pdfjs-dist/build/pdf.worker.min.mjs?url', 'lazy-pdf-worker'],
  ['pdf-lib', 'lazy-pdf-export'],
  ['@tiptap/core', 'lazy-tiptap'],
  ['mermaid/dist/mermaid.min.js?raw', 'lazy-mermaid'],
  ['echarts/core', 'lazy-echarts'],
  ['katex', 'lazy-katex'],
  ['shiki/core', 'lazy-shiki'],
] as const;

// Inject only into the in-memory test HTML. The normal app, eager vendors and production
// optimizations remain present, so shared transitive dependencies are exercised as well.
const engineProbe: Plugin = {
  name: 'test-engine-intents',
  transformIndexHtml: {
    order: 'pre',
    handler() {
      const loaders = engineIntents.map(([pkg]) => `() => import(${JSON.stringify(pkg)})`);
      return [{
        tag: 'script',
        attrs: { type: 'module' },
        children: `globalThis.loadEngines = [${loaders.join(',')}];`,
      }];
    },
  },
};

async function buildArtifact(probe = false) {
  const result = await build({
    root: pkgRoot,
    configFile: path.join(pkgRoot, 'vite.config.ts'),
    mode: 'production',
    logLevel: 'error',
    plugins: probe ? [engineProbe] : [],
    build: {
      write: false,
      reportCompressedSize: false,
    },
  });
  if (!('output' in result)) throw new Error('Expected one non-watch renderer output');
  const chunks = result.output.filter(item => item.type === 'chunk').map(item => ({
    name: item.name,
    fileName: item.fileName,
    isEntry: item.isEntry,
    imports: item.imports,
    dynamicImports: item.dynamicImports,
    modules: Object.fromEntries(Object.entries(item.modules).map(([id, mod]) => [id, mod.renderedLength])),
  }));
  expect(chunks.filter(c => c.isEntry)).toHaveLength(1);
  expect(findStaticCycles(chunks)).toEqual([]);
  const heavyFamily = (id: string) => lazyChunkFor(dependencyPath(id));
  expect(findHeavyStaticEntryDependencies(chunks, heavyFamily)).toEqual([]);
  // A cold module in the wrong scene/shared chunk is not an independent engine chunk.
  for (const c of chunks) {
    for (const [id, bytes] of Object.entries(c.modules)) {
      const family = heavyFamily(id);
      if (family && bytes > 0) expect(c.name, id).toBe(family);
    }
  }
  return { chunks, assets: result.output.filter(item => item.type === 'asset') };
}

describe('production chunk artifacts', () => {
  beforeAll(() => { vi.stubEnv('NODE_ENV', 'production'); });
  afterAll(() => { vi.unstubAllEnvs(); });

  it('checks the default HTML entry and its vendors, not a mock graph or a cached dist', async () => {
    const { chunks, assets } = await buildArtifact();
    expect(assets.some(asset => asset.fileName === 'index.html')).toBe(true);
    expect(chunks.map(c => c.name)).toEqual(expect.arrayContaining([
      VENDOR_BASE_UI_CHUNK, VENDOR_SKIN_CHUNK, VENDOR_REACT_CHUNK, 'lazy-shiki',
    ]));
  }, 180_000);

  it('keeps real dynamically imported engines separate even before their scenes are wired', async () => {
    const { chunks, assets } = await buildArtifact(true);
    const entry = chunks.find(c => c.isEntry)!;
    // Each intent must be able to open its own engine, without pulling in the others.
    // Follow static edges through re-export facades; the direct dynamic target need not be
    // the manual chunk itself.
    const byFile = new Map(chunks.map(c => [c.fileName, c]));
    const families = new Set<string>(engineIntents.map(([, name]) => name));
    const opened = entry.dynamicImports.map(file => {
      const seen = new Set<string>();
      const engines = new Set<string>();
      const visit = (target: string) => {
        const c = byFile.get(target);
        if (!c || seen.has(target)) return;
        seen.add(target);
        if (families.has(c.name)) engines.add(c.name);
        c.imports.forEach(visit);
      };
      visit(file);
      return [...engines];
    });
    for (const [, family] of engineIntents) {
      const owner = chunks.find(c => c.name === family);
      expect(opened, family).toContainEqual([family]);
      if (!owner) throw new Error('Missing engine chunk: ' + family);
      expect(Object.entries(owner.modules).some(([id, bytes]) =>
        bytes > 0 && lazyChunkFor(dependencyPath(id)) === family), family).toBe(true);
    }
    expect(assets.some(asset => /\/pdf\.worker\.min-[^/]+\.mjs$/.test(asset.fileName))).toBe(true);
  }, 180_000);
});
