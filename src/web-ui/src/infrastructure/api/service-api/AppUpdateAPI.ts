import { api } from './ApiClient';
import { createTauriCommandError } from '../errors/TauriCommandError';
import {
  isElectronDesktopHost,
  listenDesktopEvent,
  type DesktopHostUnlisten,
} from '@/infrastructure/desktop-host';
import { isTauriRuntime } from '@/infrastructure/runtime';

export interface StagedUpdateInfo {
  checksumVerified?: boolean;
  applyMode?: string;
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
  taskId?: string | null;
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
const APP_UPDATE_APPLY_ABORTED_EVENT = 'app-update://apply-aborted';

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

  async startDownload(releaseTag?: string): Promise<AppUpdateStatus> {
    try {
      return await api.invoke('app_update_download', {
        request: releaseTag ? { releaseTag } : {},
      });
    } catch (error) {
      throw createTauriCommandError('app_update_download', error, { releaseTag });
    }
  }

  async cancelDownload(taskId: string): Promise<void> {
    await api.invoke('app_update_download', { request: { action: 'cancel', taskId } });
  }

  // No renderer RPC is kept open for the duration of a network download.
  // Old Tauri hosts still return a final status rather than a task receipt.
  async downloadUpdate(releaseTag?: string): Promise<AppUpdateStatus> {
    const receipt = await this.startDownload(releaseTag);
    const taskId = receipt.download?.taskId;
    if (!taskId) return receipt;
    const active = (p: DownloadProgressState) => ['downloading', 'verifying', 'extracting'].includes(p.phase);
    let terminal = false;
    let wake: (() => void) | undefined;
    const off = await this.onDownloadProgress(progress => {
      if (progress.taskId === taskId && !active(progress)) {
        terminal = true;
        wake?.();
      }
    });
    try {
      for (;;) {
        const status = await this.getStatus(); // also closes the subscribe/finish race
        if (status.download.taskId !== taskId) throw new Error('Update task is no longer available');
        if (!active(status.download)) return status;
        if (!terminal) await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000); // recovery after event lag/reconnect
          wake = () => { clearTimeout(timer); resolve(); };
        });
        terminal = false;
        wake = undefined;
      }
    } finally { off(); }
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

  async onApplyAborted(
    listener: (payload: { reason?: string }) => void
  ): Promise<DesktopHostUnlisten> {
    if (!isElectronDesktopHost() && !isTauriRuntime()) {
      return () => undefined;
    }
    return listenDesktopEvent<{ reason?: string }>(APP_UPDATE_APPLY_ABORTED_EVENT, (payload) => {
      listener(payload ?? {});
    });
  }
}

export const appUpdateAPI = new AppUpdateAPI();
