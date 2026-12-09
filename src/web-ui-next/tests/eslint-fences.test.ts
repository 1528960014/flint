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
    expect(chatToSettings.some(m => m.ruleId === 'no-restricted-imports')).toBe(true);

    const storeToStore = await lintSnippet(
      `import { useAppShellStore } from './appShellStore';\nexport const s = useAppShellStore;\n`,
      'src/domains/stores/chatStreamStore.ts',
    );
    expect(storeToStore.some(m => m.ruleId === 'no-restricted-imports')).toBe(true);
  });
});
