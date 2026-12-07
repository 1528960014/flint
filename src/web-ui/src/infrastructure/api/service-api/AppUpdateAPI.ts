import { api } from './ApiClient';
import { createTauriCommandError } from '../errors/TauriCommandError';
import {
  isElectronDesktopHost,
  listenDesktopEvent,
  type DesktopHostUnlisten,
} from '@/infrastructure/desktop-host';
import { isTauriRuntime } from '@/infrastructure/runtime';

export interface StagedUpdateInfo {
  stageDir: string;
  source: string;
  releaseTag?: string | null;
  sourceRevision?: string | null;
  frontendRevision?: string | null;
  binarySha256: string;
  binaryBytes: number;
  stagedAtUtc?: string | null;
}

export interface RemoteReleaseInfo {
  tagName: string;
  name: string;
  body: string;
  htmlUrl: string;
  publishedAt?: string | null;
  prerelease: boolean;
  assetName: string;
  assetUrl: string;
  assetSize: number;
  checksumsUrl?: string | null;
}

export interface DownloadProgressState {
  phase: 'idle' | 'downloading' | 'verifying' | 'extracting' | 'ready' | 'error' | string;
  releaseTag?: string | null;
  downloadedBytes: number;
  totalBytes?: number | null;
  percent?: number | null;
  error?: string | null;
}

export interface AppUpdateStatus {
  currentVersion: string;
  installedReleaseTag?: string | null;
  installedGitHead?: string | null;
  installedFrontendRevision?: string | null;
  installDir: string;
  canSelfUpdate: boolean;
  repo: string;
  staged?: StagedUpdateInfo | null;
  latestRelease?: RemoteReleaseInfo | null;
  updateAvailable: boolean;
  download: DownloadProgressState;
  lastCheckedAtUtc?: string | null;
}

const APP_UPDATE_PROGRESS_EVENT = 'app-update://progress';

export class AppUpdateAPI {
  async getStatus(): Promise<AppUpdateStatus> {
    try {
      return await api.invoke('app_update_get_status');
    } catch (error) {
      throw createTauriCommandError('app_update_get_status', error);
    }
  }

  async checkForUpdates(): Promise<AppUpdateStatus> {
    try {
      return await api.invoke('app_update_check');
    } catch (error) {
      throw createTauriCommandError('app_update_check', error);
    }
  }

  async downloadUpdate(releaseTag?: string): Promise<AppUpdateStatus> {
    try {
      return await api.invoke('app_update_download', {
        request: releaseTag ? { releaseTag } : {},
      });
    } catch (error) {
      throw createTauriCommandError('app_update_download', error, { releaseTag });
    }
  }

  async applyStagedAndRestart(): Promise<void> {
    try {
      await api.invoke('app_update_apply_and_restart');
    } catch (error) {
      throw createTauriCommandError('app_update_apply_and_restart', error);
    }
  }

  async discardStaged(): Promise<AppUpdateStatus> {
    try {
      return await api.invoke('app_update_discard_staged');
    } catch (error) {
      throw createTauriCommandError('app_update_discard_staged', error);
    }
  }

  async onDownloadProgress(
    listener: (progress: DownloadProgressState) => void
  ): Promise<DesktopHostUnlisten> {
    if (!isElectronDesktopHost() && !isTauriRuntime()) {
      return () => undefined;
    }
    return listenDesktopEvent<DownloadProgressState>(APP_UPDATE_PROGRESS_EVENT, (progress) => {
      listener(progress);
    });
  }
}

export const appUpdateAPI = new AppUpdateAPI();
