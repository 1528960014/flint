import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, IconButton, Input, StatusPill, Switch } from '@openbitfun/ui';
import { Eye, EyeOff, FlaskConical, RefreshCw, Save } from 'lucide-react';
import { ConfigPageRow } from '@/infrastructure/config/components/common';
import {
  CloudEmbeddingTestTimeoutError,
  CLOUD_EMBEDDING_TEST_TIMEOUT_MS,
  DEFAULT_CLOUD_EMBEDDING_CONFIG,
  memoryWorkbenchApi as defaultMemoryWorkbenchApi,
  MemoryWorkbenchUnavailableError,
  type MemoryWorkbenchApi,
} from './memoryWorkbenchApi';
import type {
  MemoryCloudEmbeddingConfig,
  MemoryCloudEmbeddingTestResult,
  MemoryCloudEmbeddingWriteConfig,
} from './types';
import './MemoryEmbeddingSettings.scss';

export interface MemoryEmbeddingSettingsProps {
  api?: MemoryWorkbenchApi;
}

type ConfigStatus = 'loading' | 'ready' | 'unavailable' | 'failed';

type TestState =
  | { kind: 'idle' }
  | { kind: 'testing' }
  | { kind: 'success'; result: MemoryCloudEmbeddingTestResult }
  | { kind: 'error'; message: string; timedOut: boolean };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '';
}

export function MemoryEmbeddingSettings({ api }: MemoryEmbeddingSettingsProps) {
  const { t } = useTranslation('settings/memory');
  const activeApi = api ?? defaultMemoryWorkbenchApi;
  const [status, setStatus] = useState<ConfigStatus>('loading');
  const [config, setConfig] = useState<MemoryCloudEmbeddingConfig>(
    DEFAULT_CLOUD_EMBEDDING_CONFIG,
  );
  const [enabled, setEnabled] = useState(false);
  const [endpoint, setEndpoint] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [maskedKey, setMaskedKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [notice, setNotice] = useState('');
  const [testState, setTestState] = useState<TestState>({ kind: 'idle' });

  const applyConfig = useCallback((next: MemoryCloudEmbeddingConfig) => {
    setConfig(next);
    setEnabled(next.enabled);
    setEndpoint(next.endpoint);
    setModel(next.model);
    setHasStoredKey(next.hasApiKey === true);
    setMaskedKey(next.apiKeyMasked ?? '');
    setApiKey('');
    setShowKey(false);
    setTestState({ kind: 'idle' });
  }, []);

  const loadConfig = useCallback(async () => {
    setStatus('loading');
    setNotice('');
    try {
      const next = await activeApi.getCloudEmbeddingConfig();
      applyConfig(next);
      setStatus('ready');
    } catch (error) {
      if (error instanceof MemoryWorkbenchUnavailableError) {
        setStatus('unavailable');
        return;
      }
      setStatus('failed');
      setNotice(t('embedding.errors.loadFailed', { error: errorMessage(error) }));
    }
  }, [activeApi, applyConfig, t]);

  useEffect(() => {
    let cancelled = false;
    activeApi
      .getCloudEmbeddingConfig()
      .then(next => {
        if (cancelled) {
          return;
        }
        applyConfig(next);
        setStatus('ready');
        setNotice('');
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        if (error instanceof MemoryWorkbenchUnavailableError) {
          setStatus('unavailable');
          return;
        }
        setStatus('failed');
        setNotice(t('embedding.errors.loadFailed', { error: errorMessage(error) }));
      });
    return () => {
      cancelled = true;
    };
  }, [activeApi, applyConfig, t]);

  const endpointValue = endpoint.trim();
  const modelValue = model.trim();
  const canSave =
    status === 'ready' &&
    !saving &&
    (!enabled || (endpointValue.length > 0 && modelValue.length > 0));
  const canTest =
    status === 'ready' &&
    testState.kind !== 'testing' &&
    endpointValue.length > 0 &&
    modelValue.length > 0;

  const writeConfig = useMemo<MemoryCloudEmbeddingWriteConfig>(
    () => ({
      enabled,
      endpoint: endpointValue,
      model: modelValue,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    }),
    [enabled, endpointValue, modelValue, apiKey],
  );

  const persist = async (
    write: MemoryCloudEmbeddingWriteConfig,
    successMessage: string,
  ): Promise<boolean> => {
    setSaving(true);
    setNotice('');
    try {
      const saved = await activeApi.setCloudEmbeddingConfig(write);
      applyConfig(saved);
      setNotice(successMessage);
      return true;
    } catch (error) {
      if (error instanceof MemoryWorkbenchUnavailableError) {
        setNotice(t('embedding.errors.unavailable'));
      } else {
        setNotice(t('embedding.errors.saveFailed', { error: errorMessage(error) }));
      }
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = (next: boolean) => {
    setEnabled(next);
    setNotice('');
    setTestState({ kind: 'idle' });
    if (next || status !== 'ready' || !config.enabled) {
      return;
    }
    // Only flip `enabled: false` using the last confirmed config so invalid drafts never leak.
    void persist(
      { enabled: false, endpoint: config.endpoint, model: config.model },
      t('embedding.savedOff'),
    ).then(ok => {
      if (!ok) setEnabled(true);
    });
  };

  const handleClearKey = async () => {
    if (status !== 'ready' || saving || !hasStoredKey) return;
    setApiKey('');
    await persist(
      { enabled, endpoint: endpointValue || config.endpoint, model: modelValue || config.model, apiKey: '' },
      t('embedding.saved'),
    );
  };

  const handleSave = async () => {
    if (!canSave) {
      return;
    }
    await persist(
      writeConfig,
      writeConfig.enabled ? t('embedding.saved') : t('embedding.savedOff'),
    );
  };

  const handleReindex = async () => {
    if (!activeApi.reindexMemories || reindexing || saving || status !== 'ready') {
      return;
    }
    setReindexing(true);
    setNotice('');
    try {
      const result = await activeApi.reindexMemories();
      setNotice(t('embedding.reindexSuccess', { count: result.indexedCount }));
    } catch (error) {
      if (error instanceof MemoryWorkbenchUnavailableError) {
        setNotice(t('embedding.errors.unavailable'));
      } else {
        setNotice(t('embedding.errors.reindexFailed', { error: errorMessage(error) }));
      }
    } finally {
      setReindexing(false);
    }
  };

  const handleTest = async () => {
    if (!canTest) {
      return;
    }
    setTestState({ kind: 'testing' });
    try {
      const result = await activeApi.testCloudEmbedding(
        {
          endpoint: endpointValue,
          model: modelValue,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        },
        { timeoutMs: CLOUD_EMBEDDING_TEST_TIMEOUT_MS },
      );
      if (result.ok) {
        setTestState({ kind: 'success', result });
      } else {
        setTestState({
          kind: 'error',
          message: t('embedding.test.rejected'),
          timedOut: false,
        });
      }
    } catch (error) {
      if (error instanceof CloudEmbeddingTestTimeoutError) {
        setTestState({
          kind: 'error',
          message: t('embedding.test.timeout', {
            seconds: CLOUD_EMBEDDING_TEST_TIMEOUT_MS / 1000,
          }),
          timedOut: true,
        });
        return;
      }
      if (error instanceof MemoryWorkbenchUnavailableError) {
        setTestState({
          kind: 'error',
          message: t('embedding.errors.unavailable'),
          timedOut: false,
        });
        return;
      }
      setTestState({
        kind: 'error',
        message: t('embedding.test.failed', { error: errorMessage(error) }),
        timedOut: false,
      });
    }
  };

  return (
    <div
      className="memory-embedding"
      data-openbitfun-component="memory-embedding"
      data-openbitfun-part="root"
      data-testid="memory-embedding-settings"
    >
      <ConfigPageRow
        label={t('embedding.toggleLabel')}
        description={t('embedding.toggleHint')}
        align="center"
      >
        <div className="memory-embedding__toggle-actions">
          {status === 'loading' && (
            <StatusPill tone="neutral" shape="pill">
              {t('embedding.status.loading')}
            </StatusPill>
          )}
          {status === 'unavailable' && (
            <StatusPill tone="warning" shape="pill">
              {t('embedding.unavailable')}
            </StatusPill>
          )}
          <Switch
            data-testid="memory-embedding-toggle"
            checked={enabled}
            onCheckedChange={handleToggle}
            disabled={status !== 'ready' || saving}
            aria-label={t('embedding.toggleLabel')}
          />
        </div>
      </ConfigPageRow>

      {status === 'failed' && (
        <div className="memory-embedding__notice memory-embedding__notice--error" role="alert">
          <span>{notice}</span>
          <Button variant="outline" size="xs" onClick={() => void loadConfig()}>
            {t('embedding.actions.retry')}
          </Button>
        </div>
      )}

      {status !== 'failed' && notice && (
        <div className="memory-embedding__notice" role="status">
          {notice}
        </div>
      )}

      {enabled && (
        <div className="memory-embedding__form">
          <ConfigPageRow
            label={t('embedding.fields.endpoint.label')}
            description={t('embedding.fields.endpoint.hint')}
            align="center"
            balanced
          >
            <Input
              data-testid="memory-embedding-endpoint"
              size="sm"
              value={endpoint}
              onValueChange={setEndpoint}
              placeholder="https://api.openai.com/v1/embeddings"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              disabled={status !== 'ready' || saving}
            />
          </ConfigPageRow>

          <ConfigPageRow
            label={t('embedding.fields.apiKey.label')}
            description={t('embedding.fields.apiKey.hint')}
            align="center"
            balanced
          >
            <div className="memory-embedding__secret-row">
              <Input
                data-testid="memory-embedding-api-key"
                size="sm"
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onValueChange={setApiKey}
                placeholder={
                  hasStoredKey
                    ? maskedKey || t('embedding.fields.apiKey.stored')
                    : t('embedding.fields.apiKey.placeholder')
                }
                autoComplete="new-password"
                spellCheck={false}
                hideNativePasswordReveal
                disabled={status !== 'ready' || saving}
              />
              <IconButton
                aria-label={
                  showKey
                    ? t('embedding.fields.apiKey.hide')
                    : t('embedding.fields.apiKey.show')
                }
                icon={showKey ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
                size="sm"
                variant="outline"
                onClick={() => setShowKey(current => !current)}
              />
              {(hasStoredKey || apiKey.length > 0) && (
                <Button
                  size="sm"
                  variant="quiet"
                  disabled={status !== 'ready' || saving}
                  onClick={() => void handleClearKey()}
                >
                  {t('embedding.actions.clearKey', { defaultValue: 'Clear' })}
                </Button>
              )}
            </div>
          </ConfigPageRow>

          <ConfigPageRow
            label={t('embedding.fields.model.label')}
            description={t('embedding.fields.model.hint')}
            align="center"
            balanced
          >
            <Input
              data-testid="memory-embedding-model"
              size="sm"
              value={model}
              onValueChange={setModel}
              placeholder="text-embedding-3-small"
              autoComplete="off"
              spellCheck={false}
              disabled={status !== 'ready' || saving}
            />
          </ConfigPageRow>

          <div className="memory-embedding__form-actions">
            <div className="memory-embedding__test-status">
              {testState.kind === 'success' && (
                <StatusPill tone="success" shape="pill">
                  {t('embedding.test.success', {
                    latency: testState.result.latencyMs,
                    model: testState.result.model,
                  })}
                </StatusPill>
              )}
              {testState.kind === 'error' && (
                <StatusPill tone={testState.timedOut ? 'warning' : 'danger'} shape="pill">
                  {testState.message}
                </StatusPill>
              )}
            </div>
            <div className="memory-embedding__action-buttons">
              {config.enabled && activeApi.reindexMemories && (
                <Button
                  data-testid="memory-embedding-reindex"
                  variant="outline"
                  size="sm"
                  leadingIcon={<RefreshCw size={14} aria-hidden />}
                  disabled={status !== 'ready' || saving || reindexing}
                  loading={reindexing}
                  onClick={() => void handleReindex()}
                >
                  {t('embedding.actions.reindex')}
                </Button>
              )}
              <Button
                data-testid="memory-embedding-test"
                variant="outline"
                size="sm"
                leadingIcon={<FlaskConical size={14} aria-hidden />}
                disabled={!canTest}
                loading={testState.kind === 'testing'}
                onClick={() => void handleTest()}
              >
                {t('embedding.actions.test')}
              </Button>
              <Button
                data-testid="memory-embedding-save"
                variant="primary"
                size="sm"
                leadingIcon={<Save size={14} aria-hidden />}
                disabled={!canSave}
                loading={saving}
                onClick={() => void handleSave()}
              >
                {config.enabled ? t('embedding.actions.save') : t('embedding.actions.saveAndEnable')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
