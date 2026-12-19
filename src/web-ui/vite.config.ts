import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { versionInjectionPlugin } from "./vite.config.version-plugin";
import { watchSourcePlugin } from "../../design-system/tooling/vite/watch-source.mjs";
import {
  APPLE_SYSTEM_FONT_PROFILE,
  HARMONY_BUNDLED_FONT_PROFILE,
  WEB_FONT_PROFILE_ENV,
  assertWebFontProfileBundle,
  resolveWebFontProfile,
  verifyHarmonyFontSources,
} from "../../scripts/web-font-profile.mjs";

import { resolveDevServerPorts } from '../../scripts/dev-server-ports.mjs';

const host = process.env.TAURI_DEV_HOST;
const requireFromWebUi = createRequire(path.join(__dirname, 'package.json'));
const { port: devPort, hmrPort } = resolveDevServerPorts();
const { visualizeDevGuide } = requireFromWebUi('../../scripts/visualize-dev-kit.cjs');
const {
  generateVersionInfo,
  ensureFreshVersionFiles,
} = requireFromWebUi('../../scripts/generate-version.cjs');
const designSystemUiSourceDirectory = path.resolve(
  __dirname,
  '../../design-system/packages/ui/src',
);
const fontAssetDirectory = path.resolve(__dirname, 'src/assets/fonts');
const FONT_PROFILE_STYLESHEET_MARKER = '<!-- OPENBITFUN_FONT_PROFILE_STYLESHEET -->';

export function createWebFontProfilePlugin(
  profile: typeof APPLE_SYSTEM_FONT_PROFILE | typeof HARMONY_BUNDLED_FONT_PROFILE,
  command: 'serve' | 'build',
): Plugin {
  const stylesheetPath = `/src/font-profiles/${profile}.css`;

  if (command === 'build' && profile === HARMONY_BUNDLED_FONT_PROFILE) {
    verifyHarmonyFontSources(path.join(fontAssetDirectory, 'harmonyos-sans'));
  }

  return {
    name: 'openbitfun-web-font-profile',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!html.includes(FONT_PROFILE_STYLESHEET_MARKER)) {
          throw new Error('Web font profile stylesheet marker is missing from index.html.');
        }
        return html
          .replace(
            FONT_PROFILE_STYLESHEET_MARKER,
            `<link rel="stylesheet" href="${stylesheetPath}" data-openbitfun-font-profile-stylesheet="${profile}" />`,
          )
          .replace(
            '<html lang="zh-CN">',
            `<html lang="zh-CN" data-openbitfun-font-profile="${profile}">`,
          );
      },
    },
    buildStart() {
      if (command !== 'build' || profile !== HARMONY_BUNDLED_FONT_PROFILE) return;

      for (const [fileName, sourcePath] of [
        [
          'third-party/fonts/harmonyos-sans/LICENSE.txt',
          path.join(fontAssetDirectory, 'harmonyos-sans/LICENSE.txt'),
        ],
        [
          'third-party/fonts/harmonyos-sans/NOTICE.txt',
          path.join(fontAssetDirectory, 'harmonyos-sans/NOTICE.txt'),
        ],
        [
          'third-party/fonts/fira-code/LICENSE.txt',
          path.join(fontAssetDirectory, 'fira-code/LICENSE.txt'),
        ],
      ]) {
        this.emitFile({ type: 'asset', fileName, source: readFileSync(sourcePath) });
      }
    },
    generateBundle(_options, bundle) {
      if (command !== 'build') return;
      assertWebFontProfileBundle(profile, Object.keys(bundle));
    },
  };
}

/**
 * Product development consumes the design-system source so Vite can preserve
 * React Fast Refresh and CSS-module HMR. Production builds deliberately return
 * no aliases and resolve the package's published `dist` exports instead.
 */
export function createDesignSystemSourceAliases(command: 'serve' | 'build') {
  if (command !== 'serve') {
    return [];
  }

  return [
    {
      find: /^@openbitfun\/ui\/brand$/,
      replacement: path.join(designSystemUiSourceDirectory, 'brand.ts'),
    },
    {
      find: /^@openbitfun\/ui\/flow-chat$/,
      replacement: path.join(designSystemUiSourceDirectory, 'flow-chat.ts'),
    },
    {
      find: /^@openbitfun\/ui\/registry$/,
      replacement: path.join(designSystemUiSourceDirectory, 'registry.ts'),
    },
    {
      find: /^@openbitfun\/ui\/styles\.css$/,
      replacement: path.join(designSystemUiSourceDirectory, 'styles/layers.css'),
    },
    {
      find: /^@openbitfun\/ui$/,
      replacement: path.join(designSystemUiSourceDirectory, 'index.ts'),
    },
  ];
}

export function createDevServerResponseHeaders() {
  return {
    // Vite normally marks optimized dependencies as immutable for one year.
    // WKWebView can retain those responses across desktop dev launches and
    // then reject a lazy module graph after the optimizer has refreshed it.
    'Cache-Control': 'no-store',
  };
}

/**
 * Native fs events do not work reliably on UNC network shares (\\server\...,
 * including \\wsl$ / \\wsl.localhost) or on WSL drvfs mounts (/mnt/<drive>).
 * Users upgrading from the polling-based watcher would silently lose HMR
 * there, so print a one-line hint pointing at the VITE_USE_POLLING escape
 * hatch.
 */
function warnIfNativeWatchUnreliable(): void {
  const cwd = process.cwd();
  const looksLikeNetworkOrWslMount =
    cwd.startsWith("\\\\") || /^\/mnt\/[a-z]\//i.test(cwd);
  if (looksLikeNetworkOrWslMount) {
    console.warn(
      `[openbitfun] Project path "${cwd}" looks like a network share or WSL mount; ` +
        "native file watching may miss changes here. " +
        "Set VITE_USE_POLLING=1 to restore polling-based HMR.",
    );
  }
}

export function createRelativeDesktopHtmlAssetPlugin(
  base: string,
  command: 'serve' | 'build',
): Plugin {
  return {
    name: 'openbitfun-relative-desktop-html-assets',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        if (command !== 'build' || base !== './') {
          return html;
        }
        // Rewrite inline <style> root-relative public asset URLs (e.g. startup
        // preload logo) so Electron's BrowserWindow.loadFile() (`file://`) can
        // resolve them relative to dist/index.html without modifying source
        // index.html contracts.
        return html
          .replace(/url\((['"])\/(brand|assets|fonts)\//g, 'url($1./$2/')
          .replace(/(href|src)=(['"])\/(brand|assets|fonts)\//g, '$1=$2./$3/');
      },
    },
  };
}

const NODE_MODULES_PACKAGE_PATTERN =
  /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(@[^/]+\/[^/]+|[^/]+)\//;

// Vite emits `<link rel="modulepreload">` in `index.html` for chunks transitively
// reachable via Rollup's static chunk-sharing graph (for example when a shared
// helper chunk references a heavy leaf vendor). Restrict this filter strictly to
// known on-demand heavy leaf vendor chunks that are already isolated off startup
// via dynamic imports so `index.html` never preloads them speculatively while
// real synchronous entry dependencies stay exposed for audit.
const HEAVY_NON_STARTUP_PRELOAD_PATTERNS = [
  // Charts / diagrams / math runtimes loaded behind lazy scenes & blocks
  /(?:^|\/)echarts(?:\.min)?-/,
  /(?:^|\/)mermaid(?:\.core)?-/,
  /(?:^|\/)cytoscape(?:\.esm)?-/,
  /(?:^|\/)vendor-katex-/,
  // Terminal / PDF / rich-text / raw-HTML leaf vendor chunks
  /(?:^|\/)vendor-xterm-/,
  /(?:^|\/)vendor-pdf-lib-/,
  /(?:^|\/)vendor-pdfjs-/,
  /(?:^|\/)vendor-tiptap-/,
  /(?:^|\/)vendor-markdown-html-/,
  /(?:^|\/)vendor-markdown-stream-/,
];

/**
 * Keep heavy on-demand leaf vendor chunks out of `index.html`
 * `<link rel="modulepreload">` tags while preserving CSS dependencies and
 * normal lazy chunk loading.
 */
export function resolveModulePreloadDependencies(
  _filename: string,
  deps: string[],
  context: { hostId: string; hostType: 'html' | 'js' },
): string[] {
  if (context.hostType !== 'html') {
    return deps;
  }
  return deps.filter((dep) => {
    const normalizedDep = dep.replace(/\\/g, '/');
    if (!normalizedDep.endsWith('.js')) {
      return true;
    }
    return !HEAVY_NON_STARTUP_PRELOAD_PATTERNS.some((pattern) => pattern.test(normalizedDep));
  });
}

/**
 * Pure leaf-group chunking to isolate core runtime vendors, workspace design
 * system libraries, and heavy lazy ecosystems (`@tauri-apps/*`, `colorjs.io`/
 * `postcss`, `@xterm/*`, PDF/TipTap/KaTeX/raw-HTML libs) strictly off the
 * startup critical path with zero circular chunk edges. `lucide-react` is
 * intentionally left to Rollup's default per-icon code-splitting so
 * `lucide-react/dynamic`'s 1,600+ icon manifest never gets pulled into startup
 * preloads.
 */
export function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/');
  if (normalized.endsWith('.css') || normalized.includes('.css?')) {
    return undefined;
  }

  // Workspace design-system packages are pure leaf modules (zero app imports):
  // isolating tokens/theme (~416 kB) and core UI (~160 kB) trims index-*.js and
  // lets browsers/Electron cache them independently from application code.
  // Match both workspace source paths (`/design-system/packages/*`) and linked
  // `node_modules/@openbitfun/*` paths across POSIX and Windows.
  if (
    normalized.includes('/design-system/packages/design-tokens/') ||
    normalized.includes('/design-system/packages/theme-openbitfun/') ||
    normalized.includes('/node_modules/@openbitfun/design-tokens/') ||
    normalized.includes('/node_modules/@openbitfun/theme-openbitfun/')
  ) {
    return 'vendor-design-tokens';
  }
  const uiDistMatch = normalized.match(
    /(?:\/design-system\/packages\/ui|\/node_modules\/@openbitfun\/ui)\/dist\/([^/]+)$/,
  );
  if (uiDistMatch) {
    const uiFile = uiDistMatch[1];
    // Exclude secondary entry points (`flow-chat`, `brand`, `mobile`, `registry`)
    // and non-core internal chunks (`SubagentHatch-*`, `VoiceParticleLogo-*`,
    // `brandPlayback-*`) that are only needed by brand/flow-chat/voice surfaces.
    const isExcludedUiChunk =
      uiFile.startsWith('flow-chat') ||
      uiFile.startsWith('brand') ||
      uiFile.startsWith('mobile') ||
      uiFile.startsWith('registry') ||
      uiFile.startsWith('SubagentHatch') ||
      uiFile.startsWith('VoiceParticleLogo');
    if (!isExcludedUiChunk) {
      return 'vendor-design-ui';
    }
  }
  if (!normalized.includes('/node_modules/')) {
    return undefined;
  }
  const match = normalized.match(NODE_MODULES_PACKAGE_PATTERN);
  if (!match) {
    return undefined;
  }
  const pkg = match[1];
  if (pkg === 'react' || pkg === 'react-dom' || pkg === 'scheduler') {
    if (normalized.includes('react-dom/server') || normalized.includes('react-dom-server')) {
      return 'vendor-react-server';
    }
    return 'vendor-react';
  }
  if (pkg === 'i18next' || pkg === 'react-i18next') {
    return 'vendor-i18n';
  }
  if (pkg === 'zustand' || pkg === 'immer') {
    return 'vendor-state';
  }
  if (pkg.startsWith('@tauri-apps/')) {
    return 'vendor-tauri';
  }
  if (pkg === 'colorjs.io' || pkg === 'postcss') {
    return 'vendor-skin-tools';
  }
  if (pkg === 'stream-markdown-parser') {
    return 'vendor-markdown-stream';
  }
  // Keep raw HTML5 parsing (`parse5` + `hast-util-raw` + `rehype-raw`, ~185 kB)
  // strictly separated from lightweight `hast-util-sanitize` (~4 kB) so plain
  // Markdown messages never pull `parse5` into their static closure.
  if (
    pkg === 'parse5' ||
    pkg === 'entities' ||
    pkg === 'hast-util-raw' ||
    pkg === 'rehype-raw'
  ) {
    return 'vendor-markdown-html';
  }
  if (pkg === 'katex') {
    return 'vendor-katex';
  }
  if (pkg.startsWith('@xterm/')) {
    return 'vendor-xterm';
  }
  if (pkg === 'pdfjs-dist') {
    return 'vendor-pdfjs';
  }
  if (
    pkg === 'pdf-lib' ||
    pkg === 'pako' ||
    pkg.startsWith('@pdf-lib/')
  ) {
    return 'vendor-pdf-lib';
  }
  if (pkg.startsWith('@tiptap/') || pkg.startsWith('prosemirror-')) {
    return 'vendor-tiptap';
  }
  return undefined;
}
// https://vite.dev/config/
export default defineConfig(({ mode, command }) => {
  const isProduction = mode === 'production' || (command === 'build' && mode !== 'development');
  // Electron loads the production bundle via BrowserWindow.loadFile() (`file://`),
  // where root-relative `/assets/...` paths fail with 404. Use relative `'./'`
  // for desktop/default builds while preserving `'/'` for Vite dev server and
  // web-only deployments.
  const base = command === 'build' && mode !== 'web' ? './' : '/';
  const fontProfile = resolveWebFontProfile({
    requested: process.env[WEB_FONT_PROFILE_ENV],
    command,
    platform: process.platform,
  });

  console.log(`[font-profile] ${fontProfile}`);

  if (command === 'serve' && !process.env.VITE_USE_POLLING) {
    warnIfNativeWatchUnreliable();
  }

  const repoRoot = path.resolve(__dirname, '../..');
  const versionBuildEnv =
    mode === 'development' || command === 'serve'
      ? 'development'
      : mode === 'preview'
        ? 'preview'
        : 'production';
  // 构建或开发启动时确保版本元数据文件新鲜存在，同时通过 define 内联到 JS 产物，
  // 避免打包态因缺失 version-injection.html 而退化为 0.0.0 + Epoch 0。
  const buildVersionInfo = process.env.VITEST
    ? generateVersionInfo(versionBuildEnv, { repoRoot })
    : ensureFreshVersionFiles(versionBuildEnv, repoRoot, { repoRoot });

  return {
    base,
    define: {
      'import.meta.env.OPENBITFUN_VISUALIZE_DEV_KIT': command === 'serve' && !!visualizeDevGuide(repoRoot),
      __FLINT_BUILD_VERSION_INFO__: JSON.stringify(buildVersionInfo),
    },
    // Independent dev ports must not replace each other's optimized deps.
    // In-process generators use their own config and cache directory.
    cacheDir: path.resolve(__dirname, 'node_modules/.vite', `dev-${devPort}`),
    plugins: [
      createWebFontProfilePlugin(fontProfile, command),
      react(),
      tailwindcss(),
      watchSourcePlugin(designSystemUiSourceDirectory),
      versionInjectionPlugin(),
      createRelativeDesktopHtmlAssetPlugin(base, command),
    ],

    // Path resolution
    resolve: {
      dedupe: ['react', 'react-dom', 'lucide-react'],
      alias: [
        // The browser export uses document at module load and crashes Markdown workers.
        // Use the package's portable decoder in both the page and its workers.
        {
          find: /^decode-named-character-reference$/,
          replacement: requireFromWebUi.resolve('decode-named-character-reference'),
        },
        // @xterm/headless 6.1.0-beta.141 advertises a missing lib/xterm.mjs.
        // Resolve its published ESM entry for both dev optimization and builds.
        {
          find: /^@xterm\/headless$/,
          replacement: requireFromWebUi.resolve('@xterm/headless/lib-headless/xterm-headless.mjs'),
        },
        ...createDesignSystemSourceAliases(command),
        { find: "@/shared", replacement: path.resolve(__dirname, "./src/shared") },
        { find: "@/core", replacement: path.resolve(__dirname, "./src/core") },
        { find: "@/tools", replacement: path.resolve(__dirname, "./src/tools") },
        { find: "@/hooks", replacement: path.resolve(__dirname, "./src/hooks") },
        { find: "@/types", replacement: path.resolve(__dirname, "./src/shared/types") },
        { find: "@/utils", replacement: path.resolve(__dirname, "./src/shared/utils") },
        { find: "@", replacement: path.resolve(__dirname, "./src") },
      ],
    },

  css: {
    preprocessorOptions: {
      scss: {
        // SCSS preprocessing options (sourcemap is controlled by build.sourcemap)
      },
    },
    // dev mode enabled, release mode disabled
    devSourcemap: !isProduction,
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: devPort,
    // The desktop launcher uses the same configured development port.
    // If Vite silently falls back to another port, the desktop webview stays blank.
    strictPort: true,
    host: host || "localhost",
    headers: createDevServerResponseHeaders(),
    hmr: {
      protocol: "ws",
      host: host || "localhost",
      port: hmrPort,
    },
    // Allow access to workspace root for dependencies like monaco-editor
    fs: {
      allow: [
        path.resolve(__dirname, '../../'), // Workspace root
      ],
    },
    watch: {
      // 3. tell Vite to ignore watching `src-tauri` and `apps`
      ignored: ["**/src-tauri/**", "**/apps/**"],
      // Native fs events by default (polling burned CPU scanning ~1.7k files
      // every 100ms). Escape hatch for network drives / exotic filesystems:
      // set VITE_USE_POLLING=1 to re-enable polling.
      ...(process.env.VITE_USE_POLLING
        ? { usePolling: true, interval: 1000 }
        : {}),
    },
  },

  // Optimize dependency pre-building
  optimizeDeps: {
    // Exclude dependencies that need to be dynamically loaded
    exclude: [
      '@openbitfun/design-tokens',
      '@openbitfun/theme-openbitfun',
      '@openbitfun/ui',
    ],
    // Force pre-building dependencies
    // Resolve Vite 7 and React 18 compatibility issues.
    // Keep heavy lazy runtimes (e.g. mermaid) out of eager dev pre-bundling.
    include: [
      'react',
      'react-dom',
      'react-dom/client',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
    ],
  },

  // Build options
  build: {
    // Enable CSS code splitting
    cssCodeSplit: true,
    // release version disable sourcemap, dev/debug version enable
    sourcemap: !isProduction,
    // Output to the project root directory dist/
    outDir: '../../dist',
    // Empty the output directory
    emptyOutDir: true,
    modulePreload: {
      resolveDependencies: resolveModulePreloadDependencies,
    },
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
  }
  };
});
