import { FLINT_OBSIDIAN_COLORS as fallback } from '@/tokens/skin/builtinSkins';
import type { MonacoModule, MonacoThemeData } from '../types';

export const FLINT_MONACO_THEME_NAME = 'flint-21-role';

let cachedMonacoPromise: Promise<MonacoModule> | null = null;
let customLoaderForTests: (() => Promise<MonacoModule>) | null = null;

const EXT_LANGUAGE_MAP: Readonly<Record<string, string>> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  rs: 'rust',
  py: 'python',
  go: 'go',
  md: 'markdown',
  markdown: 'markdown',
  css: 'css',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  svg: 'xml',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ps1: 'powershell',
  sql: 'sql',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
  dockerfile: 'dockerfile',
};

export function inferMonacoLanguage(filePath?: string | null): string {
  if (!filePath) return 'plaintext';
  const base = filePath.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
  if (base === 'dockerfile') return 'dockerfile';
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) return 'plaintext';
  const ext = base.slice(dotIdx + 1);
  return EXT_LANGUAGE_MAP[ext] ?? 'plaintext';
}

function readCssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallback;
  const val = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

function normalizeHex(color: string, fallback: string): string {
  const c = color.trim();
  if (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(c)) return c;
  if (/^#[0-9a-fA-F]{3}$/.test(c)) {
    return `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}`;
  }
  const rgb = c.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgb) {
    const toHex = (n: string) => Math.min(255, Math.max(0, Number(n))).toString(16).padStart(2, '0');
    return `#${toHex(rgb[1] ?? '0')}${toHex(rgb[2] ?? '0')}${toHex(rgb[3] ?? '0')}`;
  }
  return fallback;
}

function isDarkHex(hex: string): boolean {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) || 0;
  const g = parseInt(clean.slice(2, 4), 16) || 0;
  const b = parseInt(clean.slice(4, 6), 16) || 0;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
}

const stripHash = (hex: string): string => hex.replace(/^#/, '');

export function buildFlintMonacoTheme(): MonacoThemeData {
  const canvas = normalizeHex(readCssVar('--flint-code-bg', fallback.codeBackground), fallback.codeBackground);
  const surface = normalizeHex(readCssVar('--flint-surface', fallback.surface), fallback.surface);
  const surfaceElevated = normalizeHex(readCssVar('--flint-surface-elevated', fallback.surfaceElevated), fallback.surfaceElevated);
  const text = normalizeHex(readCssVar('--flint-text', fallback.text), fallback.text);
  const textMuted = normalizeHex(readCssVar('--flint-text-muted', fallback.textMuted), fallback.textMuted);
  const border = normalizeHex(readCssVar('--flint-border', fallback.border), fallback.border);
  const accent = normalizeHex(readCssVar('--flint-accent', fallback.accent), fallback.accent);
  const selection = normalizeHex(readCssVar('--flint-selection', fallback.selection), fallback.selection);
  const success = normalizeHex(readCssVar('--flint-success', fallback.success), fallback.success);
  const warning = normalizeHex(readCssVar('--flint-warning', fallback.warning), fallback.warning);
  const danger = normalizeHex(readCssVar('--flint-danger', fallback.danger), fallback.danger);
  const info = normalizeHex(readCssVar('--flint-info', fallback.info), fallback.info);

  const dark = isDarkHex(canvas);
  return {
    base: dark ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [
      { token: 'comment', foreground: stripHash(textMuted), fontStyle: 'italic' },
      { token: 'keyword', foreground: stripHash(accent) },
      { token: 'string', foreground: stripHash(success) },
      { token: 'number', foreground: stripHash(warning) },
      { token: 'type', foreground: stripHash(info) },
      { token: 'identifier', foreground: stripHash(text) },
    ],
    colors: {
      'editor.background': canvas,
      'editor.foreground': text,
      'editorLineNumber.foreground': textMuted,
      'editorLineNumber.activeForeground': text,
      'editorCursor.foreground': accent,
      'editor.selectionBackground': selection,
      'editor.lineHighlightBackground': surface,
      'editorWidget.background': surfaceElevated,
      'editorWidget.border': border,
      'editorGutter.background': canvas,
      'diffEditor.insertedTextBackground': `${success}22`,
      'diffEditor.removedTextBackground': `${danger}22`,
      'focusBorder': accent,
    },
  };
}

export function applyFlintMonacoTheme(monaco: MonacoModule): MonacoThemeData {
  const theme = buildFlintMonacoTheme();
  monaco.editor.defineTheme(FLINT_MONACO_THEME_NAME, theme);
  monaco.editor.setTheme(FLINT_MONACO_THEME_NAME);
  return theme;
}

function ensureMonacoEnvironment(): void {
  const globalScope = globalThis as unknown as {
    MonacoEnvironment?: { getWorker?: (moduleId: string, label: string) => Worker };
  };
  if (globalScope.MonacoEnvironment?.getWorker) return;
  globalScope.MonacoEnvironment = {
    getWorker() {
      // Lightweight fallback worker keeps Monaco functional without shipping multi-MB eager worker assets.
      if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
        const blob = new Blob(['self.onmessage = () => {};'], { type: 'application/javascript' });
        return new Worker(URL.createObjectURL(blob));
      }
      return {} as Worker;
    },
  };
}

/**
 * Dynamically lazy-loads native `monaco-editor` (strictly zero static imports)
 * and synchronizes Flint's 21-Role skin tokens.
 */
export function loadMonaco(): Promise<MonacoModule> {
  if (customLoaderForTests) {
    return customLoaderForTests().then(mod => {
      applyFlintMonacoTheme(mod);
      return mod;
    });
  }
  if (!cachedMonacoPromise) {
    ensureMonacoEnvironment();
    cachedMonacoPromise = import('monaco-editor/esm/vs/editor/editor.main.js').then(raw => {
      const mod = raw as unknown as MonacoModule;
      applyFlintMonacoTheme(mod);
      return mod;
    }).catch(err => { cachedMonacoPromise = null; throw err; });
  }
  return cachedMonacoPromise;
}

/** Test-only hook to inject a deterministic mock Monaco module. */
export function __setMonacoLoaderForTest(loader: (() => Promise<MonacoModule>) | null): void {
  customLoaderForTests = loader;
  cachedMonacoPromise = null;
}
