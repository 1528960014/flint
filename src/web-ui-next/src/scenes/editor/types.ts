import type { ContentRef } from '@/domains/contracts/layout';

export interface EditorSceneProps {
  sessionId: string | null;
  workspaceId?: string | null;
  workspacePath?: string | null;
  workspaceKind?: 'project' | 'assistant' | 'remote';
  onOpenPreview?: (contentRef: ContentRef) => void;
  className?: string;
}

export interface MonacoDisposable {
  dispose(): void;
}

export interface MonacoTextModel {
  getValue(): string;
  setValue(value: string): void;
  getLanguageId?(): string;
  updateOptions?(options: Record<string, unknown>): void;
  dispose(): void;
}

export interface MonacoCodeEditor {
  getValue(): string;
  setValue(value: string): void;
  getModel(): MonacoTextModel | null;
  saveViewState?(): unknown;
  restoreViewState?(state: unknown): void;
  setModel(model: MonacoTextModel | null): void;
  onDidChangeModelContent(listener: () => void): MonacoDisposable;
  addCommand(keybinding: number, handler: () => void): string | null;
  layout(): void;
  focus(): void;
  updateOptions(options: Record<string, unknown>): void;
  dispose(): void;
}

export interface MonacoDiffEditor {
  updateOptions?(options: Record<string, unknown>): void;
  setModel(model: { original: MonacoTextModel; modified: MonacoTextModel } | null): void;
  getModifiedEditor(): MonacoCodeEditor;
  layout(): void;
  dispose(): void;
}

export interface MonacoModule {
  KeyMod: { CtrlCmd: number };
  KeyCode: { KeyS: number };
  editor: {
    create(container: HTMLElement, options?: Record<string, unknown>): MonacoCodeEditor;
    createDiffEditor(container: HTMLElement, options?: Record<string, unknown>): MonacoDiffEditor;
    createModel(value: string, language?: string): MonacoTextModel;
    setModelLanguage(model: MonacoTextModel, languageId: string): void;
    defineTheme(themeName: string, themeData: MonacoThemeData): void;
    setTheme(themeName: string): void;
  };
}

export interface MonacoThemeData {
  base: 'vs' | 'vs-dark' | 'hc-black';
  inherit: boolean;
  rules: Array<{ token: string; foreground?: string; fontStyle?: string }>;
  colors: Record<string, string>;
}
