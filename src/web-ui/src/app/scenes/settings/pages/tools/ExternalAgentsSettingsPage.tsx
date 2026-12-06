import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSettingsStore } from '@/app/scenes/settings/settingsStore';
import type { SettingsPageProps } from '@/app/scenes/settings/settingsTypes';
import AcpAgentsConfig, { type AcpConfigView } from '@/infrastructure/config/components/AcpAgentsConfig';
import { ACPClientAPI } from '@/infrastructure/api/service-api/ACPClientAPI';
import { Disclosure } from '@openbitfun/ui';
import { AntigravityAccountsSection } from '@/features/antigravity';
import { useI18n } from '@/infrastructure/i18n';
import { useNotification } from '@/shared/notification-system';
import {
  SharedJsonConfigModal,
  type SharedJsonConfigValidationResult,
} from './SharedJsonConfigModal';

export function validateAcpJsonSchema(
  parsed: unknown,
  t: (key: string, options?: Record<string, unknown>) => string,
): SharedJsonConfigValidationResult {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: t('json.schemaRequired') };
  }

  const record = parsed as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, 'acpClients')) {
    return { valid: false, error: t('json.schemaRequired') };
  }

  const clients = record.acpClients;
  if (!clients || typeof clients !== 'object' || Array.isArray(clients)) {
    return { valid: false, error: t('json.schemaRequired') };
  }

  for (const [id, entry] of Object.entries(clients as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { valid: false, error: t('json.clientMustBeObject', { id }) };
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.command !== 'string' || !item.command.trim()) {
      return { valid: false, error: t('json.commandRequired', { id }) };
    }
    if (
      item.args !== undefined &&
      (!Array.isArray(item.args) || item.args.some((arg) => typeof arg !== 'string'))
    ) {
      return { valid: false, error: t('json.argsMustBeArray', { id }) };
    }
    if (
      item.env !== undefined &&
      (!item.env || typeof item.env !== 'object' || Array.isArray(item.env))
    ) {
      return { valid: false, error: t('json.envMustBeObject', { id }) };
    }
  }

  return { valid: true };
}

function formatAcpJsonText(raw: string): string {
  try {
    const parsed = JSON.parse(raw || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (Object.prototype.hasOwnProperty.call(parsed, 'acpClients')) {
        return JSON.stringify(parsed, null, 2);
      }
      return JSON.stringify({ acpClients: parsed }, null, 2);
    }
  } catch {
    // Keep raw text when unparseable so the user can repair it directly.
  }
  return raw || JSON.stringify({ acpClients: {} }, null, 2);
}

const ExternalAgentsSettingsPage: React.FC<SettingsPageProps> = ({
  viewId,
  navigationRequestId,
}) => {
  const { t } = useI18n('settings/acp-agents');
  const { t: tSettings } = useI18n('settings');
  const { success: notifySuccess } = useNotification();
  const setActiveView = useSettingsStore((state) => state.setActiveView);

  const [lastNonJsonView, setLastNonJsonView] = useState<'local' | 'ssh'>(
    viewId === 'ssh' ? 'ssh' : 'local',
  );
  const [jsonModalOpen, setJsonModalOpen] = useState(viewId === 'json');
  const [jsonInitialValue, setJsonInitialValue] = useState('');
  const [jsonLoading, setJsonLoading] = useState(false);
  const [jsonLoadError, setJsonLoadError] = useState<string | null>(null);
  const [jsonSaving, setJsonSaving] = useState(false);
  const loadSeqRef = useRef(0);

  const loadAcpJson = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setJsonLoading(true);
    setJsonLoadError(null);
    try {
      const raw = await ACPClientAPI.loadJsonConfig();
      if (seq !== loadSeqRef.current) return;
      setJsonInitialValue(formatAcpJsonText(raw));
    } catch (error) {
      if (seq !== loadSeqRef.current) return;
      setJsonLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (seq === loadSeqRef.current) {
        setJsonLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (viewId === 'json') {
      setJsonModalOpen(true);
      void loadAcpJson();
      return;
    }
    const nextView: 'local' | 'ssh' = viewId === 'ssh' ? 'ssh' : 'local';
    setLastNonJsonView(nextView);
    setJsonModalOpen(false);
  }, [viewId, navigationRequestId, loadAcpJson]);

  const handleViewChange = useCallback(
    (nextView: AcpConfigView) => {
      if (nextView === 'json') {
        setJsonModalOpen(true);
        void loadAcpJson();
        setActiveView('json');
        return;
      }
      setLastNonJsonView(nextView);
      setJsonModalOpen(false);
      setActiveView(nextView);
    },
    [loadAcpJson, setActiveView],
  );

  const handleCloseJsonModal = useCallback(() => {
    setJsonModalOpen(false);
    setActiveView(lastNonJsonView);
  }, [lastNonJsonView, setActiveView]);

  const handleSaveAcpJson = useCallback(
    async (nextJson: string): Promise<boolean> => {
      const parsed = JSON.parse(nextJson);
      const validation = validateAcpJsonSchema(parsed, t);
      if (!validation.valid) {
        throw new Error(validation.error || t('notifications.invalidJson'));
      }

      setJsonSaving(true);
      try {
        const formatted = JSON.stringify(parsed, null, 2);
        await ACPClientAPI.saveJsonConfig(formatted);
        setJsonInitialValue(formatted);
        // Ensure AcpAgentsConfig refreshes immediately, including when deleting the last entry.
        window.dispatchEvent(new Event('openbitfun:acp-clients-changed'));
        notifySuccess(t('notifications.saveSuccess'));
        return true;
      } finally {
        setJsonSaving(false);
      }
    },
    [notifySuccess, t],
  );

  return (
    <>
      <AcpAgentsConfig
        navigationRequestId={navigationRequestId}
        onViewChange={handleViewChange}
        settingsDraftEnabled
        viewId={lastNonJsonView}
        localTopSlot={(
          <Disclosure
            key={viewId === 'accounts' ? 'accounts-open' : 'accounts'}
            summary={tSettings('acpExtra.antigravityAccountsTitle', { defaultValue: 'Antigravity 账号池（Google OAuth）' })}
            defaultOpen={viewId === 'accounts'}
          >
            <AntigravityAccountsSection />
          </Disclosure>
        )}
      />
      <SharedJsonConfigModal
        open={jsonModalOpen}
        title={t('json.title')}
        description={t('json.description')}
        secretWarning={t('security.secretWarning')}
        initialValue={jsonInitialValue}
        loading={jsonLoading}
        loadingLabel={t('clients.loading')}
        loadError={jsonLoadError}
        saving={jsonSaving}
        saveLabel={t('actions.saveJson')}
        cancelLabel={t('actions.cancel')}
        formatLabel={t('actions.formatJson')}
        revertLabel={t('actions.revert')}
        retryLabel={t('actions.retry')}
        placeholder={`{\n  "acpClients": {\n    "antigravity": {\n      "command": "agy",\n      "args": ["acp"],\n      "env": {}\n    }\n  }\n}`}
        validateParsed={(parsed) => validateAcpJsonSchema(parsed, t)}
        onSave={handleSaveAcpJson}
        onClose={handleCloseJsonModal}
        onRetryLoad={() => void loadAcpJson()}
        testIdPrefix="acp-json"
      />
    </>
  );
};

export default ExternalAgentsSettingsPage;
