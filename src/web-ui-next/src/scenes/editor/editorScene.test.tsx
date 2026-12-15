import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonRpc, daemonSdk } from '@/daemon-sdk';
import { useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import { sha256Text } from '@/domains/stores/engineeringSceneHelpers';
import {
  FLINT_MONACO_THEME_NAME,
  __setMonacoLoaderForTest,
  inferMonacoLanguage,
} from './adapters/monacoLazy';
import { EditorScene } from './EditorScene';
import { answerDraftGuard, useDraftGuardPrompt } from '@/domains/draftGuard';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
function activate(id: string) {
  useWorkspaceStore.getState().upsertWorkspaceLocal({ id, rootPath: '/repo', name: id, kind: 'project' });
  useWorkspaceStore.setState({ activeWorkspaceId: id });
}
import type { MonacoCodeEditor, MonacoDiffEditor, MonacoModule, MonacoTextModel } from './types';

function createMockMonaco() {
  let changeListener: (() => void) | null = null;
  let saveCommand: (() => void) | null = null;
  let currentValue = '';
  const defineTheme = vi.fn();
  const setTheme = vi.fn();
  const disposeCode = vi.fn();
  const disposeDiff = vi.fn();
  const saveViewState = vi.fn<() => unknown>(), restoreViewState = vi.fn();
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
      getModel: () => model, saveViewState, restoreViewState,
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
    createDiffEditorSpy, saveViewState, restoreViewState,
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

  it('only shows owned tabs; a failed read has no editable model or save action until retry succeeds', async () => {
    activate('mine');
    const file = '/repo/a.ts';
    const mockMonaco = createMockMonaco();
    __setMonacoLoaderForTest(async () => mockMonaco.mod);
    vi.spyOn(daemonSdk.workspace, 'listDirectoryChildren').mockResolvedValue({
      path: '/repo', entries: [{ name: 'a.ts', path: file, isDirectory: false }], total: 1, hasMore: false,
    });
    const read = vi.spyOn(daemonSdk.workspace, 'readFileContent')
      .mockResolvedValueOnce({ path: '/repo/foreign.ts', content: 'foreign' })
      .mockRejectedValueOnce(new Error('access denied'))
      .mockResolvedValueOnce({ path: file, content: '' });
    const write = vi.spyOn(daemonSdk.workspace, 'writeFileContent');
    await useEngineeringSceneStore.getState().openFile('/repo/foreign.ts', '/repo', undefined, 'other');
    await act(async () => { root.render(<EditorScene sessionId={null} workspaceId="mine" workspacePath="/repo" />); });
    expect(container.querySelector('[data-editor-tab]')).toBeNull();
    expect(container.querySelector('[data-monaco-host]')).toBeNull();
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-tree-entry="/repo/a.ts"]')!.click(); });
    expect(read).toHaveBeenLastCalledWith(file, { workspaceId: 'mine', workspacePath: '/repo' }, undefined);
    expect(container.textContent).toContain('access denied');
    expect(container.querySelector('[data-monaco-host]')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('button[title*="Ctrl+S"]')?.disabled).toBe(true);
    expect(write).not.toHaveBeenCalled();
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-tree-entry="/repo/a.ts"]')!.click(); });
    expect(container.querySelector('[data-monaco-host]')).not.toBeNull();
  });

  it('keeps the right draft and cursor across same-name tabs, keyboard reorder and cancelled close', async () => {
    activate('twins');
    const mock = createMockMonaco();
    __setMonacoLoaderForTest(async () => mock.mod);
    const a = '/repo/one/index.ts', b = '/repo/two/index.ts';
    vi.spyOn(daemonSdk.workspace, 'listDirectoryChildren').mockImplementation(async path => {
      const entries = path === '/repo' ? ['one', 'two'].map(name => ({ name, path: path + '/' + name, isDirectory: true }))
        : [{ name: 'index.ts', path: path + '/index.ts', isDirectory: false }];
      return { path, entries, total: entries.length, hasMore: false };
    });
    vi.spyOn(daemonSdk.workspace, 'readFileContent').mockImplementation(async path => ({ path, content: path }));
    const click = (selector: string) => act(async () => { container.querySelector<HTMLButtonElement>(selector)!.click(); });
    const tree = (path: string) => click('[data-tree-entry="' + path + '"]');
    await act(async () => { root.render(<EditorScene sessionId={null} workspaceId="twins" workspacePath="/repo" />); });
    await tree('/repo/one'); await tree(a);
    await act(async () => { useEngineeringSceneStore.getState().updateFileDraft(a, 'unsaved A'); });
    mock.saveViewState.mockReturnValueOnce({ line: 4, column: 7 }).mockReturnValueOnce({ line: 1, column: 1 });
    await tree('/repo/two'); await tree(b);
    await click('[data-editor-tab] button[aria-label="' + a + '"]');
    expect(mock.restoreViewState).toHaveBeenLastCalledWith({ line: 4, column: 7 });
    const tab = container.querySelector<HTMLButtonElement>('[data-editor-tab] button[aria-label="' + a + '"]')!;
    await act(async () => {
      tab.focus(); tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }));
    });
    expect(Array.from(container.querySelectorAll<HTMLElement>('[data-editor-tab]'), el => el.dataset.editorTab)).toEqual([b, a]);
    expect(document.activeElement).toBe(tab);
    await click('[aria-label="关闭 ' + a + '"]');
    const prompt = useDraftGuardPrompt.getState().prompt!;
    expect(prompt.paths).toEqual([a]);
    await act(async () => answerDraftGuard(prompt.id, 'cancel'));
    const { openFiles, activeFilePath } = useEngineeringSceneStore.getState();
    expect(activeFilePath).toBe(a);
    expect(openFiles[a]).toMatchObject({ content: 'unsaved A', dirty: true });
    expect(openFiles[b]).toMatchObject({ content: b, dirty: false });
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
    activate('ws-1');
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
    expect(writeSpy).toHaveBeenCalledWith(
      '/repo/index.ts',
      'export const a = 2;\n',
      {
        workspaceId: 'ws-1',
        workspacePath: '/repo',
        expectedHash: await sha256Text('export const a = 1;\n'),
      },
    );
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
