import { useEffect, useRef, useState } from 'react';
import { editorOptions, watchEngineOptions } from '@/domains/parity-extras/enginePreferences';
import { Button, ErrorCard, Skeleton } from '@/ui';
import {
  FLINT_MONACO_THEME_NAME,
  applyFlintMonacoTheme,
  inferMonacoLanguage,
  loadMonaco,
} from './adapters/monacoLazy';
import type {
  MonacoCodeEditor,
  MonacoDiffEditor,
  MonacoDisposable,
  MonacoModule,
  MonacoTextModel,
} from './types';

export interface MonacoEditorHostProps {
  filePath: string;
  instanceId?: number;
  viewStates?: Map<number, unknown>;
  value: string;
  originalValue?: string | null;
  diffMode: boolean;
  onChange: (nextValue: string) => void;
  onSave: () => void;
}

export function MonacoEditorHost({
  filePath, instanceId, viewStates,
  value,
  originalValue,
  diffMode,
  onChange,
  onSave,
}: MonacoEditorHostProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const codeEditorRef = useRef<MonacoCodeEditor | null>(null);
  const diffEditorRef = useRef<MonacoDiffEditor | null>(null);
  const originalModelRef = useRef<MonacoTextModel | null>(null);
  const modifiedModelRef = useRef<MonacoTextModel | null>(null);
  const suppressChangeRef = useRef(false);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const initialValueRef = useRef(value);
  const initialOriginalRef = useRef(originalValue ?? '');

  const [preferenceError, setPreferenceError] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, retry] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onSaveRef.current = onSave;
  }, [onSave]);

  useEffect(() => {
    initialValueRef.current = value;
  }, [value]);

  useEffect(() => {
    initialOriginalRef.current = originalValue ?? '';
  }, [originalValue]);

  const language = inferMonacoLanguage(filePath);

  useEffect(() => {
    let cancelled = false;
    let stopPreferences: (()=>void) | undefined;
    let monacoMod: MonacoModule | null = null;
    let changeSub: MonacoDisposable | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let themeObserver: MutationObserver | null = null;

    setLoading(true);
    setLoadError(null);

    void loadMonaco()
      .then(monaco => {
        if (cancelled || !containerRef.current) return;
        monacoMod = monaco;
        applyFlintMonacoTheme(monaco);

        const commonOptions = {
          theme: FLINT_MONACO_THEME_NAME,
          automaticLayout: false,
          minimap: { enabled: false },
          ...editorOptions(),
          scrollBeyondLastLine: false,
          smoothScrolling: false,
          padding: { top: 10, bottom: 10 },
        };

        if (diffMode) {
          const origModel = monaco.editor.createModel(initialOriginalRef.current, language);
          const modModel = monaco.editor.createModel(initialValueRef.current, language);
          const diffEditor = monaco.editor.createDiffEditor(containerRef.current, {
            ...commonOptions,
            renderSideBySide: true,
            originalEditable: false,
          });
          diffEditor.setModel({ original: origModel, modified: modModel });
          originalModelRef.current = origModel;
          modifiedModelRef.current = modModel;
          diffEditorRef.current = diffEditor;

          const modEditor = diffEditor.getModifiedEditor();
          modEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
            onSaveRef.current();
          });
          changeSub = modEditor.onDidChangeModelContent(() => {
            if (suppressChangeRef.current) return;
            onChangeRef.current(modEditor.getValue());
          });
        } else {
          const model = monaco.editor.createModel(initialValueRef.current, language);
          const codeEditor = monaco.editor.create(containerRef.current, {
            ...commonOptions,
            model,
          });
          modifiedModelRef.current = model;
          codeEditorRef.current = codeEditor;
          codeEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
            onSaveRef.current();
          });
          changeSub = codeEditor.onDidChangeModelContent(() => {
            if (suppressChangeRef.current) return;
            onChangeRef.current(codeEditor.getValue());
          });
        }

        const restored = instanceId === undefined ? undefined : viewStates?.get(instanceId);
        if (restored) (codeEditorRef.current ?? diffEditorRef.current?.getModifiedEditor())?.restoreViewState?.(restored);
        stopPreferences = watchEngineOptions('editor', options => {
          const editor = codeEditorRef.current ?? diffEditorRef.current?.getModifiedEditor();
          editor?.updateOptions(options);
          diffEditorRef.current?.updateOptions?.(options);
          for (const model of [originalModelRef.current, modifiedModelRef.current])
            model?.updateOptions?.({tabSize:options.tabSize, insertSpaces:options.insertSpaces});
          setPreferenceError('');
        }, err => setPreferenceError(String(err)));
        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => {
            codeEditorRef.current?.layout();
            diffEditorRef.current?.layout();
          });
          resizeObserver.observe(containerRef.current);
        }

        if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
          themeObserver = new MutationObserver(() => {
            if (monacoMod) applyFlintMonacoTheme(monacoMod);
          });
          themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['style', 'class', 'data-theme'],
          });
        }

        setLoading(false);
      })
      .catch(err => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
      stopPreferences?.();
      changeSub?.dispose();
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      const saved = (codeEditorRef.current ?? diffEditorRef.current?.getModifiedEditor())?.saveViewState?.();
      if (saved && instanceId !== undefined) viewStates?.set(instanceId, saved);
      if (diffEditorRef.current) {
        diffEditorRef.current.setModel(null);
        diffEditorRef.current.dispose();
        diffEditorRef.current = null;
      }
      if (codeEditorRef.current) {
        codeEditorRef.current.setModel(null);
        codeEditorRef.current.dispose();
        codeEditorRef.current = null;
      }
      originalModelRef.current?.dispose();
      originalModelRef.current = null;
      modifiedModelRef.current?.dispose();
      modifiedModelRef.current = null;
    };
  }, [diffMode, filePath, language, instanceId, viewStates, attempt]);

  // Sync external value updates into active Monaco model without feedback loops.
  useEffect(() => {
    const model = modifiedModelRef.current;
    if (!model || model.getValue() === value) return;
    suppressChangeRef.current = true;
    try {
      model.setValue(value);
    } finally {
      suppressChangeRef.current = false;
    }
  }, [value]);

  useEffect(() => {
    if (!diffMode) return;
    const orig = originalModelRef.current;
    const nextOrig = originalValue ?? '';
    if (!orig || orig.getValue() === nextOrig) return;
    orig.setValue(nextOrig);
  }, [diffMode, originalValue]);

  return (
    <div
      data-monaco-host="true"
      data-monaco-mode={diffMode ? 'diff' : 'code'}
      onKeyDown={e => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          onSaveRef.current();
        }
      }}
      className="relative min-h-0 flex-1 overflow-hidden bg-code-bg"
    >
      {preferenceError && <p role="status" className="text-xs text-warning">编辑器显示偏好未加载：{preferenceError}</p>}
      {loadError ? (
        <div className="p-4">
          <ErrorCard title="Monaco 编辑器加载失败" detail={loadError} action={<Button size="sm" onClick={() => retry(n => n + 1)}>重试</Button>} />
        </div>
      ) : null}

      {loading && !loadError ? (
        <div
          data-monaco-loading="true"
          className="absolute inset-0 z-10 flex flex-col gap-2 bg-code-bg p-4"
        >
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4 w-80" />
          <Skeleton className="h-4 w-64" />
        </div>
      ) : null}

      <div ref={containerRef} className="h-full w-full" />
    </div>
  );
}
