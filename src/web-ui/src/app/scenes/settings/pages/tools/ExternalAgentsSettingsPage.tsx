import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useSettingsStore } from '@/app/scenes/settings/settingsStore';
import type { SettingsPageProps } from '@/app/scenes/settings/settingsTypes';
import AcpAgentsConfig from '@/infrastructure/config/components/AcpAgentsConfig';
import { ACPClientAPI } from '@/infrastructure/api/service-api/ACPClientAPI';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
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

const ExternalAgentsSettingsPage: React.FC<SettingsPageProps & { embedded?: boolean }> = ({
  viewId,
  navigationRequestId,
  embedded = false,
}) => {
  const { t } = useI18n('settings/acp-agents');
  const { t: tSettings } = useI18n('settings');
  const { success: notifySuccess } = useNotification();
  const setActiveView = useSettingsStore((state) => state.setActiveView);

  const [lastNonJsonView, setLastNonJsonView] = useState<'local' | 'accounts' | 'ssh'>(
    viewId === 'ssh' ? 'ssh' : viewId === 'accounts' ? 'accounts' : 'local',
  );
  // Only the committed route opens/closes the dialog. A requested view change
  // can still be cancelled by the settings draft guard.
  const jsonModalOpen = viewId === 'json';
  const effectiveView = jsonModalOpen ? lastNonJsonView : viewId === 'ssh' ? 'ssh' : viewId === 'accounts' ? 'accounts' : 'local';
  const configView: 'local' | 'ssh' = effectiveView === 'ssh' ? 'ssh' : 'local';
  const [surface] = useState(getActiveSurfaceScope);
  const [jsonInitialValue, setJsonInitialValue] = useState('');
  const [jsonLoading, setJsonLoading] = useState(true);
  const [jsonLoadError, setJsonLoadError] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const loadAcpJson = useCallback(async () => {
    if (!surface.isCurrent()) return;
    const seq = ++loadSeqRef.current;
    const isCurrent = () => seq === loadSeqRef.current && surface.isCurrent();
    setJsonLoading(true);
    setJsonLoadError(null);
    try {
      const raw = await ACPClientAPI.loadJsonConfig();
      if (!isCurrent()) return;
      setJsonInitialValue(formatAcpJsonText(raw));
    } catch (error) {
      if (!isCurrent()) return;
      setJsonLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (isCurrent()) {
        setJsonLoading(false);
      }
    }
  }, [surface]);

  useLayoutEffect(() => {
    if (!jsonModalOpen) {
      setLastNonJsonView(effectiveView);
      return;
    }
    void loadAcpJson();
    return () => { loadSeqRef.current += 1; };
  }, [effectiveView, jsonModalOpen, loadAcpJson]);

  const handleSaveAcpJson = useCallback(
    async (nextJson: string): Promise<boolean> => {
      const parsed = JSON.parse(nextJson);
      const validation = validateAcpJsonSchema(parsed, t);
      if (!validation.valid) {
        throw new Error(validation.error || t('notifications.invalidJson'));
      }

      const seq = loadSeqRef.current;
      const formatted = JSON.stringify(parsed, null, 2);
      await ACPClientAPI.saveJsonConfig(formatted);
      if (seq !== loadSeqRef.current || !surface.isCurrent()) return false;
      setJsonInitialValue(formatted);
      // Ensure AcpAgentsConfig refreshes immediately, including when deleting the last entry.
      window.dispatchEvent(new Event('openbitfun:acp-clients-changed'));
      notifySuccess(t('notifications.saveSuccess'));
      return true;
    },
    [notifySuccess, surface, t],
  );

  return (
    <>
      <AcpAgentsConfig
        navigationRequestId={navigationRequestId}
        onViewChange={setActiveView}
        settingsDraftEnabled
        presentation={embedded ? 'embedded' : 'page'}
        viewId={configView}
        localTopSlot={(
          <Disclosure
            key={effectiveView === 'accounts' ? 'accounts-open' : 'accounts'}
            summary={tSettings('acpExtra.antigravityAccountsTitle', { defaultValue: 'Antigravity 账号池（Google OAuth）' })}
            defaultOpen={effectiveView === 'accounts'}
          >
            <AntigravityAccountsSection />
          </Disclosure>
        )}
      />
      <SharedJsonConfigModal
        open={jsonModalOpen}
        draftScope={{ pageId: 'tools.external-agents', viewId: 'json' }}
        title={t('json.title')}
        description={t('json.description')}
        secretWarning={t('security.secretWarning')}
        initialValue={jsonInitialValue}
        loading={jsonLoading}
        loadingLabel={t('clients.loading')}
        loadError={jsonLoadError}
        saveLabel={t('actions.saveJson')}
        saveFailedLabel={t('notifications.saveFailed')}
        cancelLabel={t('actions.cancel')}
        formatLabel={t('actions.formatJson')}
        revertLabel={t('actions.revert')}
        retryLabel={t('actions.retry')}
        placeholder={`{\n  "acpClients": {\n    "antigravity": {\n      "command": "agy",\n      "args": ["acp"],\n      "env": {}\n    }\n  }\n}`}
        validateParsed={(parsed) => validateAcpJsonSchema(parsed, t)}
        onSave={handleSaveAcpJson}
        onClose={() => setActiveView(lastNonJsonView)}
        onRetryLoad={() => void loadAcpJson()}
        testIdPrefix="acp-json"
      />
    </>
  );
};

export default ExternalAgentsSettingsPage;
