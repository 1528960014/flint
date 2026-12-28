import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button, Dialog, DialogBody, DialogClose, DialogDescription, DialogFooter,
  DialogHeader, DialogHeaderActions, DialogHeading, DialogTitle,
  IconButton, ScrollArea, SearchField,
} from '@openbitfun/ui';
import { Check, Plus, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { aiApi } from '@/infrastructure/api';
import type { RemoteModelInfo } from '@/infrastructure/api/service-api/AIApi';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { modelNameLookupKey } from '../../pages/ai/modelSettingsDraftHelpers';
import { modelsCopy } from './copy';
import type { ProviderSummary } from './modelsState';
import type { AddModelsOptions, AddModelsResult } from './useModelsData';

const INITIAL_VISIBLE_LIMIT = 150;
const VISIBLE_STEP = 150;

function formatContextBadge(tokens?: number): string | null {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

interface Props {
  summary: ProviderSummary;
  onAddModels: (modelNames: readonly string[], options?: AddModelsOptions) => Promise<AddModelsResult>;
  onSwitchToManual: () => void;
  onClose: () => void;
}

export function ProviderModelDiscoveryDialog({
  summary,
  onAddModels,
  onSwitchToManual,
  onClose,
}: Props) {
  const { i18n } = useTranslation('settings/models');
  const copy = modelsCopy(i18n?.language);
  const scope = getActiveSurfaceScope();
  const [models, setModels] = useState<RemoteModelInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Map<string, string>>(new Map());
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_LIMIT);
  const requestSeq = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const existingKeys = useMemo(
    () => new Set(summary.models.map(item => modelNameLookupKey(item.model_name))),
    [summary.models],
  );

  const representative = useMemo(
    () => summary.models.find(item => item.api_key?.trim()) ?? summary.models[0],
    [summary.models],
  );

  const repApiKey = representative?.api_key ?? '';
  const repHeadersJson = useMemo(
    () => (representative?.custom_headers ? JSON.stringify(representative.custom_headers) : ''),
    [representative?.custom_headers],
  );
  const repHeadersMode = representative?.custom_headers_mode;
  const repSkipSsl = representative?.skip_ssl_verify;

  const fetchModels = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setFetchError(null);
    setSaveError(null);
    try {
      const requestConfig: Record<string, unknown> = {
        base_url: summary.baseUrl,
        api_key: repApiKey,
        provider: summary.format,
      };
      if (repHeadersJson && repHeadersJson !== '{}') {
        requestConfig.custom_headers = JSON.parse(repHeadersJson);
      }
      if (repHeadersMode) {
        requestConfig.custom_headers_mode = repHeadersMode;
      }
      if (typeof repSkipSsl === 'boolean') {
        requestConfig.skip_ssl_verify = repSkipSsl;
      }
      const list = await aiApi.listModelsByConfig(requestConfig);
      if (!scope.isCurrent() || seq !== requestSeq.current) return;
      const deduped: RemoteModelInfo[] = [];
      const seen = new Set<string>();
      for (const item of Array.isArray(list) ? list : []) {
        const id = item?.id?.trim();
        if (!id) continue;
        const key = modelNameLookupKey(id);
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push({ ...item, id });
      }
      setModels(deduped);
      if (!deduped.length) setFetchError(copy.fetchEmpty);
    } catch (error) {
      if (!scope.isCurrent() || seq !== requestSeq.current) return;
      setModels([]);
      setFetchError(error instanceof Error && error.message.trim() ? error.message : copy.fetchFailed);
    } finally {
      if (scope.isCurrent() && seq === requestSeq.current) setLoading(false);
    }
  }, [copy.fetchEmpty, copy.fetchFailed, repApiKey, repHeadersJson, repHeadersMode, repSkipSsl, scope, summary.baseUrl, summary.format]);

  useEffect(() => {
    void fetchModels();
    return () => { requestSeq.current += 1; };
  }, [fetchModels]);

  useEffect(() => {
    setVisibleLimit(INITIAL_VISIBLE_LIMIT);
  }, [query, models]);

  const normalizedQuery = query.trim().toLowerCase();
  const filteredModels = useMemo(() => (
    !normalizedQuery
      ? models
      : models.filter(item => `${item.id} ${item.display_name ?? ''}`.toLowerCase().includes(normalizedQuery))
  ), [models, normalizedQuery]);

  const renderedModels = useMemo(
    () => filteredModels.length > visibleLimit ? filteredModels.slice(0, visibleLimit) : filteredModels,
    [filteredModels, visibleLimit],
  );
  const remainingCount = filteredModels.length - renderedModels.length;

  const selectableFiltered = useMemo(
    () => filteredModels.filter(item => !existingKeys.has(modelNameLookupKey(item.id))),
    [existingKeys, filteredModels],
  );

  const selectedIds = useMemo(
    () => Array.from(selected.entries())
      .filter(([key]) => !existingKeys.has(key))
      .map(([, id]) => id),
    [existingKeys, selected],
  );

  const toggleModel = (modelId: string, checked: boolean) => {
    const key = modelNameLookupKey(modelId);
    if (existingKeys.has(key)) return;
    setSaveError(null);
    setSelected(prev => {
      const next = new Map(prev);
      if (checked) next.set(key, modelId);
      else next.delete(key);
      return next;
    });
  };

  const selectFiltered = () => {
    setSaveError(null);
    setSelected(prev => {
      const next = new Map(prev);
      for (const item of selectableFiltered) {
        next.set(modelNameLookupKey(item.id), item.id);
      }
      return next;
    });
  };

  const handleConfirmAdd = async () => {
    if (!selectedIds.length || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const contextWindows: Record<string, number | undefined> = {};
      for (const item of models) {
        if (typeof item.context_window === 'number' && Number.isInteger(item.context_window) && item.context_window > 0) {
          contextWindows[item.id] = item.context_window;
          contextWindows[modelNameLookupKey(item.id)] = item.context_window;
        }
      }
      await onAddModels(selectedIds, { contextWindows });
      onClose();
    } catch (error) {
      setSaveError(error instanceof Error && error.message.trim() ? error.message : copy.saveFailed);
    } finally {
      setSaving(false);
    }
  };

  const dismiss = () => { if (!saving) onClose(); };

  return (
    <Dialog open size="lg" initialFocusRef={searchRef} onOpenChange={open => { if (!open) dismiss(); }} data-testid="settings-provider-model-discovery-dialog">
      <DialogHeader>
        <DialogHeading>
          <DialogTitle>{copy.discoverTitle(summary.name)}</DialogTitle>
          <DialogDescription>{loading ? copy.discoverLoading : copy.discoverCount(models.length)}</DialogDescription>
        </DialogHeading>
        <DialogHeaderActions>
          <IconButton size="sm" variant="quiet" aria-label={copy.discoverRefresh} title={copy.discoverRefresh}
            data-testid="settings-provider-discovery-refresh" icon={<RefreshCw size={14} />}
            loading={loading} disabled={saving} onClick={() => void fetchModels()} />
          {!saving && <DialogClose />}
        </DialogHeaderActions>
      </DialogHeader>

      <DialogBody>
        <div className="sv-models-discovery">
          <div className="sv-models-discovery__toolbar">
            <SearchField
              ref={searchRef}
              size="sm"
              value={query}
              aria-label={copy.discoverSearch}
              placeholder={copy.discoverSearch}
              onValueChange={setQuery}
            />
            {selectableFiltered.length > 0 && (
              <Button size="sm" variant="outline" disabled={saving} onClick={selectFiltered}>
                {copy.discoverSelectFiltered}
              </Button>
            )}
            {selectedIds.length > 0 && (
              <Button size="sm" variant="quiet" disabled={saving} onClick={() => setSelected(new Map())}>
                {copy.discoverClearSelection}
              </Button>
            )}
          </div>

          {fetchError && !loading && (
            <div role="alert" className="sv-models-discovery__status" data-tone="error">
              <span>{fetchError}</span>
              <div className="sv-models-actions">
                <Button size="xs" variant="outline" onClick={() => void fetchModels()}>{copy.retry}</Button>
                <Button size="xs" variant="quiet" onClick={() => { onClose(); onSwitchToManual(); }}>
                  {copy.discoverManualFallback}
                </Button>
              </div>
            </div>
          )}

          {saveError && (
            <p role="alert" className="sv-models-error">{saveError}</p>
          )}

          {loading ? (
            <div className="sv-models-empty" role="status">{copy.discoverLoading}</div>
          ) : models.length > 0 ? (
            <ScrollArea
              className="sv-models-discovery__scroll"
              onScroll={remainingCount > 0 ? event => {
                const target = event.currentTarget;
                if (target.scrollHeight - target.scrollTop - target.clientHeight < 120) {
                  setVisibleLimit(curr => curr + VISIBLE_STEP);
                }
              } : undefined}
            >
              <div className="sv-models-discovery__pills">
                {renderedModels.length === 0 ? (
                  <div className="sv-models-empty">{copy.noMatches}</div>
                ) : renderedModels.map(item => {
                  const key = modelNameLookupKey(item.id);
                  const alreadyAdded = existingKeys.has(key);
                  const isSelected = selected.has(key);
                  const active = alreadyAdded || isSelected;
                  const ctxBadge = formatContextBadge(item.context_window);
                  const subtitle = item.display_name && item.display_name !== item.id ? item.display_name : undefined;
                  const titleParts = [
                    subtitle ? `${item.id} (${subtitle})` : item.id,
                    ctxBadge ? `Context: ${ctxBadge}` : null,
                    item.is_embedding ? copy.discoverEmbedding : null,
                    alreadyAdded ? copy.discoverAlreadyAdded : null,
                  ].filter(Boolean);
                  return (
                    <Button
                      key={item.id}
                      type="button"
                      size="xs"
                      variant={isSelected ? 'fill' : 'outline'}
                      className={alreadyAdded ? 'sv-models-discovery__pill sv-models-discovery__pill--added' : 'sv-models-discovery__pill'}
                      aria-pressed={active}
                      disabled={alreadyAdded || saving}
                      title={titleParts.join(' · ')}
                      data-testid="discovery-model-item"
                      data-model-id={item.id}
                      data-already-added={alreadyAdded ? 'true' : undefined}
                      leadingIcon={active ? <Check size={12} aria-hidden="true" /> : <Plus size={12} aria-hidden="true" />}
                      onClick={() => toggleModel(item.id, !isSelected)}
                    >
                      <span className="sv-models-mono">{item.id}</span>
                      {ctxBadge && <span className="sv-models-discovery__pill-tag">{ctxBadge}</span>}
                      {item.is_embedding && <span className="sv-models-discovery__pill-tag">{copy.discoverEmbedding}</span>}
                      {alreadyAdded && <span className="sv-models-discovery__pill-tag sv-models-discovery__pill-tag--added">{copy.discoverAlreadyAdded}</span>}
                    </Button>
                  );
                })}
                {remainingCount > 0 && (
                  <Button size="xs" variant="quiet" onClick={() => setVisibleLimit(curr => curr + VISIBLE_STEP)}>
                    +{remainingCount}
                  </Button>
                )}
              </div>
            </ScrollArea>
          ) : null}
        </div>
      </DialogBody>

      <DialogFooter>
        <Button size="sm" variant="quiet" disabled={saving} onClick={() => { onClose(); onSwitchToManual(); }}>
          {copy.discoverManualFallback}
        </Button>
        <div className="sv-models-actions">
          <Button size="sm" variant="outline" disabled={saving} onClick={dismiss}>{copy.cancel}</Button>
          <Button
            size="sm"
            variant="primary"
            disabled={selectedIds.length === 0 || saving}
            loading={saving}
            onClick={() => void handleConfirmAdd()}
          >
            {copy.discoverAddSelected(selectedIds.length)}
          </Button>
        </div>
      </DialogFooter>
    </Dialog>
  );
}
