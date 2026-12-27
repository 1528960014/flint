import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { createSettingsReadCache } from '@/infrastructure/config/services/SettingsReadCache';
import '@/app/scenes/settings/pages/shared/ApplicationSettings.scss';
import { configAPI, workspaceAPI } from '@/infrastructure/api';
import { ConfigLoadingState, ConfigMessage, ConfigPageRow, ConfigPageSection, ConfigRetryState } from '@/infrastructure/config/components/common';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import type {
  BackendLogLevel,
  RuntimeLoggingInfo
} from '@/infrastructure/config/types';
import { peerHostRefusalMessage } from '@/infrastructure/peer-device/peerHostRefusal';
import { createLogger } from '@/shared/utils/logger';
import { Alert, Button, ConfirmDialog, Disclosure, IconButton, Input, Select, Switch, Tooltip } from '@openbitfun/ui';
import { Archive, FolderOpen } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SettingsPageProps } from '../../settingsTypes';
import { useSettingsStore } from '../../settingsStore';
import { SettingsPage } from '../shared/SettingsPage';
import { loggingLevelSavedMessageKey } from './loggingLevelMessage';
const loggingRuntime = createSettingsReadCache<RuntimeLoggingInfo>();

const log = createLogger('DiagnosticsSettingsPage');


function LoggingSection() {
  const { t } = useTranslation('settings/application');
  const { t: tSettings } = useTranslation('settings');
  const seed = useConfigSeed([
    'app.logging.level',
    'app.logging.include_sensitive_diagnostics',
    'app.logging.flow_chat_diagnostics',
    'app.logging.model_exchange_tracing',
  ]);
  const [cachedRuntime] = useState(() => loggingRuntime.peek());
  const editRevision = useRef(0);
  const messageTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const hasLoaded = useRef(seed.loaded && cachedRuntime !== undefined);
  const [configLevel, setConfigLevel] = useState<BackendLogLevel>(seed.get<BackendLogLevel | null>('app.logging.level', null) ?? cachedRuntime?.effectiveLevel ?? 'info');
  const [includeSensitiveDiagnostics, setIncludeSensitiveDiagnostics] = useState(seed.get('app.logging.include_sensitive_diagnostics', false) ?? false);
  const [flowChatDiagnostics, setFlowChatDiagnostics] = useState(seed.get('app.logging.flow_chat_diagnostics', false) ?? false);
  const [flowChatLoadFailed, setFlowChatLoadFailed] = useState(false);
  const [modelExchangeMode, setModelExchangeMode] = useState<'off' | 'usage_only' | 'full'>(() => {
    const raw = seed.get<{ mode?: string } | null>('app.logging.model_exchange_tracing', null)?.mode;
    return raw === 'usage_only' || raw === 'full' ? raw : 'off';
  });
  const [traceLoadFailed, setTraceLoadFailed] = useState(false);
  const [runtimeInfo, setRuntimeInfo] = useState<RuntimeLoggingInfo | null>(cachedRuntime ?? null);
  const [loading, setLoading] = useState(!hasLoaded.current);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [openingFolder, setOpeningFolder] = useState(false);
  const [exportingDiagnostics, setExportingDiagnostics] = useState(false);
  const [exportConfirmOpen, setExportConfirmOpen] = useState(false);
  const targetRowId = useSettingsStore(s => s.location?.rowId);
  const [advancedOpen, setAdvancedOpen] = useState(() => targetRowId === 'diagnostics.trace');
  useEffect(() => {
    if (targetRowId === 'diagnostics.trace') setAdvancedOpen(true);
  }, [targetRowId]);
  const [message, setMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  const levelOptions = useMemo(
    () => [
      { value: 'trace', label: t('logging.levels.trace') },
      { value: 'debug', label: t('logging.levels.debug') },
      { value: 'info', label: t('logging.levels.info') },
      { value: 'warn', label: t('logging.levels.warn') },
      { value: 'error', label: t('logging.levels.error') },
      { value: 'off', label: t('logging.levels.off') },
    ],
    [t]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (messageTimerRef.current !== null) {
        window.clearTimeout(messageTimerRef.current);
        messageTimerRef.current = null;
      }
    };
  }, []);

  const showMessage = useCallback((type: 'success' | 'error' | 'info', text: string) => {
    if (!mountedRef.current) return;
    setMessage({ type, text });
    if (messageTimerRef.current !== null) {
      window.clearTimeout(messageTimerRef.current);
    }
    messageTimerRef.current = window.setTimeout(() => {
      messageTimerRef.current = null;
      if (mountedRef.current) setMessage(null);
    }, 3000);
  }, []);

  const loadData = useCallback(async () => {
    const revision = editRevision.current;
    try {
      setLoading(!hasLoaded.current);
      setLoadFailed(false);

      let nextFlowChatFailed = false;
      let nextTraceFailed = false;
      const [
        savedLevel,
        savedIncludeSensitiveDiagnostics,
        savedFlowChatDiagnostics,
        savedModelExchangeTracing,
        info,
      ] = await Promise.all([
        configManager.getConfig<BackendLogLevel>('app.logging.level'),
        configManager.getConfig<boolean>('app.logging.include_sensitive_diagnostics'),
        configManager.getOptionalConfig<boolean>('app.logging.flow_chat_diagnostics').catch(() => {
          nextFlowChatFailed = true;
          return undefined;
        }),
        configManager.getOptionalConfig<{ mode?: string }>('app.logging.model_exchange_tracing').catch(() => {
          nextTraceFailed = true;
          return undefined;
        }),
        loggingRuntime.read(() => configAPI.getRuntimeLoggingInfo()),
      ]);
      if (!mountedRef.current) return;

      if (revision === editRevision.current) {
        setConfigLevel(savedLevel || info.effectiveLevel || 'info');
        setIncludeSensitiveDiagnostics(savedIncludeSensitiveDiagnostics ?? false);
        setFlowChatLoadFailed(nextFlowChatFailed);
        if (!nextFlowChatFailed && typeof savedFlowChatDiagnostics === 'boolean') {
          setFlowChatDiagnostics(savedFlowChatDiagnostics);
        }
        setTraceLoadFailed(nextTraceFailed);
        if (!nextTraceFailed) {
          const mode = savedModelExchangeTracing?.mode;
          setModelExchangeMode(mode === 'usage_only' || mode === 'full' ? mode : 'off');
        }
      }
      setRuntimeInfo(info);
      hasLoaded.current = true;
    } catch (error) {
      log.error('Failed to load logging config', error);
      if (!mountedRef.current) return;
      setLoadFailed(true);
      if (hasLoaded.current) setMessage({ type: 'error', text: t('logging.messages.loadFailed') });
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleLevelChange = useCallback(
    async (value: string) => {
      editRevision.current += 1;
      const nextLevel = value as BackendLogLevel;
      const previousLevel = configLevel;
      setConfigLevel(nextLevel);
      setSaving(true);

      try {
        await configManager.setConfig('app.logging.level', nextLevel);
      } catch (error) {
        if (mountedRef.current) setConfigLevel(previousLevel);
        log.error('Failed to update logging level', { nextLevel, error });
        showMessage('error', t('logging.messages.saveFailed'));
        if (mountedRef.current) setSaving(false);
        return;
      }

      try {
        const info = await configAPI.getRuntimeLoggingInfo();
        if (!mountedRef.current) return;
        setRuntimeInfo(info);
        showMessage(
          info.effectiveLevel === nextLevel ? 'success' : 'info',
          t(loggingLevelSavedMessageKey(info.effectiveLevel, nextLevel), { level: info.effectiveLevel }),
        );
      } catch (error) {
        // Primary config write already succeeded; do not roll back on refresh failure.
        log.warn('Failed to refresh runtime logging info after save', { nextLevel, error });
        showMessage('info', t(loggingLevelSavedMessageKey(nextLevel, nextLevel), { level: nextLevel }));
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    },
    [configLevel, showMessage, t]
  );

  const handleSensitiveDiagnosticsChange = useCallback(
    async (checked: boolean) => {
      editRevision.current += 1;
      const previousValue = includeSensitiveDiagnostics;
      setIncludeSensitiveDiagnostics(checked);
      setSaving(true);

      try {
        await configManager.setConfig('app.logging.include_sensitive_diagnostics', checked);
        showMessage('success', t('logging.messages.sensitiveDiagnosticsUpdated'));
      } catch (error) {
        setIncludeSensitiveDiagnostics(previousValue);
        log.error('Failed to update sensitive diagnostics logging preference', { checked, error });
        showMessage('error', t('logging.messages.saveFailed'));
      } finally {
        setSaving(false);
      }
    },
    [includeSensitiveDiagnostics, showMessage, t]
  );

  const handleOpenFolder = useCallback(async () => {
    const folder = runtimeInfo?.sessionLogDir;
    if (!folder) {
      showMessage('error', t('logging.messages.pathUnavailable'));
      return;
    }

    try {
      setOpeningFolder(true);
      await workspaceAPI.revealInExplorer(folder);
    } catch (error) {
      log.error('Failed to open log folder', { folder, error });
      showMessage('error', peerHostRefusalMessage(error, t) ?? t('logging.messages.openFailed'));
    } finally {
      setOpeningFolder(false);
    }
  }, [runtimeInfo?.sessionLogDir, showMessage, t]);

  const handleExportDiagnostics = useCallback(async () => {
    setExportConfirmOpen(false);
    let bundlePath: string;
    try {
      setExportingDiagnostics(true);
      const result = await configAPI.exportDiagnosticsBundle();
      bundlePath = result.bundlePath;
      showMessage('success', t('logging.messages.diagnosticsExported'));
    } catch (error) {
      log.error('Failed to export diagnostics bundle', { error });
      showMessage('error', peerHostRefusalMessage(error, t) ?? t('logging.messages.diagnosticsExportFailed'));
      if (mountedRef.current) setExportingDiagnostics(false);
      return;
    }

    try {
      await workspaceAPI.revealInExplorer(bundlePath);
    } catch (error) {
      // Export already succeeded; report reveal failure separately.
      log.warn('Failed to reveal exported diagnostics bundle', { bundlePath, error });
      showMessage('error', peerHostRefusalMessage(error, t) ?? t('logging.messages.openFailed'));
    } finally {
      if (mountedRef.current) setExportingDiagnostics(false);
    }
  }, [showMessage, t]);

  if (loading) {
    return <ConfigLoadingState label={t('logging.messages.loading')} />;
  }

  if (loadFailed && !hasLoaded.current) {
    return (
      <ConfigRetryState
        message={t('logging.messages.loadFailed')}
        retryLabel={t('common.retry')}
        onRetry={() => void loadData()}
      />
    );
  }

  return (
    <div className="openbitfun-logging-config" data-openbitfun-component="application-settings" data-openbitfun-part="logging">
      <div className="openbitfun-logging-config__content">
        <ConfigMessage message={message} />

        {runtimeInfo?.previousUnexpectedExit?.detected && runtimeInfo.previousUnexpectedExit.category === 'crash' && (
          <Alert
            tone="warning"
            message={t('logging.previousCrash.title')}
            description={t('logging.previousCrash.description', {
              path: runtimeInfo.previousUnexpectedExit.sessionLogDir || '-',
            })}
          />
        )}

        <ConfigPageSection
          title={t('logging.sections.logging')}
        >
          <ConfigPageRow
            label={t('logging.sections.level')}
            description={t('logging.level.description')}
            align="center"
            data-setting-row="diagnostics.level"
          >
            <Select
              value={configLevel}
              size="sm"
              onValueChange={(v) => handleLevelChange(v as string)}
              options={levelOptions}
              disabled={saving}
            />
          </ConfigPageRow>
          <ConfigPageRow
            label={t('logging.sensitiveDiagnostics.label')}
            description={t('logging.sensitiveDiagnostics.description')}
            align="center"
          >
            <Switch
              checked={includeSensitiveDiagnostics}
              onChange={(e) => {
                void handleSensitiveDiagnosticsChange(e.target.checked);
              }}
              disabled={saving}
            />
          </ConfigPageRow>
          <ConfigPageRow
            label={t('logging.sections.path')}
            description={t('logging.path.description')}
            multiline
          >
            <div className="openbitfun-logging-config__path-row" data-openbitfun-component="application-settings" data-openbitfun-part="logPath">
              <Input
                className="openbitfun-logging-config__path-box"
                aria-label={t('logging.sections.path')}
                title={runtimeInfo?.sessionLogDir || undefined}
                value={runtimeInfo?.sessionLogDir || '-'}
                readOnly
                size="sm"
              />
              <Tooltip content={t('logging.actions.openFolderTooltip')} placement="top">
                <IconButton
                  aria-label={t('logging.actions.openFolderTooltip')}
                  variant="quiet"
                  size="sm"
                  onClick={handleOpenFolder}
                  loading={openingFolder}
                  disabled={openingFolder || !runtimeInfo?.sessionLogDir}
                  icon={<FolderOpen size={14} aria-hidden />}
                />
              </Tooltip>
            </div>
          </ConfigPageRow>
          <ConfigPageRow
            label={t('logging.diagnostics.label')}
            description={t('logging.diagnostics.description')}
            align="center"
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              leadingIcon={<Archive size={14} aria-hidden />}
              data-testid="diagnostics-export-button"
              onClick={() => {
                setExportConfirmOpen(true);
              }}
              loading={exportingDiagnostics}
              disabled={exportingDiagnostics}
            >
              {t('logging.actions.exportDiagnostics')}
            </Button>
          </ConfigPageRow>
        </ConfigPageSection>
        <Disclosure
          open={advancedOpen}
          onOpenChange={setAdvancedOpen}
          summary={tSettings('diagnosticsExtra.advancedTracingTitle', { defaultValue: '高级追踪（模型报文与 FlowChat 诊断）' })}
        >
          <ConfigPageSection title={tSettings('diagnosticsExtra.devSwitchesTitle', { defaultValue: '开发期诊断开关' })}>
            <ConfigPageRow
              label={tSettings('diagnosticsExtra.modelExchangeLabel', { defaultValue: '模型请求 / 响应报文追踪' })}
              description={tSettings('diagnosticsExtra.modelExchangeDesc', { defaultValue: '记录模型接口请求与响应报文，便于排查接口与工具调用问题' })}
              align="center"
              data-setting-row="diagnostics.trace"
            >
              <Select
                size="sm"
                value={modelExchangeMode}
                disabled={saving || traceLoadFailed}
                options={[
                  { value: 'off', label: tSettings('diagnosticsExtra.modeOff', { defaultValue: '关闭' }) },
                  { value: 'usage_only', label: tSettings('diagnosticsExtra.modeUsageOnly', { defaultValue: '仅记录用量' }) },
                  { value: 'full', label: tSettings('diagnosticsExtra.modeFull', { defaultValue: '完整报文' }) },
                ]}
                onValueChange={(val) => {
                  const next = String(Array.isArray(val) ? val[0] : val) as 'off' | 'usage_only' | 'full';
                  const previous = modelExchangeMode;
                  editRevision.current += 1;
                  setModelExchangeMode(next);
                  setSaving(true);
                  void configManager.setConfig('app.logging.model_exchange_tracing', { mode: next })
                    .then(() => showMessage('success', tSettings('diagnosticsExtra.modelExchangeSaved', { defaultValue: '已更新模型报文追踪模式' })))
                    .catch(() => {
                      setModelExchangeMode(previous);
                      showMessage('error', t('logging.messages.saveFailed'));
                    })
                    .finally(() => setSaving(false));
                }}
              />
            </ConfigPageRow>
            <ConfigPageRow
              label={tSettings('diagnosticsExtra.flowChatLabel', { defaultValue: 'FlowChat 状态机诊断日志' })}
              description={tSettings('diagnosticsExtra.flowChatDesc', { defaultValue: '记录流式对话视口与状态机细节诊断信息' })}
              align="center"
            >
              <Switch
                checked={flowChatDiagnostics}
                disabled={saving || flowChatLoadFailed}
                onChange={(e) => {
                  const next = e.target.checked;
                  const previous = flowChatDiagnostics;
                  editRevision.current += 1;
                  setFlowChatDiagnostics(next);
                  setSaving(true);
                  void configManager.setConfig('app.logging.flow_chat_diagnostics', next)
                    .then(() => showMessage('success', tSettings('diagnosticsExtra.flowChatSaved', { defaultValue: '已更新 FlowChat 诊断开关' })))
                    .catch(() => {
                      setFlowChatDiagnostics(previous);
                      showMessage('error', t('logging.messages.saveFailed'));
                    })
                    .finally(() => setSaving(false));
                }}
              />
            </ConfigPageRow>
          </ConfigPageSection>
        </Disclosure>
        <ConfirmDialog
          open={exportConfirmOpen}
          onOpenChange={() => setExportConfirmOpen(false)}
          onConfirm={() => void handleExportDiagnostics()}
          title={t('logging.diagnostics.confirmTitle')}
          message={t(includeSensitiveDiagnostics
            ? 'logging.diagnostics.confirmSensitive'
            : 'logging.diagnostics.confirmStandard')}
          confirmText={t('logging.diagnostics.confirmAction')}
          type={includeSensitiveDiagnostics ? 'warning' : 'info'}
        />
      </div>
    </div>
  );
}
function DiagnosticsSettingsPage({ embedded = false }: Partial<SettingsPageProps> & { embedded?: boolean }) {

  return <SettingsPage pageId="data.diagnostics" embedded={embedded} data-openbitfun-component="application-settings" data-openbitfun-part="root"><LoggingSection /></SettingsPage>;
}
export default DiagnosticsSettingsPage;
