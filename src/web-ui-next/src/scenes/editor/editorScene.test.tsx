import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonRpc, daemonSdk } from '@/daemon-sdk';
import { useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import {
  FLINT_MONACO_THEME_NAME,
  __setMonacoLoaderForTest,
  inferMonacoLanguage,
} from './adapters/monacoLazy';
import { EditorScene } from './EditorScene';
import type { MonacoCodeEditor, MonacoDiffEditor, MonacoModule, MonacoTextModel } from './types';

function createMockMonaco() {
  let changeListener: (() => void) | null = null;
  let saveCommand: (() => void) | null = null;
  let currentValue = '';
  const defineTheme = vi.fn();
  const setTheme = vi.fn();
  const disposeCode = vi.fn();
  const disposeDiff = vi.fn();
  const createDiffEditorSpy = vi.fn();

  const makeModel = (initial: string): MonacoTextModel => {
    let val = initial;
    return {
      getValue: () => val,
      setValue: next => {
        val = next;
      },
      dispose: vi.fn(),
    };
  };

  const makeEditor = (initialModel?: MonacoTextModel): MonacoCodeEditor => {
    let model: MonacoTextModel | null = initialModel ?? null;
    currentValue = model?.getValue() ?? '';
    return {
      getValue: () => model?.getValue() ?? currentValue,
      setValue: next => {
        currentValue = next;
        model?.setValue(next);
      },
      getModel: () => model,
      setModel: next => {
        model = next;
      },
      onDidChangeModelContent: listener => {
        changeListener = listener;
        return { dispose: () => { changeListener = null; } };
      },
      addCommand: (_kb, handler) => {
        saveCommand = handler;
        return 'cmd-save';
      },
      layout: vi.fn(),
      focus: vi.fn(),
      updateOptions: vi.fn(),
      dispose: disposeCode,
    };
  };

  const mod: MonacoModule = {
    KeyMod: { CtrlCmd: 2048 },
    KeyCode: { KeyS: 49 },
    editor: {
      create: (_container, options) => makeEditor(options?.model as MonacoTextModel | undefined),
      createDiffEditor: (_container, options) => {
        createDiffEditorSpy(options);
        let modEditor = makeEditor();
        const diffEditor: MonacoDiffEditor = {
          setModel: pair => {
            if (pair) {
              modEditor = makeEditor(pair.modified);
            }
          },
          getModifiedEditor: () => modEditor,
          layout: vi.fn(),
          dispose: disposeDiff,
        };
        return diffEditor;
      },
      createModel: value => makeModel(value),
      setModelLanguage: vi.fn(),
      defineTheme,
      setTheme,
    },
  };

  return {
    mod,
    defineTheme,
    setTheme,
    disposeCode,
    disposeDiff,
    createDiffEditorSpy,
    triggerEdit(next: string) {
      currentValue = next;
      changeListener?.();
    },
    triggerSaveCommand() {
      saveCommand?.();
    },
  };
}

describe('EditorScene & monacoLazy adapter', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    useEngineeringSceneStore.getState().reset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    __setMonacoLoaderForTest(null);
    useEngineeringSceneStore.getState().reset();
    vi.restoreAllMocks();
  });

  it('infers Monaco language IDs from common extensions', () => {
    expect(inferMonacoLanguage('/repo/src/App.tsx')).toBe('typescript');
    expect(inferMonacoLanguage('/repo/src/lib.rs')).toBe('rust');
    expect(inferMonacoLanguage('/repo/Dockerfile')).toBe('dockerfile');
    expect(inferMonacoLanguage('/repo/unknown.xyz')).toBe('plaintext');
  });

  it('browses & filters workspace tree, lazily mounts Monaco with 21-role theme, edits, saves on Ctrl+S, and toggles Diff mode', async () => {
    const mockMonaco = createMockMonaco();
    __setMonacoLoaderForTest(async () => mockMonaco.mod);

    vi.spyOn(daemonSdk.workspace, 'listDirectoryChildren').mockResolvedValueOnce({
      path: '/repo',
      entries: [
        { name: 'src', path: '/repo/src', isDirectory: true },
        { name: 'index.ts', path: '/repo/index.ts', isDirectory: false },
        { name: 'README.md', path: '/repo/README.md', isDirectory: false },
      ],
      total: 3,
      hasMore: false,
    });
    vi.spyOn(daemonSdk.workspace, 'readFileContent').mockResolvedValueOnce({
      path: '/repo/index.ts',
      content: 'export const a = 1;\n',
    });
    const writeSpy = vi.spyOn(daemonSdk.workspace, 'writeFileContent').mockResolvedValueOnce(undefined);
    vi.spyOn(daemonRpc, 'invoke').mockResolvedValueOnce('export const a = 0;\n');
    const onOpenPreview = vi.fn();

    await act(async () => {
      root.render(
        <EditorScene
          sessionId="s1"
          workspaceId="ws-1"
          workspacePath="/repo"
          onOpenPreview={onOpenPreview}
        />,
      );
    });

    expect(container.querySelector('[data-tree-entry="/repo/index.ts"]')).not.toBeNull();
    expect(container.querySelector('[data-tree-entry="/repo/README.md"]')).not.toBeNull();

    // Open index.ts
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-tree-entry="/repo/index.ts"]')?.click();
    });

    expect(mockMonaco.defineTheme).toHaveBeenCalledWith(FLINT_MONACO_THEME_NAME, expect.any(Object));
    expect(mockMonaco.setTheme).toHaveBeenCalledWith(FLINT_MONACO_THEME_NAME);
    expect(container.querySelector('[data-monaco-mode="code"]')).not.toBeNull();

    // Edit content -> dirty indicator appears
    await act(async () => {
      useEngineeringSceneStore.getState().updateFileDraft('/repo/index.ts', 'export const a = 2;\n');
    });
    expect(container.querySelector('[data-dirty-indicator="true"]')).not.toBeNull();

    // Trigger Ctrl+S save via Monaco command
    await act(async () => {
      mockMonaco.triggerSaveCommand();
    });
    expect(writeSpy).toHaveBeenCalledWith('/repo/index.ts', 'export const a = 2;\n');
    expect(container.querySelector('[data-dirty-indicator="true"]')).toBeNull();

    // Toggle Diff mode
    const diffBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('Diff'));
    expect(diffBtn).toBeDefined();
    await act(async () => {
      diffBtn?.click();
    });
    expect(mockMonaco.createDiffEditorSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-monaco-mode="diff"]')).not.toBeNull();

    // Trigger preview slot callback
    const previewBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('预览'));
    await act(async () => {
      previewBtn?.click();
    });
    expect(onOpenPreview).toHaveBeenCalledWith({
      kind: 'file-preview',
      workspaceId: 'ws-1',
      path: '/repo/index.ts',
    });
  });
});
