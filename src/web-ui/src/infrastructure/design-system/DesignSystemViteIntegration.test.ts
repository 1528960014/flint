import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import viteConfig, {
  createDesignSystemSourceAliases,
  createDevServerResponseHeaders,
  resolveManualChunk,
  resolveModulePreloadDependencies,
} from '../../../vite.config';
import type { SourceWatchPlugin } from '../../../../../design-system/tooling/vite/watch-source.mjs';

describe('design-system Vite integration', () => {
  it('resolves UI package entry points to source only while serving for HMR', () => {
    const serveAliases = createDesignSystemSourceAliases('serve');

    expect(serveAliases).toHaveLength(5);
    expect(serveAliases.map(alias => String(alias.find))).toEqual([
      '/^@openbitfun\\/ui\\/brand$/',
      '/^@openbitfun\\/ui\\/flow-chat$/',
      '/^@openbitfun\\/ui\\/registry$/',
      '/^@openbitfun\\/ui\\/styles\\.css$/',
      '/^@openbitfun\\/ui$/',
    ]);
    expect(path.normalize(serveAliases[1].replacement)).toContain(
      path.normalize('design-system/packages/ui/src/flow-chat.ts'),
    );
    expect(path.normalize(serveAliases[4].replacement)).toContain(
      path.normalize('design-system/packages/ui/src/index.ts'),
    );
    expect(createDesignSystemSourceAliases('build')).toEqual([]);
  });

  it('uses relative base path for desktop builds and root base path for dev and web builds', () => {
    expect(viteConfig({ command: 'build', mode: 'desktop' }).base).toBe('./');
    expect(viteConfig({ command: 'build', mode: 'production' }).base).toBe('./');
    expect(viteConfig({ command: 'serve', mode: 'development' }).base).toBe('/');
    expect(viteConfig({ command: 'build', mode: 'web' }).base).toBe('/');
  });

  it('prevents persistent module caching in desktop development webviews', () => {
    expect(createDevServerResponseHeaders()).toEqual({
      'Cache-Control': 'no-store',
    });
  });

  it('watches aliased UI assets outside the application root during development', () => {
    const config = viteConfig({ command: 'serve', mode: 'development' });
    const watcher = config.plugins?.flat(Infinity).find(
      plugin => plugin && typeof plugin === 'object'
        && 'name' in plugin && plugin.name === 'openbitfun:watch-ui-source',
    ) as SourceWatchPlugin | undefined;

    expect(watcher).toBeDefined();
    expect(watcher?.apply).toBe('serve');
    const watched: string[] = [];
    watcher?.configureServer({ watcher: { add: directory => watched.push(directory) } });
    expect(watched).toEqual([
      path.dirname(createDesignSystemSourceAliases('serve')[4].replacement),
    ]);
  });

  it('registers the layer contract before product modules can load component CSS', () => {
    const mainSource = readFileSync(
      path.resolve(__dirname, '../../main.tsx'),
      'utf8',
    );
    const indexHtml = readFileSync(
      path.resolve(__dirname, '../../../index.html'),
      'utf8',
    );
    const themeEntry = readFileSync(
      path.resolve(__dirname, '../../design-system-theme.css'),
      'utf8',
    );
    const globalStyles = readFileSync(
      path.resolve(__dirname, '../../app/styles/global.scss'),
      'utf8',
    );
    const appLayoutStyles = readFileSync(
      path.resolve(__dirname, '../../app/layout/AppLayout.scss'),
      'utf8',
    );
    const layerContract = readFileSync(
      path.resolve(
        __dirname,
        '../../../../../design-system/packages/ui/src/styles/layers.css',
      ),
      'utf8',
    );

    const layerPreludeIndex = mainSource.indexOf(
      'import "@openbitfun/ui/styles.css"',
    );
    const productGraphImports = [
      'import AppErrorBoundary from "./app/components/AppErrorBoundary"',
      "import('./app/startup/MainApplicationRoot')",
    ];

    expect(themeEntry).toContain('@import "@openbitfun/theme-openbitfun/default.css";');
    expect(mainSource).not.toContain('import "@openbitfun/theme-openbitfun/default.css"');
    expect(layerPreludeIndex).toBeGreaterThanOrEqual(0);
    for (const productImport of productGraphImports) {
      expect(mainSource.indexOf(productImport)).toBeGreaterThan(layerPreludeIndex);
    }

    const bootstrapLayerOrder =
      '@layer openbitfun.tokens.system, openbitfun.tokens.theme, openbitfun.reset, openbitfun.base, openbitfun.components, openbitfun.overrides;';
    const bootstrapLayerOrderIndex = indexHtml.indexOf(bootstrapLayerOrder);
    const bootstrapResetIndex = indexHtml.indexOf('@layer openbitfun.reset {');
    const moduleEntryIndex = indexHtml.indexOf(
      '<script type="module" src="/src/main.tsx"></script>',
    );
    const themeEntryIndex = indexHtml.indexOf(
      '<link rel="stylesheet" href="/src/design-system-theme.css" />',
    );

    expect(bootstrapLayerOrderIndex).toBeGreaterThanOrEqual(0);
    expect(bootstrapResetIndex).toBeGreaterThan(bootstrapLayerOrderIndex);
    expect(themeEntryIndex).toBeGreaterThanOrEqual(0);
    expect(themeEntryIndex).toBeLessThan(moduleEntryIndex);
    expect(moduleEntryIndex).toBeGreaterThan(bootstrapResetIndex);
    expect(indexHtml).toMatch(
      /@layer openbitfun\.reset\s*\{[\s\S]*?\*\s*,\s*\*::before\s*,\s*\*::after\s*\{[\s\S]*?padding:\s*0;/,
    );
    expect(globalStyles).not.toMatch(
      /\*\s*,\s*\*::before\s*,\s*\*::after\s*\{[\s\S]*?padding:\s*0;/,
    );
    expect(globalStyles).toMatch(
      /@layer\s+openbitfun\.base\s*\{[\s\S]*?:focus-visible\s*\{/,
    );
    expect(appLayoutStyles).not.toMatch(/^\s*\*:focus-visible\s*\{/m);
    expect(layerContract).toMatch(
      /@layer\s+openbitfun\.tokens\.system,\s*openbitfun\.tokens\.theme,\s*openbitfun\.reset,\s*openbitfun\.base,\s*openbitfun\.components,\s*openbitfun\.overrides\s*;/,
    );
  });

  it('isolates leaf vendor chunks without pulling lazy ecosystems into the entry bundle', () => {
    expect(resolveManualChunk('/repo/node_modules/.pnpm/lucide-react@0.560.0/node_modules/lucide-react/dist/esm/icons/plus.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/node_modules/.pnpm/lucide-react@0.560.0/node_modules/lucide-react/dist/esm/dynamicIconImports.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/node_modules/.pnpm/@tauri-apps+api@2.10.1/node_modules/@tauri-apps/api/window.js')).toBe('vendor-tauri');
    expect(resolveManualChunk('/repo/node_modules/.pnpm/colorjs.io@0.7.1/node_modules/colorjs.io/dist/color.js')).toBe('vendor-skin-tools');
    expect(resolveManualChunk('/repo/node_modules/.pnpm/postcss@8.5.6/node_modules/postcss/lib/parse.js')).toBe('vendor-skin-tools');
    expect(resolveManualChunk('/repo/node_modules/.pnpm/react-dom@18.3.1/node_modules/react-dom/cjs/react-dom.production.min.js')).toBe('vendor-react');
    expect(resolveManualChunk('/repo/node_modules/.pnpm/react-dom@18.3.1/node_modules/react-dom/cjs/react-dom-server.browser.production.min.js')).toBe('vendor-react-server');
    expect(resolveManualChunk('/repo/src/web-ui/src/app/App.tsx')).toBeUndefined();

    // Design-system tokens & theme across POSIX, Windows, and node_modules/@openbitfun paths
    expect(resolveManualChunk('/repo/design-system/packages/design-tokens/dist/index.js')).toBe('vendor-design-tokens');
    expect(resolveManualChunk('C:\\repo\\design-system\\packages\\theme-openbitfun\\dist\\index.js')).toBe('vendor-design-tokens');
    expect(resolveManualChunk('C:\\repo\\node_modules\\@openbitfun\\design-tokens\\dist\\index.js')).toBe('vendor-design-tokens');
    expect(resolveManualChunk('/repo/node_modules/@openbitfun/theme-openbitfun/dist/index.js')).toBe('vendor-design-tokens');
    expect(resolveManualChunk('/repo/design-system/packages/design-tokens/dist/tokens.css')).toBeUndefined();

    // Design-system core UI includes core entry & Spinner, excludes secondary entries and non-core brand/flow-chat chunks
    expect(resolveManualChunk('/repo/design-system/packages/ui/dist/index.js')).toBe('vendor-design-ui');
    expect(resolveManualChunk('C:\\repo\\design-system\\packages\\ui\\dist\\Spinner-Cp2iJJtt.js')).toBe('vendor-design-ui');
    expect(resolveManualChunk('C:\\repo\\node_modules\\@openbitfun\\ui\\dist\\index.js')).toBe('vendor-design-ui');
    expect(resolveManualChunk('/repo/design-system/packages/ui/dist/SubagentHatch-BtiUf6ht.js')).toBeUndefined();
    expect(resolveManualChunk('C:\\repo\\node_modules\\@openbitfun\\ui\\dist\\SubagentHatch-BtiUf6ht.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/design-system/packages/ui/dist/VoiceParticleLogo-Cp5gxYTG.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/design-system/packages/ui/dist/brandPlayback-DCdQDyFN.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/design-system/packages/ui/dist/flow-chat.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/design-system/packages/ui/dist/brand.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/design-system/packages/ui/dist/mobile.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/design-system/packages/ui/dist/registry.js')).toBeUndefined();
    expect(resolveManualChunk('/repo/design-system/packages/ui/dist/styles.css')).toBeUndefined();

    // Raw HTML parser ecosystem stays isolated from lightweight hast-util-sanitize
    expect(resolveManualChunk('/repo/node_modules/.pnpm/parse5@7.2.1/node_modules/parse5/dist/index.js')).toBe('vendor-markdown-html');
    expect(resolveManualChunk('C:\\repo\\node_modules\\.pnpm\\rehype-raw@7.0.0\\node_modules\\rehype-raw\\lib\\index.js')).toBe('vendor-markdown-html');
    expect(resolveManualChunk('/repo/node_modules/.pnpm/hast-util-raw@9.1.0/node_modules/hast-util-raw/lib/index.js')).toBe('vendor-markdown-html');
    expect(resolveManualChunk('/repo/node_modules/.pnpm/hast-util-sanitize@5.0.2/node_modules/hast-util-sanitize/lib/index.js')).toBeUndefined();

    // Heavy lazy ecosystems
    expect(resolveManualChunk('/repo/node_modules/.pnpm/katex@0.16.11/node_modules/katex/dist/katex.mjs')).toBe('vendor-katex');
    expect(resolveManualChunk('/repo/node_modules/.pnpm/pdfjs-dist@4.8.69/node_modules/pdfjs-dist/build/pdf.mjs')).toBe('vendor-pdfjs');
    expect(resolveManualChunk('/repo/node_modules/.pnpm/@tiptap+core@2.10.0/node_modules/@tiptap/core/dist/index.js')).toBe('vendor-tiptap');
    expect(resolveManualChunk('/repo/node_modules/.pnpm/@xterm+xterm@5.5.0/node_modules/@xterm/xterm/lib/xterm.js')).toBe('vendor-xterm');
    expect(resolveManualChunk('/repo/node_modules/.pnpm/stream-markdown-parser@1.2.16/node_modules/stream-markdown-parser/dist/index.js')).toBe('vendor-markdown-stream');
  });

  it('filters only heavy on-demand JS chunks from HTML modulepreload while preserving CSS and JS host deps', () => {
    const deps = [
      'assets/index-abc.js',
      'assets/vendor-react-123.js',
      'assets/vendor-design-ui-456.js',
      'assets/vendor-katex-789.css',
      'assets/vendor-katex-789.js',
      'assets/vendor-markdown-html-111.js',
      'assets/vendor-markdown-stream-222.js',
      'assets/vendor-xterm-333.js',
      'assets/vendor-pdfjs-444.js',
      'assets/vendor-pdf-lib-555.js',
      'assets/vendor-tiptap-666.js',
      'assets/echarts.min-777.js',
      'assets/mermaid.core-888.js',
      'assets/cytoscape.esm-999.js',
      'assets\\vendor-markdown-html-win.js',
    ];

    expect(
      resolveModulePreloadDependencies('index.html', deps, { hostId: 'index.html', hostType: 'html' }),
    ).toEqual([
      'assets/index-abc.js',
      'assets/vendor-react-123.js',
      'assets/vendor-design-ui-456.js',
      'assets/vendor-katex-789.css',
    ]);

    // Non-HTML hosts (dynamic JS chunk loads) must keep all declared dependencies intact
    expect(
      resolveModulePreloadDependencies('assets/MarkdownMathRenderer-xyz.js', deps, {
        hostId: 'assets/MarkdownMathRenderer-xyz.js',
        hostType: 'js',
      }),
    ).toEqual(deps);
  });
});
