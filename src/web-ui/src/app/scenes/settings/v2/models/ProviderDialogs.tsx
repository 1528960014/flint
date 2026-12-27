import { useMemo, useRef, useState } from 'react';
import { Button, Combobox, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { aiApi } from '@/infrastructure/api';
import { requestSettingsDraftExit, useSettingsDraft } from '@/infrastructure/config/settingsDraftRegistry';
import type { AIModelConfig, SubscriptionProvider } from '@/infrastructure/config/types';
import { authForAccounts } from '@/infrastructure/config/components/modelRouting';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { modelsCopy } from './copy';
import {
  API_FORMATS,
  buildNewProviderModels,
  isValidProviderBaseUrl,
  parseModelNameList,
  sortedPresetTemplates,
  type ProviderSummary,
} from './modelsState';

function DialogShell({ id, title, dirty, saving, error, onSave, onClose, saveLabel, cancelLabel, children }: {
  id: string;
  title: string;
  dirty: boolean;
  saving: boolean;
  error: string | null;
  onSave: () => Promise<boolean>;
  onClose: () => void;
  saveLabel: string;
  cancelLabel: string;
  children: React.ReactNode;
}) {
  useSettingsDraft({
    id,
    pageId: 'ai.models',
    label: title,
    dirty,
    saving,
    save: onSave,
    discard: () => undefined,
  });
  const dismiss = () => { if (!saving) requestSettingsDraftExit([id], onClose); };
  return (
    <Dialog open size="sm" onOpenChange={open => { if (!open) dismiss(); }}>
      <DialogHeader><DialogTitle>{title}</DialogTitle>{!saving && <DialogClose />}</DialogHeader>
      <DialogBody>
        <div className="sv-models-dialog-grid">
          {children}
          {error && <p role="alert" className="sv-models-error">{error}</p>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button size="sm" variant="outline" disabled={saving} onClick={dismiss}>{cancelLabel}</Button>
        <Button size="sm" variant="primary" disabled={saving || !dirty} loading={saving} onClick={() => void onSave()}>
          {saveLabel}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function AddProviderDialog({ existingModels, initialSubscription, onCreate, onClose }: {
  existingModels: AIModelConfig[];
  initialSubscription?: { provider: string; accountId: string; name: string; format: string; baseUrl: string };
  onCreate: (records: AIModelConfig[]) => Promise<void>;
  onClose: () => void;
}) {
  const { i18n } = useTranslation('settings/models');
  const copy = modelsCopy(i18n?.language);
  const scope = getActiveSurfaceScope();
  const presets = useMemo(() => sortedPresetTemplates(), []);
  const [presetId, setPresetId] = useState('custom');
  const [name, setName] = useState(initialSubscription?.name ?? '');
  const [format, setFormat] = useState(initialSubscription?.format || 'openai');
  const [baseUrl, setBaseUrl] = useState(initialSubscription?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [modelsText, setModelsText] = useState('');
  const [fetching, setFetching] = useState(false);
  const [truncatedCount, setTruncatedCount] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = useRef(false);
  const fetchSeq = useRef(0);
  const isSubscription = Boolean(initialSubscription);

  const presetOptions = useMemo(() => [
    { value: 'custom', label: copy.customProvider },
    ...presets.map(item => ({ value: item.id, label: item.name, description: item.baseUrl })),
  ], [copy.customProvider, presets]);

  const applyPreset = (id: string) => {
    setPresetId(id);
    setError(null);
    const tpl = presets.find(item => item.id === id);
    if (!tpl) return;
    setName(tpl.name);
    setFormat(tpl.format);
    setBaseUrl(tpl.baseUrl);
    if (tpl.models.length) setModelsText(tpl.models.slice(0, 3).join(', '));
  };

  const fetchList = async () => {
    if (!isValidProviderBaseUrl(baseUrl)) { setError(copy.invalidUrl); return; }
    const seq = ++fetchSeq.current;
    setFetching(true);
    setError(null);
    setTruncatedCount(0);
    try {
      const list = await aiApi.listModelsByConfig({
        base_url: baseUrl.trim(),
        api_key: apiKey.trim(),
        provider: format,
      });
      if (!scope.isCurrent() || seq !== fetchSeq.current) return;
      const allIds = list.map(item => item.id).filter(Boolean);
      const ids = allIds.slice(0, 6);
      if (!ids.length) setError(copy.fetchEmpty);
      else {
        setModelsText(ids.join(', '));
        if (allIds.length > ids.length) setTruncatedCount(allIds.length - ids.length);
      }
    } catch {
      if (scope.isCurrent() && seq === fetchSeq.current) setError(copy.fetchFailed);
    } finally {
      if (scope.isCurrent() && seq === fetchSeq.current) setFetching(false);
    }
  };

  const dirty = Boolean(name.trim() || baseUrl.trim() || apiKey.trim() || modelsText.trim());

  const save = async () => {
    if (locked.current) return false;
    if (!name.trim()) { setError(copy.requiredName); return false; }
    if (!isValidProviderBaseUrl(baseUrl)) { setError(copy.invalidUrl); return false; }
    const modelNames = parseModelNameList(modelsText);
    if (!modelNames.length) { setError(copy.requiredModel); return false; }
    locked.current = true;
    setSaving(true);
    setError(null);
    try {
      const records = buildNewProviderModels({
        existingModels,
        providerName: name.trim(),
        format,
        baseUrl: baseUrl.trim(),
        apiKey: initialSubscription ? '' : apiKey.trim(),
        modelNames,
        templateId: !isSubscription && presetId !== 'custom' ? presetId : undefined,
      }).map(record => (initialSubscription ? {
        ...record,
        auth: authForAccounts(initialSubscription.provider as SubscriptionProvider, [initialSubscription.accountId]),
        metadata: {
          ...record.metadata,
          subscription_provider: initialSubscription.provider,
          subscription_account_id: initialSubscription.accountId,
        },
      } : record));
      await onCreate(records);
      if (scope.isCurrent()) onClose();
      return true;
    } catch (reason) {
      if (scope.isCurrent()) setError(reason instanceof Error ? reason.message : copy.saveFailed);
      return false;
    } finally {
      locked.current = false;
      if (scope.isCurrent()) setSaving(false);
    }
  };

  return (
    <DialogShell
      id="models.add-provider"
      title={copy.addProvider}
      dirty={dirty}
      saving={saving}
      error={error}
      onSave={save}
      onClose={onClose}
      saveLabel={copy.save}
      cancelLabel={copy.cancel}
    >
      {!isSubscription && (
        <Field label={copy.providerPreset} controlWidth="fill">
          <Combobox
            size="sm"
            value={presetId}
            options={presetOptions}
            disabled={saving}
            onValueChange={val => applyPreset(String(Array.isArray(val) ? (val[0] ?? 'custom') : val))}
          />
        </Field>
      )}
      <Field label={copy.providerName} required controlWidth="fill">
        <Input size="sm" value={name} disabled={saving} onChange={e => setName(e.target.value)} />
      </Field>
      <Field label={copy.format} controlWidth="fill">
        <Select
          size="sm"
          value={format}
          disabled={saving || isSubscription}
          options={API_FORMATS.map(item => ({ value: item.value, label: item.label }))}
          onValueChange={val => setFormat(String(val))}
        />
      </Field>
      <Field label={copy.endpoint} required controlWidth="fill">
        <Input size="sm" value={baseUrl} disabled={saving || isSubscription} placeholder="https://api.openai.com/v1"
          onChange={e => setBaseUrl(e.target.value)} />
      </Field>
      {!isSubscription && (
        <Field label={copy.credentials} description={copy.storageNote} controlWidth="fill">
          <Input size="sm" type="password" autoComplete="new-password" value={apiKey} disabled={saving}
            onChange={e => setApiKey(e.target.value)} />
        </Field>
      )}
      <Field label={copy.initialModels} required description={truncatedCount > 0 ? `${copy.initialModelsHint} (+${truncatedCount} more)` : copy.initialModelsHint} controlWidth="fill">
        <div className="sv-models-actions">
          <Input size="sm" value={modelsText} disabled={saving} placeholder="gpt-4o, gpt-4o-mini"
            onChange={e => setModelsText(e.target.value)} style={{ flex: 1 }} />
          <Button size="sm" variant="outline" disabled={saving || fetching} loading={fetching} onClick={() => void fetchList()}>
            {fetching ? copy.fetching : copy.fetchModels}
          </Button>
        </div>
      </Field>
    </DialogShell>
  );
}

export function UpdateApiKeyDialog({ summary, onSave, onClose }: {
  summary: ProviderSummary;
  onSave: (apiKey: string) => Promise<void>;
  onClose: () => void;
}) {
  const { i18n } = useTranslation('settings/models');
  const copy = modelsCopy(i18n?.language);
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedKey = apiKey.trim();

  const save = async () => {
    if (!trimmedKey) {
      setError(copy.keyRequired);
      return false;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(trimmedKey);
      onClose();
      return true;
    } catch {
      setError(copy.saveFailed);
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogShell
      id={`models.key.${summary.key}`}
      title={`${copy.updateKey} · ${summary.name}`}
      dirty={Boolean(trimmedKey)}
      saving={saving}
      error={error}
      onSave={save}
      onClose={onClose}
      saveLabel={copy.save}
      cancelLabel={copy.cancel}
    >
      <Field label={copy.credentials} description={`${copy.keepKeyHint} ${copy.storageNote}`} controlWidth="fill">
        <Input size="sm" type="password" autoComplete="new-password" value={apiKey} disabled={saving}
          placeholder={copy.keyPlaceholder}
          onChange={e => { setError(null); setApiKey(e.target.value); }} />
      </Field>
    </DialogShell>
  );
}

export function EditEndpointDialog({ summary, onSave, onClose }: {
  summary: ProviderSummary;
  onSave: (patch: { name: string; provider: string; base_url: string }) => Promise<void>;
  onClose: () => void;
}) {
  const { i18n } = useTranslation('settings/models');
  const copy = modelsCopy(i18n?.language);
  const [name, setName] = useState(summary.name);
  const [format, setFormat] = useState(summary.format);
  const [baseUrl, setBaseUrl] = useState(summary.baseUrl);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = name.trim() !== summary.name || format !== summary.format || baseUrl.trim() !== summary.baseUrl;

  const save = async () => {
    if (!name.trim()) { setError(copy.requiredName); return false; }
    if (!isValidProviderBaseUrl(baseUrl)) { setError(copy.invalidUrl); return false; }
    setSaving(true);
    setError(null);
    try {
      await onSave({ name: name.trim(), provider: format, base_url: baseUrl.trim() });
      onClose();
      return true;
    } catch {
      setError(copy.saveFailed);
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogShell
      id={`models.endpoint.${summary.key}`}
      title={`${copy.editEndpoint} · ${summary.name}`}
      dirty={dirty}
      saving={saving}
      error={error}
      onSave={save}
      onClose={onClose}
      saveLabel={copy.save}
      cancelLabel={copy.cancel}
    >
      <Field label={copy.providerName} required controlWidth="fill">
        <Input size="sm" value={name} disabled={saving} onChange={e => setName(e.target.value)} />
      </Field>
      <Field label={copy.format} controlWidth="fill">
        <Select
          size="sm"
          value={format}
          disabled={saving}
          options={API_FORMATS.map(item => ({ value: item.value, label: item.label }))}
          onValueChange={val => setFormat(String(val))}
        />
      </Field>
      <Field label={copy.endpoint} required controlWidth="fill">
        <Input size="sm" value={baseUrl} disabled={saving} onChange={e => setBaseUrl(e.target.value)} />
      </Field>
    </DialogShell>
  );
}
