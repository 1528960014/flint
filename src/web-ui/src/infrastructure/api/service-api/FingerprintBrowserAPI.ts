import { api } from './ApiClient';

export type KernelSource = 'bundled' | 'managedRelease' | 'localImport';

export type LaunchMode = 'login' | 'cdp';

/** Browser engine backing the managed fingerprint browser kernel. */
export type BrowserEngineKind = 'camoufox' | 'chromium';

export interface FingerprintProfile {
  id: string;
  name: string;
  description: string;
  seed: number;
  platform?: string | null;
  platformVersion?: string | null;
  brand: string;
  brandVersion?: string | null;
  hardwareConcurrency?: number | null;
  timezone?: string | null;
  lang?: string | null;
  acceptLang?: string | null;
  proxyServer?: string | null;
  disableSpoofing: string[];
  createdAt: string;
  updatedAt: string;
}

export interface FingerprintProfileUpsert {
  id?: string;
  name: string;
  description?: string;
  seed?: number;
  platform?: string;
  platformVersion?: string;
  brand?: string;
  brandVersion?: string;
  hardwareConcurrency?: number;
  timezone?: string;
  lang?: string;
  acceptLang?: string;
  proxyServer?: string;
  disableSpoofing?: string[];
}

export interface RunningBrowserInstance {
  profileId: string;
  profileName: string;
  pid: number;
  mode: LaunchMode;
  headed: boolean;
  cdpPort?: number | null;
  cdpUrl?: string | null;
  wsEndpoint?: string | null;
  engine?: BrowserEngineKind | null;
  /** WebDriver BiDi endpoint for camoufox instances (absent for chromium). */
  bidiUrl?: string | null;
  /** `"bidi"` for camoufox instances, `"cdp"` for chromium instances. */
  protocol?: string | null;
  userDataDir: string;
  startedAt: string;
}

export interface PreviewTargetInfo {
  profileId: string;
  cdpPort: number;
  cdpUrl: string;
  targetId: string;
  pageWsUrl: string;
  url: string;
  title: string;
}

export interface FingerprintBrowserDownloadProgress {
  phase: 'resolving' | 'downloading' | 'extracting' | 'completed' | 'error' | string;
  version?: string | null;
  downloadedBytes: number;
  totalBytes?: number | null;
  percent?: number | null;
  message?: string | null;
}

export interface FingerprintBrowserStatus {
  enabled: boolean;
  useWithSlipwing: boolean;
  installed: boolean;
  kernelSource?: KernelSource | null;
  kernelVersion?: string | null;
  executablePath?: string | null;
  customExecutablePath?: string | null;
  downloadMirrorPrefix?: string | null;
  runtimeDir: string;
  profilesDir: string;
  defaultProfileId: string;
  slipwingInjected: boolean;
  installing: boolean;
  profiles: FingerprintProfile[];
  runningInstances: RunningBrowserInstance[];
  /** Engine actually backing the running kernel (may be the fallback). */
  engine?: BrowserEngineKind | null;
  /** Engine the user configured; differs from `engine` while a fallback is active. */
  configuredEngine?: BrowserEngineKind | null;
  /** Idle recycle timeout from config (0 = disabled). */
  idleTimeoutSecs?: number | null;
  error?: string | null;
}

export const FINGERPRINT_BROWSER_PROGRESS_EVENT = 'fingerprint-browser:download-progress';

export const fingerprintBrowserAPI = {
  getStatus(): Promise<FingerprintBrowserStatus> {
    return api.invoke<FingerprintBrowserStatus>('fingerprint_browser_get_status');
  },

  install(mirrorPrefix?: string): Promise<FingerprintBrowserStatus> {
    // Downloading and extracting large browser kernels (~1.3 GiB) easily exceeds
    // ApiClient's 30s default deadline and must never be auto-retried on failure.
    return api.invoke<FingerprintBrowserStatus>(
      'fingerprint_browser_install',
      { request: mirrorPrefix ? { mirrorPrefix } : {} },
      { timeout: 0, retries: 0 },
    );
  },

  importLocal(path: string, engine?: BrowserEngineKind): Promise<FingerprintBrowserStatus> {
    return api.invoke<FingerprintBrowserStatus>('fingerprint_browser_import_local', {
      request: engine ? { path, engine } : { path },
    });
  },

  uninstall(clearCustomPath = false): Promise<FingerprintBrowserStatus> {
    return api.invoke<FingerprintBrowserStatus>('fingerprint_browser_uninstall', {
      request: { clearCustomPath },
    });
  },

  updateSettings(patch: {
    enabled?: boolean;
    useWithSlipwing?: boolean;
    downloadMirrorPrefix?: string | null;
    engine?: BrowserEngineKind;
    idleTimeoutSecs?: number;
  }): Promise<FingerprintBrowserStatus> {
    return api.invoke<FingerprintBrowserStatus>('fingerprint_browser_update_settings', {
      request: patch,
    });
  },

  upsertProfile(profile: FingerprintProfileUpsert): Promise<FingerprintProfile> {
    return api.invoke<FingerprintProfile>('fingerprint_browser_upsert_profile', {
      request: profile,
    });
  },

  deleteProfile(profileId: string, removeDataDir = true): Promise<FingerprintBrowserStatus> {
    return api.invoke<FingerprintBrowserStatus>('fingerprint_browser_delete_profile', {
      request: { profileId, removeDataDir },
    });
  },

  setDefaultProfile(profileId: string): Promise<FingerprintBrowserStatus> {
    return api.invoke<FingerprintBrowserStatus>('fingerprint_browser_set_default_profile', {
      request: { profileId },
    });
  },

  launchProfile(options: {
    profileId?: string;
    mode?: LaunchMode;
    headed?: boolean;
    url?: string;
  }): Promise<RunningBrowserInstance> {
    return api.invoke<RunningBrowserInstance>('fingerprint_browser_launch_profile', {
      request: options,
    });
  },

  stopProfile(profileId: string): Promise<boolean> {
    return api.invoke<boolean>('fingerprint_browser_stop_profile', {
      request: { profileId },
    });
  },

  openRuntimeDir(): Promise<string> {
    return api.invoke<string>('fingerprint_browser_open_runtime_dir');
  },

  openPreviewTarget(options: {
    profileId?: string;
    url: string;
    targetId?: string;
  }): Promise<PreviewTargetInfo> {
    return api.invoke<PreviewTargetInfo>('fingerprint_browser_open_preview_target', {
      request: options,
    });
  },

  closePreviewTarget(profileId: string, targetId: string): Promise<boolean> {
    return api.invoke<boolean>('fingerprint_browser_close_preview_target', {
      request: { profileId, targetId },
    });
  },
};
