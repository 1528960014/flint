import type { LoadedXtermModules, XtermTheme } from '../types';

let cachedXtermPromise: Promise<LoadedXtermModules> | null = null;
let customXtermLoaderForTest: (() => Promise<LoadedXtermModules>) | null = null;

function readVar(name: string, fallback: string): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallback;
  const val = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

export function buildFlintXtermTheme(): XtermTheme {
  const bg = readVar('--flint-term-bg', '#171614');
  const fg = readVar('--flint-term-fg', '#eceae6');
  const accent = readVar('--flint-accent', '#e89b52');
  const selection = readVar('--flint-selection', '#3b3228');
  const muted = readVar('--flint-text-muted', '#aba69e');
  const danger = readVar('--flint-danger', '#f28c86');
  const success = readVar('--flint-success', '#73dc99');
  const warning = readVar('--flint-warning', '#ebb96a');
  const info = readVar('--flint-info', '#8eb8fa');

  return {
    background: bg,
    foreground: fg,
    cursor: accent,
    selectionBackground: selection,
    black: bg,
    red: danger,
    green: success,
    yellow: warning,
    blue: info,
    magenta: accent,
    cyan: info,
    white: fg,
    brightBlack: muted,
  };
}

/**
 * Dynamically lazy-loads `@xterm/xterm`, `@xterm/addon-fit`, optional `@xterm/addon-webgl`,
 * and xterm base stylesheet. Strictly zero static `@xterm/*` imports.
 */
export function loadXtermModules(): Promise<LoadedXtermModules> {
  if (customXtermLoaderForTest) {
    return customXtermLoaderForTest();
  }
  if (!cachedXtermPromise) {
    cachedXtermPromise = Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
      import('@xterm/addon-webgl').catch(() => null),
      import('@xterm/xterm/css/xterm.css').catch(() => null),
    ]).then(([xtermMod, fitMod, webglMod]) => ({
      Terminal: xtermMod.Terminal as unknown as LoadedXtermModules['Terminal'],
      FitAddon: fitMod.FitAddon as unknown as LoadedXtermModules['FitAddon'],
      WebglAddon: webglMod
        ? (webglMod.WebglAddon as unknown as LoadedXtermModules['WebglAddon'])
        : null,
    }));
  }
  return cachedXtermPromise;
}

/** Test-only hook to inject deterministic mock xterm modules. */
export function __setXtermLoaderForTest(loader: (() => Promise<LoadedXtermModules>) | null): void {
  customXtermLoaderForTest = loader;
  cachedXtermPromise = null;
}
