import { useCallback, useEffect, useRef, useState } from 'react';
import { Archive, ChartNoAxesCombined, Download, FolderOpen, HardDrive, RotateCcw, ShieldCheck, Upload } from 'lucide-react';
import { Button, StatusPill } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { agentAPI } from '@/infrastructure/api/service-api/AgentAPI';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { configAPI } from '@/infrastructure/api/service-api/ConfigAPI';
import { snapshotStorageAPI } from '@/infrastructure/api/service-api/SnapshotStorageAPI';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import type { ConfigExport } from '@/infrastructure/config/types';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { i18nService } from '@/infrastructure/i18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../../catalog/labels';
import ArchivedSessionsSettingsPage from '../../pages/data/ArchivedSessionsSettingsPage';
import { inspectConfigHealth, type ConfigHealth } from '../../pages/data/configHealth';
import StorageSettingsPage from '../../pages/data/StorageSettingsPage';
import UsageStatisticsSettingsPage from '../../pages/data/UsageStatisticsSettingsPage';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsPageProps } from '../../settingsTypes';
import { openHome, useRoute } from '../navigation';
import { SettingsDrillRow, SettingsPageHeader, SettingsRow, SettingsRowGroup, SettingsSubPage } from '../primitives';
import { storageCopy } from './copy';
import './storage.scss';

const log = createLogger('StoragePage');

const SUBPAGE_TRIGGERS: Readonly<Record<string, string>> = {
  snapshots: 'data.snapshots',
  usage: 'data.usage',
  'archived-sessions': 'data.archived',
};

function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return `${i18nService.formatNumber(bytes / 1024 ** index, { maximumFractionDigits: 1 })} ${units[index]}`;
}

/**
 * Data & Storage v2: 3 uniform `.sv-card` groups (Storage & data drills, Health/Backup/Reset,
 * Local directories) + 3 drill-in sub-pages (`snapshots`, `usage`, `archived-sessions`).
 */
export default function StoragePage(props: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const navLabels = labels(i18n?.language);
  const copy = storageCopy(i18n?.language);
  const notification = useNotification();
  const route = useRoute();
  const desktop = isDesktopRuntime();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [health, setHealth] = useState<ConfigHealth | null>(null);
  const [busy, setBusy] = useState<'check' | 'export' | 'import' | 'reset' | null>(null);
  const [snapshotBytes, setSnapshotBytes] = useState<number | null>(null);
  const [memoryDir, setMemoryDir] = useState('');
  const [logDir, setLogDir] = useState('');
  const [openingDir, setOpeningDir] = useState<'memory' | 'logs' | null>(null);

  const activeSubPage = route.subPage && route.subPage in SUBPAGE_TRIGGERS ? route.subPage : undefined;

  useEffect(() => {
    if (!activeSubPage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-settings-draft="true"], [role="dialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      openHome('storage', SUBPAGE_TRIGGERS[activeSubPage]);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeSubPage]);

  useEffect(() => {
    if (activeSubPage || !desktop) return;
    let active = true;
    void Promise.all([
      agentAPI.getMemoryPaths().catch(() => null),
      configAPI.getRuntimeLoggingInfo().catch(() => null),
      snapshotStorageAPI.inspect('thirtyDays').catch(() => null),
    ]).then(([mem, logs, snap]) => {
      if (!active) return;
      if (mem?.memoriesRootDir) setMemoryDir(mem.memoriesRootDir);
      if (logs?.sessionLogDir) setLogDir(logs.sessionLogDir);
      if (snap && typeof snap.totalBytes === 'number') setSnapshotBytes(snap.totalBytes);
    });
    return () => { active = false; };
  }, [activeSubPage, desktop]);

  const openSubPage = useCallback((subPage: keyof typeof SUBPAGE_TRIGGERS) => {
    const pageId = subPage === 'snapshots' ? 'data.storage' : subPage === 'usage' ? 'data.usage' : 'data.archived';
    useSettingsStore.getState().openDestination(
      { pageId },
      getInteractionMotion(),
      { subPage, rowId: SUBPAGE_TRIGGERS[subPage] },
    );
  }, []);

  const runHealth = useCallback(async () => {
    const scope = getActiveSurfaceScope();
    setBusy('check');
    try {
      const report = await inspectConfigHealth();
      if (scope.isCurrent()) setHealth(report);
    } finally {
      if (scope.isCurrent()) setBusy(null);
    }
  }, []);

  const handleExport = useCallback(async () => {
    setBusy('export');
    try {
      const data = await configManager.exportConfig();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `flint-config-backup-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      notification.warning(copy.exportWarn);
    } catch (error) {
      log.error('Failed to export config', error);
      notification.error(error instanceof Error ? error.message : copy.exportFailed);
    } finally {
      setBusy(null);
    }
  }, [copy.exportFailed, copy.exportWarn, notification]);

  const handleImportFile = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const confirmed = await confirmDanger(copy.importConfirmTitle, copy.importConfirmMsg(file.name));
    if (!confirmed) return;
    setHealth(null);
    setBusy('import');
    try {
      const parsed = JSON.parse(await file.text()) as ConfigExport;
      await configManager.importConfig(parsed);
      configManager.clearCache();
      notification.success(copy.importOk);
    } catch (error) {
      log.error('Failed to import config', error);
      notification.error(error instanceof Error ? error.message : copy.importFailed);
    } finally {
      setBusy(null);
    }
  }, [copy, notification]);

  const handleResetAll = useCallback(async () => {
    const scope = getActiveSurfaceScope();
    const ok = await confirmDanger(copy.resetConfirmTitle, copy.resetConfirmMsg);
    if (!ok || !scope.isCurrent()) return;
    setHealth(null);
    setBusy('reset');
    try {
      const receipt = await api.invoke<{ backupPath: string }>(
        'reset_config_with_backup', { request: {} }, { retries: 0 },
      );
      if (!scope.isCurrent()) return;
      if (typeof receipt?.backupPath !== 'string' || !receipt.backupPath.trim()) {
        throw new Error(copy.resetReceiptMissing);
      }
      notification.success(copy.resetOk(receipt.backupPath));
    } catch (error) {
      if (!scope.isCurrent()) return;
      log.error('Failed to reset config with verified backup', error);
      const detail = error && typeof error === 'object' && 'message' in error
        ? String(error.message) : String(error);
      notification.error(copy.resetFailed(detail));
    } finally {
      if (scope.isCurrent()) configManager.clearCache();
      setBusy(null);
    }
  }, [copy, notification]);

  const openDir = useCallback(async (kind: 'memory' | 'logs', targetPath: string) => {
    if (!targetPath) return;
    setOpeningDir(kind);
    try {
      await workspaceAPI.revealInExplorer(targetPath);
    } catch {
      notification.error(copy.openFolderFailed);
    } finally {
      setOpeningDir(null);
    }
  }, [copy.openFolderFailed, notification]);

  if (activeSubPage === 'snapshots') {
    return (
      <SettingsSubPage parent={navLabels.storage} onBack={() => openHome('storage', 'data.snapshots')}>
        <div className="sv-sheet" data-settings-v2-subpage="snapshots" data-testid="storage-snapshots-subpage"
          data-openbitfun-scene="settings" data-openbitfun-part="content">
          <SettingsPageHeader title={copy.snapshotsTitle} />
          <div className="sv-embedded">
            <StorageSettingsPage {...props} embedded hideDirectories />
          </div>
        </div>
      </SettingsSubPage>
    );
  }
  if (activeSubPage === 'usage') {
    return (
      <SettingsSubPage parent={navLabels.storage} onBack={() => openHome('storage', 'data.usage')}>
        <div className="sv-sheet" data-settings-v2-subpage="usage" data-testid="storage-usage-subpage"
          data-openbitfun-scene="settings" data-openbitfun-part="content">
          <SettingsPageHeader title={copy.usageTitle} />
          <div className="sv-embedded">
            <UsageStatisticsSettingsPage embedded />
          </div>
        </div>
      </SettingsSubPage>
    );
  }
  if (activeSubPage === 'archived-sessions') {
    return (
      <SettingsSubPage parent={navLabels.storage} onBack={() => openHome('storage', 'data.archived')}>
        <div className="sv-sheet" data-settings-v2-subpage="archived-sessions" data-testid="storage-archived-subpage"
          data-openbitfun-scene="settings" data-openbitfun-part="content">
          <SettingsPageHeader title={copy.archivedTitle} />
          <div className="sv-embedded">
            <ArchivedSessionsSettingsPage embedded />
          </div>
        </div>
      </SettingsSubPage>
    );
  }

  const verdict = (ok: boolean | null) => (ok === true ? copy.statusOk : ok === false ? copy.statusErr : copy.statusUnknown);
  const issues = health ? [...health.file.issues, ...health.runtime.issues] : [];

  return (
    <div className="sv-sheet" data-settings-v2-page="storage" data-testid="storage-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels.storage} />

      <SettingsRowGroup title={copy.manageGroup}>
        <SettingsDrillRow
          id="data.snapshots"
          title={copy.snapshotsTitle}
          icon={<HardDrive size={16} aria-hidden="true" />}
          summary={snapshotBytes !== null ? copy.snapshotsUsed(formatBytes(snapshotBytes)) : copy.snapshotsDesc}
          onClick={() => openSubPage('snapshots')}
        />
        <SettingsDrillRow
          id="data.usage"
          title={copy.usageTitle}
          icon={<ChartNoAxesCombined size={16} aria-hidden="true" />}
          summary={copy.usageDesc}
          onClick={() => openSubPage('usage')}
        />
        <SettingsDrillRow
          id="data.archived"
          title={copy.archivedTitle}
          icon={<Archive size={16} aria-hidden="true" />}
          summary={copy.archivedDesc}
          onClick={() => openSubPage('archived-sessions')}
        />
      </SettingsRowGroup>

      <div id="settings-section-backup">
        <SettingsRowGroup title={copy.healthGroup}>
          <SettingsRow
            id="backup.check"
            title={copy.checkTitle}
            description={health
              ? `${copy.diskLabel(verdict(health.file.ok))} · ${copy.runtimeLabel(verdict(health.runtime.ok))}${health.revision != null ? ` · rev ${health.revision}` : ''}`
              : copy.checkDesc}
          >
            <Button size="sm" variant="outline" leadingIcon={<ShieldCheck size={14} />}
              loading={busy === 'check'} disabled={busy !== null} onClick={() => void runHealth()}>
              {copy.checkBtn}
            </Button>
          </SettingsRow>
          {issues.length > 0 && (
            <SettingsRow id="backup.issues" title={copy.issuesTitle} width="block">
              <div className="sv-storage-issues">
                {issues.map((item, idx) => (
                  <StatusPill key={`${item.message}-${idx}`} tone={item.severity === 'error' ? 'danger' : 'warning'}>
                    {item.path ? `${item.path}: ` : ''}{item.message}
                  </StatusPill>
                ))}
              </div>
            </SettingsRow>
          )}

          <SettingsRow id="backup" title={copy.backupTitle} description={copy.backupDesc} width="choice">
            <div className="sv-storage-actions">
              <input ref={fileInputRef} type="file" accept="application/json,.json" style={{ display: 'none' }} onChange={e => void handleImportFile(e)} />
              <Button size="sm" variant="outline" leadingIcon={<Download size={14} />} loading={busy === 'export'} disabled={busy !== null} onClick={() => void handleExport()}>{copy.exportBtn}</Button>
              <Button size="sm" variant="outline" leadingIcon={<Upload size={14} />} loading={busy === 'import'} disabled={busy !== null} onClick={() => fileInputRef.current?.click()}>{copy.importBtn}</Button>
            </div>
          </SettingsRow>
          <SettingsRow id="external-import" title={copy.extImportTitle} description={copy.extImportDesc} width="choice">
            <Button size="sm" variant="outline" leadingIcon={<Upload size={14} />} loading={busy === 'import'} disabled={busy !== null} onClick={() => fileInputRef.current?.click()}>{copy.extImportBtn}</Button>
          </SettingsRow>

          <SettingsRow id="backup.reset" title={copy.resetTitle} description={copy.resetDesc}>
            <Button size="sm" variant="outline" tone="danger" leadingIcon={<RotateCcw size={14} />}
              loading={busy === 'reset'} disabled={busy !== null} onClick={() => void handleResetAll()}>
              {copy.resetBtn}
            </Button>
          </SettingsRow>
        </SettingsRowGroup>
      </div>

      {desktop && (
        <SettingsRowGroup title={copy.dirsGroup}>
          <SettingsRow
            id="data.memoryDir"
            title={copy.memoryDirTitle}
            description={<span className="sv-storage-path" title={memoryDir || undefined}>{memoryDir || copy.pathLoading}</span>}
          >
            <Button size="sm" variant="outline" leadingIcon={<FolderOpen size={14} />}
              loading={openingDir === 'memory'} disabled={!memoryDir || openingDir !== null}
              onClick={() => void openDir('memory', memoryDir)}>
              {copy.openFolder}
            </Button>
          </SettingsRow>
          <SettingsRow
            id="data.logDir"
            title={copy.logDirTitle}
            description={<span className="sv-storage-path" title={logDir || undefined}>{logDir || copy.pathLoading}</span>}
          >
            <Button size="sm" variant="outline" leadingIcon={<FolderOpen size={14} />}
              loading={openingDir === 'logs'} disabled={!logDir || openingDir !== null}
              onClick={() => void openDir('logs', logDir)}>
              {copy.openFolder}
            </Button>
          </SettingsRow>
        </SettingsRowGroup>
      )}
    </div>
  );
}
