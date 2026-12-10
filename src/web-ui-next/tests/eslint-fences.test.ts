// @vitest-environment node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');

const eslint = new ESLint({
  cwd: pkgRoot,
  overrideConfigFile: path.join(pkgRoot, 'eslint.config.mjs'),
});

async function lintSnippet(code: string, relativeFilePath: string) {
  const results = await eslint.lintText(code, {
    filePath: path.join(pkgRoot, relativeFilePath),
  });
  return results[0]?.messages ?? [];
}

describe('ESLint 9 architectural fence negative & positive tests', () => {
  it('blocks static and dynamic @tauri-apps/* imports', async () => {
    const staticMsgs = await lintSnippet(
      `import { invoke } from '@tauri-apps/api/core';\nexport const x = invoke;\n`,
      'src/app/sample.ts',
    );
    expect(staticMsgs.some(m => m.ruleId === 'no-restricted-imports')).toBe(true);

    const dynamicMsgs = await lintSnippet(
      `export const load = () => import('@tauri-apps/plugin-fs');\n`,
      'src/app/sample.ts',
    );
    expect(dynamicMsgs.some(m => m.ruleId === 'no-restricted-syntax')).toBe(true);
  });

  it('blocks SCSS imports and legacy React 18 internal packages', async () => {
    const scssMsgs = await lintSnippet(
      `import './panel.scss';\nexport const y = 1;\n`,
      'src/ui/primitives/sample.ts',
    );
    expect(
      scssMsgs.some(
        m => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax',
      ),
    ).toBe(true);

    const legacyPkgMsgs = await lintSnippet(
      `import { Button } from '@openbitfun/ui';\nexport const B = Button;\n`,
      'src/ui/primitives/sample.ts',
    );
    expect(legacyPkgMsgs.some(m => m.ruleId === 'no-restricted-imports')).toBe(true);
  });

  it('blocks static heavy dependencies and Shiki Oniguruma WASM', async () => {
    const monacoMsgs = await lintSnippet(
      `import * as monaco from 'monaco-editor';\nexport const m = monaco;\n`,
      'src/scenes/editor/EditorView.ts',
    );
    expect(monacoMsgs.some(m => m.ruleId === 'no-restricted-imports')).toBe(true);

    const wasmMsgs = await lintSnippet(
      `export const engine = () => import('shiki/engine/oniguruma');\n`,
      'src/ui/markdown/adapters/shikiLazy.ts',
    );
    expect(wasmMsgs.some(m => m.ruleId === 'no-restricted-syntax')).toBe(true);
  });

  it.each([
    'src/app/bootstrap.ts',
    'src/shell/slots/slot.tsx',
    'src/ui/index.ts',
    'src/ui/markdown/adapters/parityLazy.ts',
    'src/main.tsx',
  ])('rejects static parity dependencies (including re-exports) from %s', async file => {
    const leaks = [
      "import 'pdfjs-dist';",
      "import 'pdfjs-dist/build/pdf.worker.min.mjs?url';",
      "export * from 'pdf-lib';",
      "export * from '@tiptap/react';",
      "import '@tiptap/pm/view';",
      "import 'prosemirror-model';",
      "import 'mermaid';",
      "export { init } from 'echarts/core';",
      "import 'zrender/lib/core/util';",
      "import 'katex/dist/katex.css';",
      "import 'modern-screenshot?raw';",
      "import '@openuidev/lang-core';",
      "import '@radix-ui/react-dialog';",
      "import 'radix-ui';",
    ];
    const messages = await lintSnippet(leaks.join('\n'), file);
    expect(messages.filter(m => m.ruleId === 'no-restricted-imports').map(m => m.line))
      .toEqual(leaks.map((_, i) => i + 1));
  });

  it('allows erased engine types and on-demand loaders, but never a dynamic Radix import', async () => {
    const messages = await lintSnippet([
      "export type { Editor } from '@tiptap/core';",
      "export type { PDFDocumentProxy } from 'pdfjs-dist';",
      "export const load = () => import('pdfjs-dist');",
      "export { Dialog } from '@base-ui/react/dialog';",
      "export const banned = () => import('@radix-ui/react-dialog');",
      "export const aggregate = () => import('radix-ui');",
    ].join('\n'), 'src/ui/markdown/adapters/pdfLazy.ts');
    expect(messages.filter(m => m.severity === 2).map(m => [m.line, m.ruleId]))
      .toEqual([[5, 'no-restricted-syntax'], [6, 'no-restricted-syntax']]);
  });

  it.each([
    'document-tools', 'visual-tools', 'remote-workspaces', 'desktop-surfaces', 'parity-extras',
  ])('isolates scenes/%s in both directions, including its lazy adapters', async scene => {
    const incoming = await lintSnippet(`export * from '@/scenes/${scene}/entry';`, 'src/scenes/chat/view.ts');
    expect(incoming.some(m => m.ruleId === 'scenes/no-cross-import')).toBe(true);

    const outgoing = await lintSnippet([
      "export * from '../../chat/ChatScene';",
      `export * from '@/scenes/${scene}/local';`,
      "export * from '@/domains/contracts/navigation';",
      "export * from '../editor/localToolbar';", // Still inside this scene.
      "export const other = () => import('../../chat/ChatScene');",
    ].join('\n'), `src/scenes/${scene}/adapters/viewLazy.ts`);
    expect(outgoing.filter(m => m.severity === 2).map(m => [m.line, m.ruleId]))
      .toEqual([[1, 'scenes/no-cross-import'], [5, 'scenes/no-cross-import']]);
  });

  it('blocks __FLINT_DESKTOP_HOST__ outside hostBridge.ts while allowing hostBridge.ts', async () => {
    const outsideMsgs = await lintSnippet(
      `export const h = (window as unknown as { __FLINT_DESKTOP_HOST__?: unknown }).__FLINT_DESKTOP_HOST__;\n`,
      'src/scenes/chat/ChatView.ts',
    );
    expect(outsideMsgs.some(m => m.ruleId === 'no-restricted-syntax')).toBe(true);

    const bridgeMsgs = await lintSnippet(
      `export const h = (window as unknown as { __FLINT_DESKTOP_HOST__?: unknown }).__FLINT_DESKTOP_HOST__;\n`,
      'src/daemon-sdk/hostBridge.ts',
    );
    expect(bridgeMsgs.filter(m => m.severity === 2)).toHaveLength(0);
  });

  it('blocks bare single-arg store.subscribe(listener) while allowing selector subscribe', async () => {
    const bareMsgs = await lintSnippet(
      `declare const store: { subscribe(fn: () => void): void };\nstore.subscribe(() => {});\n`,
      'src/scenes/chat/ChatView.ts',
    );
    expect(bareMsgs.some(m => m.ruleId === 'no-restricted-syntax')).toBe(true);

    const selectorMsgs = await lintSnippet(
      `declare const store: { subscribe(sel: (s: number) => number, fn: () => void): void };\nstore.subscribe(s => s, () => {});\n`,
      'src/scenes/chat/ChatView.ts',
    );
    expect(selectorMsgs.filter(m => m.severity === 2)).toHaveLength(0);
  });

  it('enforces layer hierarchy, scene horizontal isolation, and store independence', async () => {
    const uiToSdk = await lintSnippet(
      `import { daemonRpc } from '@/daemon-sdk/rpcClient';\nexport const r = daemonRpc;\n`,
      'src/ui/primitives/BadButton.ts',
    );
    expect(uiToSdk.some(m => m.ruleId === 'no-restricted-imports')).toBe(true);

    const chatToSettings = await lintSnippet(
      `import { SettingsView } from '@/scenes/settings/SettingsView';\nexport const s = SettingsView;\n`,
      'src/scenes/chat/ChatView.ts',
    );
    expect(chatToSettings.some(m => m.ruleId === 'scenes/no-cross-import')).toBe(true);

    const storeToStore = await lintSnippet(
      `import { useAppShellStore } from './appShellStore';\nexport const s = useAppShellStore;\n`,
      'src/domains/stores/chatStreamStore.ts',
    );
    expect(storeToStore.some(m => m.ruleId === 'no-restricted-imports')).toBe(true);
  });
});
