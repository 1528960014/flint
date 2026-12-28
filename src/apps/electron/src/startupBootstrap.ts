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
export const DEFAULT_LIGHT_APPEARANCE_ID = 'flint-prism-alabaster';
export const DEFAULT_DARK_APPEARANCE_ID = 'flint-prism-warm';
export const COOL_LIGHT_APPEARANCE_ID = 'flint-prism-crystal';
export const COOL_DARK_APPEARANCE_ID = 'flint-prism-obsidian';

const LEGACY_APPEARANCE_MIGRATION: Readonly<Record<string, string>> = {
  'flint-paper': 'flint-prism-alabaster',
  'flint-obsidian': 'flint-prism-warm',
  'openbitfun-light': 'flint-prism-crystal',
  'openbitfun-monochrome': 'flint-prism-crystal',
  'openbitfun-china-style': 'flint-prism-alabaster',
  'openbitfun-dark': 'flint-prism-obsidian',
  'openbitfun-slate': 'flint-prism-obsidian',
  'openbitfun-midnight': 'flint-prism-obsidian',
  'openbitfun-cyber': 'flint-prism-obsidian',
  'openbitfun-tokyo-night': 'flint-prism-obsidian',
  'openbitfun-china-night': 'flint-prism-warm',
};

export function migrateLegacyAppearanceId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return trimmed;
  return Object.prototype.hasOwnProperty.call(LEGACY_APPEARANCE_MIGRATION, trimmed)
    ? LEGACY_APPEARANCE_MIGRATION[trimmed]
    : trimmed;
}

/**
 * Mirrors `src/apps/desktop/src/generated/startup_appearance_bootstrap.json`
 * so Electron resolves first-paint colors identically to Tauri before React boots.
 */
export const STARTUP_APPEARANCES: readonly StartupAppearanceEntry[] = [
  {
    id: 'flint-prism-obsidian',
    bgPrimary: '#0b0d12',
    bgSecondary: '#171c26',
    bgScene: '#11151d',
    isLight: false,
    textPrimary: '#e9ecf2',
    textMuted: '#9ea9be',
    accentColor: '#5e92f3',
  },
  {
    id: 'flint-prism-warm',
    bgPrimary: '#120f0c',
    bgSecondary: '#221c17',
    bgScene: '#1a1511',
    isLight: false,
    textPrimary: '#efeae1',
    textMuted: '#b3a594',
    accentColor: '#e08e45',
  },
  {
    id: 'flint-prism-crystal',
    bgPrimary: '#e5ecf5',
    bgSecondary: '#f8fafe',
    bgScene: '#f1f5fb',
    isLight: true,
    textPrimary: '#101828',
    textMuted: '#4c5b73',
    accentColor: '#1e50c6',
  },
  {
    id: 'flint-prism-alabaster',
    bgPrimary: '#eeece6',
    bgSecondary: '#fdfcf9',
    bgScene: '#faf8f4',
    isLight: true,
    textPrimary: '#1c1917',
    textMuted: '#574f47',
    accentColor: '#ab4616',
  },
];

const APPEARANCES_BY_ID = new Map<string, StartupAppearanceEntry>(
  STARTUP_APPEARANCES.map(entry => [entry.id, entry]),
);

export function getBuiltinStartupAppearance(id: string): StartupAppearanceEntry | undefined {
  return APPEARANCES_BY_ID.get(migrateLegacyAppearanceId(id));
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

        const temperature =
          appearanceSection?.temperature === 'cool' || appearanceSection?.temperature === 'warm'
            ? appearanceSection.temperature
            : undefined;

        const resolvedId =
          rawSelection === 'system'
            ? temperature === 'cool'
              ? options?.shouldUseDarkColors
                ? COOL_DARK_APPEARANCE_ID
                : COOL_LIGHT_APPEARANCE_ID
              : options?.shouldUseDarkColors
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
