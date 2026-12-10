import { FLINT_OBSIDIAN_COLORS as fallback } from '@/tokens/skin/builtinSkins';
import type { LoadedXtermModules, XtermTheme } from '../types';

let cachedXtermPromise: Promise<LoadedXtermModules> | null = null;
let customXtermLoaderForTest: (() => Promise<LoadedXtermModules>) | null = null;

export function buildFlintXtermTheme(): XtermTheme {
  const palette = typeof document === 'undefined' ? undefined : document.defaultView?.getComputedStyle(document.documentElement);
  const readVar = (name: string, backup: string) => palette?.getPropertyValue(name).trim() || backup;
  const bg = readVar('--flint-term-bg', fallback.terminalBackground);
  const fg = readVar('--flint-term-fg', fallback.terminalForeground);
  const accent = readVar('--flint-accent', fallback.accent);
  const selection = readVar('--flint-selection', fallback.selection);
  const muted = readVar('--flint-text-muted', fallback.textMuted);
  const danger = readVar('--flint-danger', fallback.danger);
  const success = readVar('--flint-success', fallback.success);
  const warning = readVar('--flint-warning', fallback.warning);
  const info = readVar('--flint-info', fallback.info);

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

/** Don't rasterize a glyph atlas in software when the DOM renderer can paint
 * the same cells directly. Probe once per module load and release the small
 * context immediately; never record GPU identifiers or touch the real PTY. */
function acceleratedContext(): boolean {
  if (typeof document === 'undefined') return false;
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true });
    if (!gl) return false;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return !info || !/swiftshader|llvmpipe|software rasterizer|microsoft basic render/i.test(
      String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)));
  } catch { return false; }
  finally { gl?.getExtension('WEBGL_lose_context')?.loseContext(); }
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
      acceleratedContext() ? import('@xterm/addon-webgl').catch(() => null) : Promise.resolve(null),
      import('@xterm/xterm/css/xterm.css').catch(() => null),
    ]).then(([xtermMod, fitMod, webglMod]) => ({
      Terminal: xtermMod.Terminal as unknown as LoadedXtermModules['Terminal'],
      FitAddon: fitMod.FitAddon as unknown as LoadedXtermModules['FitAddon'],
      WebglAddon: webglMod
        ? (webglMod.WebglAddon as unknown as LoadedXtermModules['WebglAddon'])
        : null,
    })).catch(err => {
      cachedXtermPromise = null;
      throw err;
    });
  }
  return cachedXtermPromise;
}

/** Test-only hook to inject deterministic mock xterm modules. */
export function __setXtermLoaderForTest(loader: (() => Promise<LoadedXtermModules>) | null): void {
  customXtermLoaderForTest = loader;
  cachedXtermPromise = null;
}
