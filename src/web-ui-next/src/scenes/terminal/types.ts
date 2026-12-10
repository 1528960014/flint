import type { ContentRef } from '@/domains/contracts/layout';

export interface TerminalSceneProps {
  sessionId: string | null;
  workspaceId?: string | null;
  workspacePath?: string | null;
  onOpenPreview?: (contentRef: ContentRef) => void;
  className?: string;
}

export type TerminalRendererMode = 'webgl' | 'dom';

export interface XtermDisposable {
  dispose(): void;
}

export interface XtermTheme {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
}

export interface XtermFitAddonLike {
  fit(): void;
  dispose(): void;
}

export interface XtermWebglAddonLike {
  onContextLoss(listener: () => void): XtermDisposable;
  dispose(): void;
}

export interface XtermTerminalLike {
  cols: number;
  rows: number;
  options: Record<string, unknown>;
  open(container: HTMLElement): void;
  loadAddon(addon: XtermFitAddonLike | XtermWebglAddonLike): void;
  write(data: string, parsed?: () => void): void;
  clear(): void;
  focus(): void;
  onData(listener: (data: string) => void): XtermDisposable;
  onResize(listener: (size: { cols: number; rows: number }) => void): XtermDisposable;
  dispose(): void;
}

export interface LoadedXtermModules {
  Terminal: new (options?: Record<string, unknown>) => XtermTerminalLike;
  FitAddon: new () => XtermFitAddonLike;
  WebglAddon: (new () => XtermWebglAddonLike) | null;
}
