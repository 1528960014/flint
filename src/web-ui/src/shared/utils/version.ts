import type { VersionInfo, AboutInfo } from '../types/version';
import { i18nService } from '@/infrastructure/i18n';

declare const __FLINT_BUILD_VERSION_INFO__: Partial<VersionInfo> | undefined;

const PLACEHOLDER_VERSION = '0.0.0';
const MIN_VALID_BUILD_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
const NOT_AVAILABLE_FALLBACK = '—';

// 通过 Vite eager glob 静态内联构建期生成的 src/generated/version.ts：
// - Electron file:// / app.asar 打包态无需任何运行时 fetch('/version.json')
// - 即便 gitignored 的生成文件在全新检出中暂未生成，tsc --noEmit 也不会报找不到模块
const generatedVersionModules = import.meta.glob<{ VERSION_INFO?: Partial<VersionInfo> }>(
  '../../generated/version.ts',
  { eager: true },
);

const GENERATED_VERSION_INFO: Partial<VersionInfo> | null =
  Object.values(generatedVersionModules)[0]?.VERSION_INFO ?? null;

const BUILD_DEFINED_VERSION_INFO: Partial<VersionInfo> | null =
  typeof __FLINT_BUILD_VERSION_INFO__ !== 'undefined' ? __FLINT_BUILD_VERSION_INFO__ : null;

function normalizeBuildEnv(value?: unknown): VersionInfo['buildEnv'] {
  if (value === 'development' || value === 'production' || value === 'preview') {
    return value;
  }
  return import.meta.env.DEV ? 'development' : 'production';
}

function normalizeReleaseChannel(value?: unknown): VersionInfo['releaseChannel'] {
  if (value === 'stable' || value === 'beta' || value === 'nightly') {
    return value;
  }
  return 'stable';
}

function normalizeOptionalText(value?: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isPlaceholderVersion(version?: string | null): boolean {
  if (typeof version !== 'string') {
    return true;
  }
  const normalized = version.trim().replace(/^v/i, '');
  return normalized.length === 0 || normalized === PLACEHOLDER_VERSION;
}

export function isValidBuildDate(buildDate?: string | null): boolean {
  if (typeof buildDate !== 'string') {
    return false;
  }
  const trimmed = buildDate.trim();
  if (!trimmed) {
    return false;
  }
  const timestamp = Date.parse(trimmed);
  return Number.isFinite(timestamp) && timestamp >= MIN_VALID_BUILD_TIMESTAMP_MS;
}

function normalizeBuildTimestamp(rawTimestamp: unknown, validBuildDate: string): number {
  if (
    typeof rawTimestamp === 'number'
    && Number.isFinite(rawTimestamp)
    && rawTimestamp >= MIN_VALID_BUILD_TIMESTAMP_MS
  ) {
    return rawTimestamp;
  }
  if (validBuildDate) {
    const parsed = Date.parse(validBuildDate);
    if (Number.isFinite(parsed) && parsed >= MIN_VALID_BUILD_TIMESTAMP_MS) {
      return parsed;
    }
  }
  return 0;
}

const DEFAULT_VERSION_INFO: VersionInfo = {
  name: 'Flint',
  version: PLACEHOLDER_VERSION,
  buildDate: '',
  buildTimestamp: 0,
  isDev: import.meta.env.DEV,
  buildEnv: normalizeBuildEnv(import.meta.env.MODE),
  releaseChannel: 'stable',
};

function normalizeVersionInfo(raw: Partial<VersionInfo>): VersionInfo {
  const validBuildDate = isValidBuildDate(raw.buildDate) ? raw.buildDate!.trim() : '';
  const buildTimestamp = normalizeBuildTimestamp(raw.buildTimestamp, validBuildDate);
  const name = normalizeOptionalText(raw.name) ?? DEFAULT_VERSION_INFO.name;
  const version = normalizeOptionalText(raw.version) ?? DEFAULT_VERSION_INFO.version;
  const buildEnv = normalizeBuildEnv(raw.buildEnv);
  const isDev = typeof raw.isDev === 'boolean' ? raw.isDev : buildEnv === 'development';

  return {
    name,
    version,
    buildDate: validBuildDate,
    buildTimestamp,
    gitCommit: normalizeOptionalText(raw.gitCommit),
    gitCommitFull: normalizeOptionalText(raw.gitCommitFull),
    gitBranch: normalizeOptionalText(raw.gitBranch),
    isDev,
    buildEnv,
    releaseChannel: normalizeReleaseChannel(raw.releaseChannel),
  };
}

function isUsableVersionInfo(raw?: Partial<VersionInfo> | null): raw is Partial<VersionInfo> {
  if (!raw || typeof raw !== 'object') {
    return false;
  }
  return (
    !isPlaceholderVersion(raw.version)
    || isValidBuildDate(raw.buildDate)
    || Boolean(normalizeOptionalText(raw.gitCommit))
    || Boolean(normalizeOptionalText(raw.gitBranch))
  );
}

function extractComparableTimestamp(raw?: Partial<VersionInfo> | null): number {
  if (!raw) {
    return 0;
  }
  const validDate = isValidBuildDate(raw.buildDate) ? raw.buildDate!.trim() : '';
  return normalizeBuildTimestamp(raw.buildTimestamp, validDate);
}

function pickStaticBuildMetadata(
  generatedMetadata?: Partial<VersionInfo> | null,
  buildMetadata?: Partial<VersionInfo> | null,
): Partial<VersionInfo> | null {
  const hasGenerated = isUsableVersionInfo(generatedMetadata);
  const hasBuild = isUsableVersionInfo(buildMetadata);

  if (hasGenerated && hasBuild) {
    if (isPlaceholderVersion(generatedMetadata.version) && !isPlaceholderVersion(buildMetadata.version)) {
      return buildMetadata;
    }
    const generatedTs = extractComparableTimestamp(generatedMetadata);
    const buildTs = extractComparableTimestamp(buildMetadata);
    if (buildTs > generatedTs) {
      return buildMetadata;
    }
    return generatedMetadata;
  }

  if (hasGenerated) {
    return generatedMetadata;
  }
  if (hasBuild) {
    return buildMetadata;
  }
  return null;
}

export interface VersionInfoSources {
  runtimeInjected?: Partial<VersionInfo> | null;
  generatedMetadata?: Partial<VersionInfo> | null;
  buildMetadata?: Partial<VersionInfo> | null;
}

export function resolveVersionInfo(sources: VersionInfoSources = {}): VersionInfo {
  if (isUsableVersionInfo(sources.runtimeInjected)) {
    return normalizeVersionInfo(sources.runtimeInjected);
  }

  const staticMetadata = pickStaticBuildMetadata(
    sources.generatedMetadata,
    sources.buildMetadata,
  );
  if (staticMetadata) {
    return normalizeVersionInfo(staticMetadata);
  }

  return DEFAULT_VERSION_INFO;
}

let cachedRuntimeSource: unknown = Symbol('uninitialized');
let cachedVersionInfo: VersionInfo | null = null;

export function resetVersionInfoCacheForTests(): void {
  cachedRuntimeSource = Symbol('uninitialized');
  cachedVersionInfo = null;
}

export function getVersionInfo(): VersionInfo {
  const runtimeInjected =
    typeof window !== 'undefined'
      ? (window as Window & { __VERSION_INFO__?: Partial<VersionInfo> }).__VERSION_INFO__
      : undefined;

  if (cachedVersionInfo && cachedRuntimeSource === runtimeInjected) {
    return cachedVersionInfo;
  }

  cachedRuntimeSource = runtimeInjected;
  cachedVersionInfo = resolveVersionInfo({
    runtimeInjected,
    generatedMetadata: GENERATED_VERSION_INFO,
    buildMetadata: BUILD_DEFINED_VERSION_INFO,
  });
  return cachedVersionInfo;
}

export function resolveEffectiveVersion(
  versionInfo: VersionInfo,
  ...runtimeVersions: Array<string | null | undefined>
): string {
  for (const candidate of runtimeVersions) {
    if (candidate && !isPlaceholderVersion(candidate)) {
      return candidate.trim();
    }
  }
  return normalizeOptionalText(versionInfo.version) ?? PLACEHOLDER_VERSION;
}

export function formatVersion(version: string, isDev: boolean): string {
  if (isDev) {
    return `${version}-dev`;
  }
  return version;
}

export function formatDisplayedVersion(
  versionInfo: VersionInfo,
  nativeVersion: string | null,
  nativeRuntime: boolean,
  frontendDev: boolean,
): string {
  const version = resolveEffectiveVersion(versionInfo, nativeVersion);
  const isDev = nativeRuntime ? frontendDev : versionInfo.isDev;
  return formatVersion(version, isDev);
}

function getNotAvailableLabel(): string {
  try {
    const translated = i18nService?.t?.('common:about.notAvailable');
    if (
      typeof translated === 'string'
      && translated.trim().length > 0
      && translated !== 'common:about.notAvailable'
      && translated !== 'about.notAvailable'
    ) {
      return translated;
    }
  } catch {
    // Fall back to em dash when i18n service is unavailable.
  }
  return NOT_AVAILABLE_FALLBACK;
}

export function formatBuildDate(buildDate?: string | null): string {
  if (!isValidBuildDate(buildDate)) {
    return getNotAvailableLabel();
  }
  const normalizedDate = buildDate!.trim();
  try {
    const date = new Date(normalizedDate);
    const formatted = i18nService?.formatDate?.(date, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    return formatted || normalizedDate;
  } catch (_error) {
    return normalizedDate;
  }
}

export function getRelativeTime(buildTimestamp: number): string {
  if (!Number.isFinite(buildTimestamp) || buildTimestamp < MIN_VALID_BUILD_TIMESTAMP_MS) {
    return getNotAvailableLabel();
  }

  const now = Date.now();
  const diff = now - buildTimestamp;

  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const months = Math.floor(days / 30);
  const years = Math.floor(days / 365);

  if (years > 0) return i18nService.t('common:time.yearsAgo', { count: years });
  if (months > 0) return i18nService.t('common:time.monthsAgo', { count: months });
  if (days > 0) return i18nService.t('common:time.daysAgo', { count: days });
  if (hours > 0) return i18nService.t('common:time.hoursAgo', { count: hours });
  if (minutes > 0) return i18nService.t('common:time.minutesAgo', { count: minutes });
  return i18nService.t('common:time.just_now');
}

export function getAboutInfo(): AboutInfo {
  const versionInfo = getVersionInfo();

  return {
    version: versionInfo,
    license: {
      type: 'MIT',
      text: 'MIT License - Copyright (c) 2025 CWing, 2026 YunMengXue42 / Flint Contributors',
      url: 'https://opensource.org/licenses/MIT',
    },
    links: {
      homepage: 'https://github.com/YunMengXue42/flint',
      repository: 'https://github.com/YunMengXue42/flint',
      documentation: 'https://github.com/YunMengXue42/flint/tree/main/docs',
      issues: 'https://github.com/YunMengXue42/flint/issues',
    },
  };
}
