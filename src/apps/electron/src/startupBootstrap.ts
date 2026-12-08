import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BOOTSTRAP_ARG_PREFIX,
  decodeBootstrapArg,
  type StartupAppearanceEntry,
  type StartupBootstrapPayload,
} from './protocol.ts';
import { resolveFlintDataDir } from './windows.ts';

export {
  BOOTSTRAP_ARG_PREFIX,
  decodeBootstrapArg,
  type StartupAppearanceEntry,
  type StartupBootstrapPayload,
};

export const WINDOWS_SYSTEM_BACKDROP_MIN_BUILD = 22621;
export const DEFAULT_LIGHT_APPEARANCE_ID = 'flint-paper';
export const DEFAULT_DARK_APPEARANCE_ID = 'flint-obsidian';

/**
 * Mirrors `src/apps/desktop/src/generated/startup_appearance_bootstrap.json`
 * so Electron resolves first-paint colors identically to Tauri before React boots.
 */
export const STARTUP_APPEARANCES: readonly StartupAppearanceEntry[] = [
  {
    id: 'flint-paper',
    bgPrimary: '#efeee9',
    bgSecondary: '#f2f1ec',
    bgScene: '#f8f7f4',
    isLight: true,
    textPrimary: '#1f1e1c',
    textMuted: '#57534c',
    accentColor: '#a34612',
  },
  {
    id: 'flint-obsidian',
    bgPrimary: '#171614',
    bgSecondary: '#23221f',
    bgScene: '#1e1d1b',
    isLight: false,
    textPrimary: '#eceae6',
    textMuted: '#aba69e',
    accentColor: '#e89b52',
  },
  {
    id: 'flint-prism-obsidian',
    bgPrimary: '#09090b',
    bgSecondary: '#151519',
    bgScene: '#0e0e11',
    isLight: false,
    textPrimary: '#f2f2f5',
    textMuted: '#9898a6',
    accentColor: '#5b89d6',
  },
  {
    id: 'flint-prism-warm',
    bgPrimary: '#10100f',
    bgSecondary: '#1b1b19',
    bgScene: '#141413',
    isLight: false,
    textPrimary: '#f3f1ec',
    textMuted: '#a6a196',
    accentColor: '#d99252',
  },
  {
    id: 'flint-prism-crystal',
    bgPrimary: '#e8eef6',
    bgSecondary: '#ffffff',
    bgScene: '#f4f7fb',
    isLight: true,
    textPrimary: '#0f172a',
    textMuted: '#52627a',
    accentColor: '#2563eb',
  },
  {
    id: 'flint-prism-alabaster',
    bgPrimary: '#ebe6dc',
    bgSecondary: '#fcfbf7',
    bgScene: '#f6f4ee',
    isLight: true,
    textPrimary: '#1d1b18',
    textMuted: '#5e584e',
    accentColor: '#9e5422',
  },
  {
    id: 'openbitfun-light',
    bgPrimary: '#f8f8f9',
    bgSecondary: '#ffffff',
    bgScene: '#ffffff',
    isLight: true,
    textPrimary: 'rgba(0, 0, 0, 0.80)',
    textMuted: '#6a6a6a',
    accentColor: '#101a27',
  },
  {
    id: 'openbitfun-monochrome',
    bgPrimary: '#1c1c1f',
    bgSecondary: '#262626',
    bgScene: '#ffffff',
    isLight: true,
    textPrimary: '#f3f3f5',
    textMuted: '#858585',
    accentColor: '#f3f3f5',
  },
  {
    id: 'openbitfun-slate',
    bgPrimary: '#1c1c1f',
    bgSecondary: '#262626',
    bgScene: '#262626',
    isLight: false,
    textPrimary: '#e8e8e8',
    textMuted: '#a1a1aa',
    accentColor: '#94a3b8',
  },
  {
    id: 'openbitfun-dark',
    bgPrimary: '#0e0e10',
    bgSecondary: '#1c1c1f',
    bgScene: '#1c1c1f',
    isLight: false,
    textPrimary: '#e8e8e8',
    textMuted: '#858585',
    accentColor: '#60a5fa',
  },
  {
    id: 'openbitfun-midnight',
    bgPrimary: '#1c1c1f',
    bgSecondary: '#313335',
    bgScene: '#2b2d30',
    isLight: false,
    textPrimary: '#c8c8c8',
    textMuted: '#a1a1aa',
    accentColor: '#60a5fa',
  },
  {
    id: 'openbitfun-china-style',
    bgPrimary: '#f0ede0',
    bgSecondary: '#faf8f0',
    bgScene: '#faf8f0',
    isLight: true,
    textPrimary: '#1c1c1f',
    textMuted: '#6a6a6a',
    accentColor: '#2e5e8a',
  },
  {
    id: 'openbitfun-china-night',
    bgPrimary: '#1c1c1f',
    bgSecondary: '#313335',
    bgScene: '#262626',
    isLight: false,
    textPrimary: '#e8e8e8',
    textMuted: '#a1a1aa',
    accentColor: '#73a5cc',
  },
  {
    id: 'openbitfun-cyber',
    bgPrimary: '#0e0e10',
    bgSecondary: '#1c1c1f',
    bgScene: '#1c1c1f',
    isLight: false,
    textPrimary: '#e0f2ff',
    textMuted: '#7fadcc',
    accentColor: '#00e6ff',
  },
  {
    id: 'openbitfun-tokyo-night',
    bgPrimary: '#1a1b26',
    bgSecondary: '#2f334d',
    bgScene: '#24283b',
    isLight: false,
    textPrimary: '#c0caf5',
    textMuted: '#9aa5ce',
    accentColor: '#7aa2f7',
  },
];

const APPEARANCES_BY_ID = new Map<string, StartupAppearanceEntry>(
  STARTUP_APPEARANCES.map(entry => [entry.id, entry]),
);

export function getBuiltinStartupAppearance(id: string): StartupAppearanceEntry | undefined {
  return APPEARANCES_BY_ID.get(id);
}

export function parseWindowsBuildNumber(release: string = os.release()): number {
  const parts = release.split('.');
  if (parts.length < 3) return 0;
  const build = Number.parseInt(parts[2] ?? '', 10);
  return Number.isFinite(build) && build > 0 ? build : 0;
}

export function isNativeSidebarMaterialAvailable(options?: {
  platform?: NodeJS.Platform;
  release?: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = options?.env ?? process.env;
  if (env.OPENBITFUN_NATIVE_WINDOW_MATERIAL === '0') {
    return false;
  }
  const platform = options?.platform ?? process.platform;
  if (platform === 'darwin') {
    return true;
  }
  if (platform === 'win32') {
    // Windows Electron live Acrylic (`backgroundMaterial: 'acrylic'` + transparent
    // surface) forces full-window DWM recomposition on every animation/scroll frame,
    // causing noticeable UI sluggishness and high GPU/renderer CPU usage. Default to
    // the fast opaque window path on Windows unless explicitly opted in.
    if (env.OPENBITFUN_NATIVE_WINDOW_MATERIAL !== '1') {
      return false;
    }
    return parseWindowsBuildNumber(options?.release) >= WINDOWS_SYSTEM_BACKDROP_MIN_BUILD;
  }
  return false;
}

export interface StartupHostSideEffects {
  preventSleep: boolean | null;
  launchAtLogin: boolean | null;
  locale: string | null;
  loadedFromDisk: boolean;
}

export interface StartupBootstrapState {
  payload: StartupBootstrapPayload;
  sideEffects: StartupHostSideEffects;
}

export function loadStartupBootstrapState(options?: {
  configPath?: string;
  shouldUseDarkColors?: boolean;
  platform?: NodeJS.Platform;
  release?: string;
  env?: NodeJS.ProcessEnv;
}): StartupBootstrapState {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const defaultLight = getBuiltinStartupAppearance(DEFAULT_LIGHT_APPEARANCE_ID)!;
  const defaultDark = getBuiltinStartupAppearance(DEFAULT_DARK_APPEARANCE_ID)!;
  const nativeSidebarMaterial = isNativeSidebarMaterialAvailable({
    platform,
    release: options?.release,
    env,
  });

  const configPath =
    options?.configPath ?? path.join(resolveFlintDataDir(env), 'config', 'app.json');

  let locale = 'zh-CN';
  let selectionId: string | null = null;
  let appearance: StartupAppearanceEntry = options?.shouldUseDarkColors
    ? defaultDark
    : defaultLight;
  let preventSleep: boolean | null = null;
  let launchAtLogin: boolean | null = null;
  let savedLocaleSideEffect: string | null = null;
  let loadedFromDisk = false;

  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object') {
        loadedFromDisk = true;
        const appSection = parsed.app as Record<string, unknown> | undefined;
        const systemSection = parsed.system as Record<string, unknown> | undefined;
        const i18nSection = parsed.i18n as Record<string, unknown> | undefined;
        const appearanceSection = parsed.appearance as Record<string, unknown> | undefined;

        if (typeof appSection?.prevent_sleep === 'boolean') {
          preventSleep = appSection.prevent_sleep;
        }
        if (typeof systemSection?.launch_at_login === 'boolean') {
          launchAtLogin = systemSection.launch_at_login;
        } else if (typeof appSection?.launch_at_login === 'boolean') {
          launchAtLogin = appSection.launch_at_login;
        }

        const savedLocale =
          (typeof appSection?.language === 'string' && appSection.language.trim()) ||
          (typeof i18nSection?.currentLanguage === 'string' &&
            i18nSection.currentLanguage.trim()) ||
          null;
        if (savedLocale) {
          locale = savedLocale;
          savedLocaleSideEffect = savedLocale;
        }

        const rawSelection =
          typeof appearanceSection?.selection === 'string' && appearanceSection.selection.trim()
            ? appearanceSection.selection.trim()
            : 'system';
        selectionId = rawSelection;

        const resolvedId =
          rawSelection === 'system'
            ? options?.shouldUseDarkColors
              ? DEFAULT_DARK_APPEARANCE_ID
              : DEFAULT_LIGHT_APPEARANCE_ID
            : rawSelection;

        const matched = getBuiltinStartupAppearance(resolvedId);
        if (matched) {
          appearance = matched;
        } else {
          appearance = defaultLight;
        }
      }
    }
  } catch {
    // Fall back to safe defaults when app.json is missing or unreadable.
  }

  return {
    payload: {
      appearance,
      appearanceSelection: selectionId,
      locale,
      showStartupWindowControls: platform !== 'darwin',
      nativeSidebarMaterial,
    },
    sideEffects: {
      preventSleep,
      launchAtLogin,
      locale: savedLocaleSideEffect,
      loadedFromDisk,
    },
  };
}

export function loadStartupBootstrapConfig(options?: {
  configPath?: string;
  shouldUseDarkColors?: boolean;
  platform?: NodeJS.Platform;
  release?: string;
  env?: NodeJS.ProcessEnv;
}): StartupBootstrapPayload {
  return loadStartupBootstrapState(options).payload;
}

export function encodeBootstrapArg(payload: StartupBootstrapPayload): string {
  return `${BOOTSTRAP_ARG_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`;
}

function copyDirectoryWithoutOverwrite(sourceDir: string, targetDir: string): number {
  let copiedCount = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of entries) {
    const srcPath = path.join(sourceDir, entry.name);
    const dstPath = path.join(targetDir, entry.name);
    try {
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        copiedCount += copyDirectoryWithoutOverwrite(srcPath, dstPath);
      } else if (entry.isFile()) {
        if (!fs.existsSync(dstPath)) {
          fs.copyFileSync(srcPath, dstPath);
          copiedCount += 1;
        }
      }
    } catch {
      // Ignore individual entry errors so startup is never blocked.
    }
  }
  return copiedCount;
}

/**
 * Mirrors user themes installed under Tauri's legacy AppData identifier
 * (`%APPDATA%/dev.yunmeng.flint/themes`) into Flint's shared themes directory
 * (`%APPDATA%/flint/themes`) without overwriting existing files.
 */
export function syncLegacyThemesDirectory(appDataRoot: string): number {
  if (!appDataRoot) return 0;
  const legacyDir = path.join(appDataRoot, 'dev.yunmeng.flint', 'themes');
  const flintDir = path.join(appDataRoot, 'flint', 'themes');
  try {
    if (!fs.existsSync(legacyDir) || !fs.statSync(legacyDir).isDirectory()) {
      return 0;
    }
    return copyDirectoryWithoutOverwrite(legacyDir, flintDir);
  } catch {
    return 0;
  }
}
