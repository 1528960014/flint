// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppUpdateSettingsSection } from './AppUpdateSettingsSection';
import type { AppUpdateStatus, DownloadProgressState } from '@/infrastructure/api/service-api/AppUpdateAPI';

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn<() => Promise<AppUpdateStatus>>(),
  checkForUpdates: vi.fn<() => Promise<AppUpdateStatus>>(),
  downloadUpdate: vi.fn<(tag?: string) => Promise<AppUpdateStatus>>(),
  applyStagedAndRestart: vi.fn<() => Promise<void>>(),
  discardStaged: vi.fn<() => Promise<AppUpdateStatus>>(),
  onDownloadProgress: vi.fn<(cb: (p: DownloadProgressState) => void) => Promise<() => void>>(),
  openExternal: vi.fn<(url: string) => Promise<void>>(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.tag ? `${key}:${opts.tag}` : key,
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    getOptionalConfig: vi.fn(async () => true),
    setConfig: vi.fn(async () => {}),
  },
}));

vi.mock('@openbitfun/ui', () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
  Switch: ({
    checked,
    disabled,
    onChange,
  }: {
    checked?: boolean;
    disabled?: boolean;
    onChange?: React.ChangeEventHandler<HTMLInputElement>;
  }) => (
    <input type="checkbox" checked={Boolean(checked)} disabled={disabled} onChange={onChange} />
  ),
}));

vi.mock('@/infrastructure/config/components/common', () => ({
  ConfigPageSection: ({ title, children }: { title: string; children?: React.ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
  ConfigPageRow: ({
    label,
    description,
    children,
  }: {
    label: React.ReactNode;
    description?: React.ReactNode;
    children?: React.ReactNode;
  }) => (
    <div>
      <span>{label}</span>
      <span>{description}</span>
      {children}
    </div>
  ),
  ConfigMessage: ({ message }: { message: { text: string } | null }) =>
    message ? <div data-testid="config-message">{message.text}</div> : null,
}));

vi.mock('@/infrastructure/api/service-api/AppUpdateAPI', () => ({
  appUpdateAPI: {
    getStatus: mocks.getStatus,
    checkForUpdates: mocks.checkForUpdates,
    downloadUpdate: mocks.downloadUpdate,
    applyStagedAndRestart: mocks.applyStagedAndRestart,
    discardStaged: mocks.discardStaged,
    onDownloadProgress: mocks.onDownloadProgress,
  },
}));

vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({
  systemAPI: {
    openExternal: mocks.openExternal,
  },
}));

function baseStatus(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    currentVersion: '1.0.12',
    installedReleaseTag: 'v1.0.12-preview.20261205',
    installedGitHead: '40f4843b0',
    installedFrontendRevision: 'bundled-abc',
    installDir: 'C:\\Apps\\Flint-Preview',
    canSelfUpdate: true,
    repo: 'YunMengXue42/flint',
    staged: null,
    latestRelease: null,
    updateAvailable: false,
    download: {
      phase: 'idle',
      releaseTag: null,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      error: null,
    },
    lastCheckedAtUtc: null,
    ...overrides,
  };
}

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === text
  );
  if (!match) {
    throw new Error(`Button "${text}" not found in: ${container.textContent}`);
  }
  return match;
}

describe('AppUpdateSettingsSection', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    (window as unknown as Record<string, unknown>).__TAURI__ = {};
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: vi.fn() };
    mocks.onDownloadProgress.mockResolvedValue(() => undefined);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (window as unknown as Record<string, unknown>).__TAURI__;
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('shows local staged update card and triggers one-click restart & apply', async () => {
    mocks.getStatus.mockResolvedValue(
      baseStatus({
        updateAvailable: true,
        staged: {
          stageDir: 'C:\\Apps\\Flint-Preview\\_staged-update',
          source: 'local',
          releaseTag: null,
          sourceRevision: 'deadbeef1',
          frontendRevision: 'bundled-999',
          binarySha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          binaryBytes: 220_000_000,
          stagedAtUtc: '2026-12-05T12:00:00Z',
        },
      })
    );
    mocks.applyStagedAndRestart.mockResolvedValue();

    await act(async () => {
      root.render(<AppUpdateSettingsSection />);
    });

    expect(container.querySelector('[data-testid="staged-update-card"]')).not.toBeNull();
    const applyBtn = findButtonByText(container, 'updates.actions.restartAndApply');
    await act(async () => {
      applyBtn.click();
    });

    expect(mocks.applyStagedAndRestart).toHaveBeenCalledTimes(1);
  });

  it('checks GitHub releases and downloads an available update', async () => {
    mocks.getStatus.mockResolvedValue(baseStatus());
    const withRemote = baseStatus({
      updateAvailable: true,
      latestRelease: {
        tagName: 'v1.0.12-preview.20261206',
        name: 'Flint Preview 2026-12-06',
        body: 'Release notes',
        htmlUrl: 'https://github.com/YunMengXue42/flint/releases/tag/v1.0.12-preview.20261206',
        publishedAt: '2026-12-06T00:00:00Z',
        prerelease: true,
        assetName: 'Flint-Preview-win-x64-20261206.zip',
        assetUrl: 'https://example.com/Flint-Preview-win-x64-20261206.zip',
        assetSize: 120 * 1024 * 1024,
        checksumsUrl: 'https://example.com/SHA256SUMS.txt',
      },
    });
    mocks.checkForUpdates.mockResolvedValue(withRemote);
    mocks.downloadUpdate.mockResolvedValue({
      ...withRemote,
      staged: {
        stageDir: 'C:\\Apps\\Flint-Preview\\_staged-update',
        source: 'github',
        releaseTag: 'v1.0.12-preview.20261206',
        sourceRevision: 'v1.0.12-preview.20261206',
        frontendRevision: 'bundled-new',
        binarySha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        binaryBytes: 220_000_000,
        stagedAtUtc: '2026-12-06T00:05:00Z',
      },
    });

    await act(async () => {
      root.render(<AppUpdateSettingsSection />);
    });

    await act(async () => {
      findButtonByText(container, 'updates.actions.check').click();
    });
    expect(container.querySelector('[data-testid="remote-release-card"]')).not.toBeNull();

    await act(async () => {
      findButtonByText(container, 'updates.actions.download').click();
    });
    expect(mocks.downloadUpdate).toHaveBeenCalledWith('v1.0.12-preview.20261206');
    expect(container.querySelector('[data-testid="staged-update-card"]')).not.toBeNull();
  });
});
