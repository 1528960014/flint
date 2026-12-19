import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VersionInfo } from '../types/version';
import {
  formatBuildDate,
  formatDisplayedVersion,
  getRelativeTime,
  getVersionInfo,
  isPlaceholderVersion,
  isValidBuildDate,
  resetVersionInfoCacheForTests,
  resolveEffectiveVersion,
  resolveVersionInfo,
} from './version';

const productionInfo: VersionInfo = {
  name: 'Flint',
  version: '1.1.0',
  buildDate: '2026-12-18T05:10:00.000Z',
  buildTimestamp: Date.parse('2026-12-18T05:10:00.000Z'),
  gitCommit: 'abcdef1',
  gitCommitFull: 'abcdef1234567890abcdef1234567890abcdef12',
  gitBranch: 'main',
  buildEnv: 'production',
  releaseChannel: 'stable',
  isDev: false,
};

afterEach(() => {
  vi.unstubAllGlobals();
  resetVersionInfoCacheForTests();
});

describe('formatDisplayedVersion & resolveEffectiveVersion', () => {
  it('uses the native package version without a dev suffix in production', () => {
    expect(formatDisplayedVersion(productionInfo, '1.2.3', true, false)).toBe('1.2.3');
  });

  it('marks a native development runtime as dev', () => {
    expect(formatDisplayedVersion(productionInfo, '1.2.3', true, true)).toBe('1.2.3-dev');
  });

  it('uses generated metadata for the web surface', () => {
    const developmentInfo = { ...productionInfo, isDev: true, buildEnv: 'development' as const };
    expect(formatDisplayedVersion(developmentInfo, null, false, false)).toBe('1.1.0-dev');
  });

  it('ignores placeholder 0.0.0 runtime versions and keeps valid fallback version', () => {
    expect(resolveEffectiveVersion(productionInfo, '0.0.0', '')).toBe('1.1.0');
    expect(formatDisplayedVersion(productionInfo, '0.0.0', true, false)).toBe('1.1.0');
  });

  it('prefers valid runtime version over placeholder build metadata', () => {
    const placeholderInfo: VersionInfo = { ...productionInfo, version: '0.0.0' };
    expect(resolveEffectiveVersion(placeholderInfo, null, '1.1.0')).toBe('1.1.0');
    expect(isPlaceholderVersion('0.0.0')).toBe(true);
    expect(isPlaceholderVersion('v0.0.0')).toBe(true);
    expect(isPlaceholderVersion('1.1.0')).toBe(false);
  });
});

describe('resolveVersionInfo & getVersionInfo', () => {
  it('prefers valid window.__VERSION_INFO__ when injected', () => {
    const resolved = resolveVersionInfo({
      runtimeInjected: {
        name: 'Flint',
        version: '1.1.0',
        buildDate: '2026-12-18T05:10:00.000Z',
        gitCommit: '1234567',
        gitBranch: 'release/1.1',
      },
      generatedMetadata: { ...productionInfo, version: '1.0.12' },
    });

    expect(resolved.version).toBe('1.1.0');
    expect(resolved.gitCommit).toBe('1234567');
    expect(resolved.gitBranch).toBe('release/1.1');
    expect(resolved.buildTimestamp).toBe(Date.parse('2026-12-18T05:10:00.000Z'));
  });

  it('falls back to static generated metadata when window.__VERSION_INFO__ is absent', () => {
    const resolved = resolveVersionInfo({
      runtimeInjected: undefined,
      generatedMetadata: productionInfo,
      buildMetadata: null,
    });

    expect(resolved.version).toBe('1.1.0');
    expect(resolved.buildDate).toBe('2026-12-18T05:10:00.000Z');
    expect(resolved.gitCommit).toBe('abcdef1');
    expect(resolved.gitBranch).toBe('main');
  });

  it('ignores broken 0.0.0 + Epoch 0 runtime injection and falls back to static build metadata', () => {
    const resolved = resolveVersionInfo({
      runtimeInjected: {
        name: 'Flint',
        version: '0.0.0',
        buildDate: new Date(0).toISOString(),
        buildTimestamp: 0,
      },
      generatedMetadata: null,
      buildMetadata: productionInfo,
    });

    expect(resolved.version).toBe('1.1.0');
    expect(resolved.buildDate).toBe('2026-12-18T05:10:00.000Z');
    expect(resolved.gitCommit).toBe('abcdef1');
    expect(resolved.gitBranch).toBe('main');
  });

  it('prefers fresher build-defined metadata when static generated metadata is stale', () => {
    const staleGenerated: VersionInfo = {
      ...productionInfo,
      version: '1.0.12',
      buildDate: '2026-12-16T13:51:45.601Z',
      buildTimestamp: Date.parse('2026-12-16T13:51:45.601Z'),
      gitCommit: 'df345ac',
    };
    const resolved = resolveVersionInfo({
      runtimeInjected: null,
      generatedMetadata: staleGenerated,
      buildMetadata: productionInfo,
    });

    expect(resolved.version).toBe('1.1.0');
    expect(resolved.gitCommit).toBe('abcdef1');
  });

  it('never falls back to Epoch 0 buildDate even when all metadata sources are absent', () => {
    const resolved = resolveVersionInfo({
      runtimeInjected: null,
      generatedMetadata: null,
      buildMetadata: null,
    });

    expect(resolved.buildDate).toBe('');
    expect(resolved.buildTimestamp).toBe(0);
    expect(formatBuildDate(resolved.buildDate)).toBe('—');
  });

  it('resolves non-placeholder build metadata from getVersionInfo() even without window.__VERSION_INFO__', () => {
    vi.stubGlobal('__VERSION_INFO__', undefined);
    resetVersionInfoCacheForTests();

    const info = getVersionInfo();
    expect(info.version).not.toBe('0.0.0');
    expect(isValidBuildDate(info.buildDate)).toBe(true);
    expect(formatBuildDate(info.buildDate)).not.toContain('1970');
  });
});

describe('formatBuildDate & getRelativeTime guardrails', () => {
  it('never renders Epoch 0 or invalid build dates as 1970/01/01', () => {
    expect(isValidBuildDate(new Date(0).toISOString())).toBe(false);
    expect(isValidBuildDate('1970-01-01T08:00:00+08:00')).toBe(false);
    expect(isValidBuildDate('1970-01-01T08:00:00.000Z')).toBe(false);
    expect(isValidBuildDate('')).toBe(false);
    expect(isValidBuildDate('not-a-date')).toBe(false);

    expect(formatBuildDate(new Date(0).toISOString())).toBe('—');
    expect(formatBuildDate('1970-01-01T08:00:00+08:00')).toBe('—');
    expect(formatBuildDate('')).toBe('—');
    expect(formatBuildDate(undefined)).toBe('—');
    expect(formatBuildDate('invalid-date')).toBe('—');
    expect(getRelativeTime(0)).toBe('—');
    expect(getRelativeTime(Number.NaN)).toBe('—');
  });

  it('formats real build dates without degrading to placeholder', () => {
    expect(isValidBuildDate('2026-12-18T05:10:00.000Z')).toBe(true);
    const formatted = formatBuildDate('2026-12-18T05:10:00.000Z');
    expect(formatted).not.toBe('—');
    expect(formatted).toContain('2026');
  });
});
