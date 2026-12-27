import React, { useCallback, useRef, useState } from 'react';
import { Button } from '@openbitfun/ui';
import { Download, RotateCcw, ShieldCheck, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  ConfigPageRow,
  ConfigPageSection,
  ConfigPageSectionStack,
} from '@/infrastructure/config/components/common';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import type { ConfigExport } from '@/infrastructure/config/types';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { inspectConfigHealth, type ConfigHealth } from './configHealth';
import { settingsCopy } from '../shared/settingsCopy';
import type { SettingsPageProps } from '../../settingsTypes';
import { SettingsPage } from '../shared/SettingsPage';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';

const log = createLogger('BackupImportSettingsPage');

export interface BackupImportSettingsPageProps extends Partial<SettingsPageProps> {
  embedded?: boolean;
  /** Hide the built-in config health check row when hosted inside v2 StoragePage (which owns the Wave 3 health card). */
  hideHealthCheck?: boolean;
}

function BackupImportSettingsPage({
  embedded = false,
  hideHealthCheck = false,
}: BackupImportSettingsPageProps) {
  const { t, i18n } = useTranslation('settings');
  const [health, setHealth] = useState<ConfigHealth | null>(null);
  const copy = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);
  const notification = useNotification();
  const backupAnchor = useSettingsSectionAnchor('backup');
  const importAnchor = useSettingsSectionAnchor('external-import');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<'export' | 'import' | 'validate' | 'reset' | null>(null);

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
      notification.warning(
        t('backupImport.exportPlaintextWarning', {
          defaultValue: '已导出 Flint 配置备份（注意：文件包含明文 API Key / 凭证，请勿公开分享）',
        }),
      );
    } catch (error) {
      log.error('Failed to export config', error);
      notification.error(error instanceof Error ? error.message : t('backupImport.exportFailed', { defaultValue: '导出配置失败' }));
    } finally {
      setBusy(null);
    }
  }, [notification, t]);

  const handleImportFile = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const confirmed = await confirmDanger(
      t('backupImport.importConfirmTitle', { defaultValue: '确认导入配置备份？' }),
      t('backupImport.importConfirmMessage', {
        fileName: file.name,
        defaultValue: `导入「${file.name}」将合并覆盖当前全局设置（系统会自动先生成可回滚备份）。确认继续？`,
      }),
    );
    if (!confirmed) return;
    setHealth(null);
    setBusy('import');
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as ConfigExport;
      await configManager.importConfig(parsed);
      configManager.clearCache();
      notification.success(t('backupImport.importSuccess', { defaultValue: '配置已导入并生效' }));
    } catch (error) {
      log.error('Failed to import config', error);
      notification.error(error instanceof Error ? error.message : t('backupImport.importFailed', { defaultValue: '导入配置失败，请检查 JSON 格式' }));
    } finally {
      setBusy(null);
    }
  }, [notification, t]);

  const handleValidate = useCallback(async () => {
    const scope = getActiveSurfaceScope();
    setBusy('validate');
    setHealth(null);
    try {
      const report = await inspectConfigHealth();
      if (scope.isCurrent()) setHealth(report);
    } catch {
      if (scope.isCurrent()) notification.error(t('backupImport.validateFailed'));
    } finally {
      setBusy(null);
    }
  }, [notification, t]);

  const handleResetAll = useCallback(async () => {
    const scope = getActiveSurfaceScope();
    const ok = await confirmDanger(
      t('backupImport.resetConfirmTitle', { defaultValue: '重置所有 Flint 设置？' }),
      t('backupImport.resetConfirmMessage'),
    );
    if (!ok || !scope.isCurrent()) return;
    setHealth(null);
    setBusy('reset');
    try {
      // Never fall back to a host's unguarded full reset, or replay a reset
      // whose reply was lost. The host owns verification and replacement.
      const receipt = await api.invoke<{ backupPath: string }>(
        'reset_config_with_backup', { request: {} }, { retries: 0 },
      );
      if (!scope.isCurrent()) return;
      if (typeof receipt?.backupPath !== 'string' || !receipt.backupPath.trim()) {
        throw new Error(t('backupImport.backupReceiptMissing'));
      }
      notification.success(t('backupImport.resetVerified', { path: receipt.backupPath }));
    } catch (error) {
      if (!scope.isCurrent()) return;
      log.error('Failed to reset config with verified backup', error);
      const detail = error && typeof error === 'object' && 'message' in error
        ? String(error.message) : String(error);
      notification.error(t('backupImport.safeResetFailed', { detail }));
    } finally {
      if (scope.isCurrent()) configManager.clearCache();
      setBusy(null);
    }
  }, [notification, t]);

  return (
    <SettingsPage pageId="data.backup" embedded={embedded}>
      <ConfigPageSectionStack>
        <ConfigPageSection
          id={backupAnchor}
          title={t('backupImport.title', { defaultValue: 'Flint 配置备份与重置' })}
          description={t('backupImport.description', { defaultValue: '导出、导入、校验或恢复全局配置文件' })}
        >
          <ConfigPageRow
            label={t('backupImport.exportLabel', { defaultValue: '导出全局配置' })}
            description={t('backupImport.exportDescPlaintext', { defaultValue: '将当前模型结构、快捷键、工作区与偏好导出为 JSON 备份（含明文 API Key/凭证，请妥善保管）' })}
            align="center"
          >
            <Button
              size="sm"
              variant="outline"
              leadingIcon={<Download size={14} />}
              loading={busy === 'export'}
              disabled={busy !== null}
              onClick={() => void handleExport()}
            >
              {t('backupImport.exportBtn', { defaultValue: '导出 JSON' })}
            </Button>
          </ConfigPageRow>
          <ConfigPageRow
            id={importAnchor}
            label={t('backupImport.importLabel', { defaultValue: '导入配置备份' })}
            description={t('backupImport.importDesc', { defaultValue: '从之前导出的 JSON 备份恢复设置' })}
            align="center"
          >
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                style={{ display: 'none' }}
                onChange={(event) => void handleImportFile(event)}
              />
              <Button
                size="sm"
                variant="outline"
                leadingIcon={<Upload size={14} />}
                loading={busy === 'import'}
                disabled={busy !== null}
                onClick={() => fileInputRef.current?.click()}
              >
                {t('backupImport.importBtn', { defaultValue: '选择备份文件' })}
              </Button>
            </>
          </ConfigPageRow>
          {!hideHealthCheck && (
            <>
              <ConfigPageRow
                label={copy('Check configuration', '校验配置', '檢查設定')}
                description={copy('Check runtime structure and file health separately.', '分别检查运行配置结构和磁盘文件健康状态。', '分別檢查執行中設定結構與磁碟檔案健康狀態。')}
                align="center"
              >
                <Button
                  size="sm"
                  variant="outline"
                  leadingIcon={<ShieldCheck size={14} />}
                  loading={busy === 'validate'}
                  disabled={busy !== null}
                  onClick={() => void handleValidate()}
                >
                  {t('backupImport.validateBtn', { defaultValue: '立即校验' })}
                </Button>
              </ConfigPageRow>
              {health && (
                <div role="status" aria-live="polite">
                  {(['runtime', 'file'] as const).map(key => {
                    const { ok, issues, legacyBool } = health[key];
                    const verdict = ok === null ? copy('Unavailable', '无法检查', '無法檢查')
                      : key === 'file' && legacyBool
                        ? (ok
                          ? copy('Initialized (legacy host does not report disk diagnostics)', '配置已初始化（旧宿主不提供磁盘诊断）', '設定已初始化（舊主機不提供磁碟診斷）')
                          : copy('Not initialized (legacy host does not report disk diagnostics)', '配置未初始化（旧宿主不提供磁盘诊断）', '設定未初始化（舊主機不提供磁碟診斷）'))
                        : !ok ? copy('Failed', '未通过', '未通過')
                          : issues.length ? copy('Warnings', '有警告', '有警告') : copy('Passed', '通过', '通過');
                    return (
                      <ConfigPageRow key={key} label={key === 'runtime'
                        ? copy('Runtime structure', '运行配置结构', '執行中設定結構')
                        : copy('File health', '文件健康', '檔案健康')}
                        description={issues.length > 0 && issues.map((issue, index) => (
                          <span key={index}>
                            {issue.severity === 'warning' ? copy('Warning', '警告', '警告') : copy('Error', '错误', '錯誤')}
                            {issue.path ? ` · ${issue.path}` : ''}: {issue.message}<br />
                          </span>
                        ))}
                      >
                        <span>{verdict}</span>
                      </ConfigPageRow>
                    );
                  })}
                </div>
              )}
            </>
          )}
          <ConfigPageRow
            label={t('backupImport.resetLabel', { defaultValue: '重置所有设置为默认' })}
            description={t('backupImport.resetDesc', { defaultValue: '恢复全部全局配置为出厂默认值' })}
            align="center"
          >
            <Button
              size="sm"
              variant="outline"
              tone="danger"
              leadingIcon={<RotateCcw size={14} />}
              loading={busy === 'reset'}
              disabled={busy !== null}
              onClick={() => void handleResetAll()}
            >
              {t('backupImport.resetBtn', { defaultValue: '重置全部设置' })}
            </Button>
          </ConfigPageRow>
        </ConfigPageSection>
      </ConfigPageSectionStack>
    </SettingsPage>
  );
};

export default BackupImportSettingsPage;
