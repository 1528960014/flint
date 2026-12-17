import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Activity,
  Bot,
  ChevronLeft,
  Cpu,
  Database,
  Layers,
  Radar,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import {
  Button,
  Input,
  ScrollArea,
  Select,
  Switch,
  type SelectOption,
} from '@openbitfun/ui';
import {
  ENGINE_OPTIONS,
  ensureChiefAssistantWorkspace,
  findChiefAssistantWorkspace,
  localizeEngineLabel,
  localizeMemoryStatus,
  localizeMemoryTrack,
  localizeThreadStatus,
  resolveChiefDisplayName,
  syncChiefWorkspaceWithConfig,
  useSuperAgentStore,
  type VectorProviderKind,
} from '@/core/super-agent';
import { useSceneStore } from '@/app/stores/sceneStore';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { notificationService } from '@/shared/notification-system';
import { useNurseryStore } from '../nurseryStore';
import './AssistantSettings.scss';
import './ChiefConfigPage.scss';

type LivingTableTab = 'timeline' | 'profiles' | 'threads';

function normalizeSelectValue(value: string | number | (string | number)[]): string {
  if (Array.isArray(value)) {
    return value[0] !== undefined ? String(value[0]) : '';
  }
  return String(value ?? '');
}

function defaultEndpointForProvider(kind: VectorProviderKind): string {
  switch (kind) {
    case 'local_ollama':
      return 'http://127.0.0.1:11434/v1';
    case 'local_open_ai_compat':
      return 'http://127.0.0.1:8080/v1';
    case 'cloud_open_ai':
    default:
      return 'https://api.openai.com/v1';
  }
}

const ChiefConfigPage: React.FC = () => {
  const { t } = useTranslation('scenes/profile');
  const { openGallery, openAssistant } = useNurseryStore();
  const { allAssistantWorkspacesList, setActiveWorkspace } = useWorkspaceContext();
  const chiefWorkspace = useMemo(
    () => findChiefAssistantWorkspace(allAssistantWorkspacesList ?? []),
    [allAssistantWorkspacesList],
  );
  const overview = useSuperAgentStore((s) => s.overview);
  const busyAction = useSuperAgentStore((s) => s.busyAction);
  const searchResult = useSuperAgentStore((s) => s.searchResult);
  const searching = useSuperAgentStore((s) => s.searching);
  const ensureSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const updateChiefConfig = useSuperAgentStore((s) => s.updateChiefConfig);
  const updateVectorConfig = useSuperAgentStore((s) => s.updateVectorConfig);
  const runPatrol = useSuperAgentStore((s) => s.runPatrol);
  const searchChiefMemory = useSuperAgentStore((s) => s.searchChiefMemory);
  const clearSearch = useSuperAgentStore((s) => s.clearSearch);

  useEffect(() => ensureSubscribed(), [ensureSubscribed]);

  const chief = overview?.chiefConfig;
  const vector = overview?.vectorConfig;

  const [displayName, setDisplayName] = useState(resolveChiefDisplayName(chief?.displayName, t('chief.title')));
  const [modelId, setModelId] = useState(chief?.modelId ?? '');
  const [maxWriteWorkers, setMaxWriteWorkers] = useState(String(chief?.maxConcurrentWriteWorkers ?? 4));
  const [maxRetryRounds, setMaxRetryRounds] = useState(String(chief?.maxRetryRounds ?? 2));
  const chiefSyncedKeyRef = useRef<string | null>(null);

  const [vectorEnabled, setVectorEnabled] = useState(vector?.enabled ?? false);
  const [vectorProvider, setVectorProvider] = useState<VectorProviderKind>(vector?.providerKind ?? 'cloud_open_ai');
  const [vectorEndpoint, setVectorEndpoint] = useState(vector?.endpoint ?? '');
  const [vectorModel, setVectorModel] = useState(vector?.model ?? '');
  const [vectorDimensions, setVectorDimensions] = useState(vector?.dimensions ? String(vector.dimensions) : '');
  const [vectorApiKey, setVectorApiKey] = useState('');
  const vectorSyncedKeyRef = useRef<string | null>(null);

  const [activeTable, setActiveTable] = useState<LivingTableTab>('timeline');
  const [searchQuery, setSearchQuery] = useState('');
  const [includeSuperseded, setIncludeSuperseded] = useState(false);

  const assistantNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const ws of allAssistantWorkspacesList ?? []) {
      const label = ws.name?.trim() || ws.assistantId || ws.id;
      map.set(ws.id, label);
      if (ws.assistantId) map.set(ws.assistantId, label);
    }
    for (const p of overview?.profiles ?? []) {
      if (p.displayName && !map.has(p.assistantId)) {
        map.set(p.assistantId, p.displayName);
      }
    }
    return map;
  }, [allAssistantWorkspacesList, overview?.profiles]);

  useEffect(() => {
    if (!chief) return;
    const key = `${chief.displayName}|${chief.modelId ?? ''}|${chief.maxConcurrentWriteWorkers}|${chief.maxRetryRounds}|${chief.updatedAt}`;
    if (chiefSyncedKeyRef.current === key) return;
    chiefSyncedKeyRef.current = key;
    setDisplayName(resolveChiefDisplayName(chief.displayName, t('chief.title')));
    setModelId(chief.modelId ?? '');
    setMaxWriteWorkers(String(chief.maxConcurrentWriteWorkers));
    setMaxRetryRounds(String(chief.maxRetryRounds));
  }, [chief, t]);

  useEffect(() => {
    if (!vector) return;
    const key = `${vector.enabled}|${vector.providerKind}|${vector.endpoint}|${vector.model}|${vector.dimensions ?? ''}`;
    if (vectorSyncedKeyRef.current === key) return;
    vectorSyncedKeyRef.current = key;
    setVectorEnabled(vector.enabled);
    setVectorProvider(vector.providerKind);
    setVectorEndpoint(vector.endpoint);
    setVectorModel(vector.model);
    setVectorDimensions(vector.dimensions ? String(vector.dimensions) : '');
  }, [vector]);

  const engineOptions = useMemo<SelectOption[]>(() => (
    ENGINE_OPTIONS.map((engine) => {
      const key = engine === 'Standard' ? 'builtin' : engine.replace(/^acp:/, '');
      return {
        value: engine,
        label: t(`settings.harnesses.${key}`, { defaultValue: engine }),
      };
    })
  ), [t]);

  const vectorProviderOptions = useMemo<SelectOption[]>(() => [
    { value: 'cloud_open_ai', label: t('chief.vector.providers.cloudOpenAi') },
    { value: 'local_ollama', label: t('chief.vector.providers.localOllama') },
    { value: 'local_open_ai_compat', label: t('chief.vector.providers.localOpenAiCompat') },
  ], [t]);

  const handleEngineChange = useCallback(async (raw: string | number | (string | number)[]) => {
    const nextEngine = normalizeSelectValue(raw);
    if (!nextEngine) return;
    try {
      await updateChiefConfig({ engine: nextEngine });
      if (chiefWorkspace) {
        await syncChiefWorkspaceWithConfig(chiefWorkspace, { engine: nextEngine }).catch(() => {});
      }
      notificationService.success(t('settings.actions.engineSaved'));
    } catch {
      notificationService.error(t('settings.actions.saveFailed'));
    }
  }, [chiefWorkspace, t, updateChiefConfig]);

  const handleSaveChiefBasics = useCallback(async () => {
    try {
      const parsedWorkers = Math.max(1, Math.min(12, Number.parseInt(maxWriteWorkers, 10) || 4));
      const parsedRetries = Math.max(1, Math.min(5, Number.parseInt(maxRetryRounds, 10) || 2));
      const nextName = displayName.trim() || t('chief.title');
      const nextModelId = modelId.trim();
      await updateChiefConfig({
        displayName: nextName,
        modelId: nextModelId,
        maxConcurrentWriteWorkers: parsedWorkers,
        maxRetryRounds: parsedRetries,
      });
      if (chiefWorkspace) {
        await syncChiefWorkspaceWithConfig(chiefWorkspace, {
          displayName: nextName,
          modelId: nextModelId,
        }).catch(() => {});
      }
      notificationService.success(t('chief.actions.saved'));
    } catch {
      notificationService.error(t('settings.actions.saveFailed'));
    }
  }, [chiefWorkspace, displayName, maxRetryRounds, maxWriteWorkers, modelId, t, updateChiefConfig]);

  const handleStartChiefChat = useCallback(async () => {
    try {
      const workspace = chiefWorkspace ?? await ensureChiefAssistantWorkspace(chief);
      const { openLatestAssistantSession } = await import('@/app/components/NavPanel/sections/workspaces/openLatestAssistantSession');
      await openLatestAssistantSession(workspace, setActiveWorkspace);
    } catch {
      notificationService.error(t('settings.actions.saveFailed'));
    }
  }, [chief, chiefWorkspace, setActiveWorkspace, t]);

  const handleEditChiefIdentity = useCallback(async () => {
    try {
      const workspace = chiefWorkspace ?? await ensureChiefAssistantWorkspace(chief);
      openAssistant(workspace.id);
    } catch {
      notificationService.error(t('settings.actions.saveFailed'));
    }
  }, [chief, chiefWorkspace, openAssistant, t]);

  const handleProactiveToggle = useCallback(async (checked: boolean) => {
    try {
      await updateChiefConfig({ proactiveEnabled: checked });
      notificationService.success(t('chief.actions.saved'));
    } catch {
      notificationService.error(t('settings.actions.saveFailed'));
    }
  }, [t, updateChiefConfig]);

  const handleRunPatrol = useCallback(async () => {
    try {
      const alerts = await runPatrol();
      notificationService.success(t('chief.actions.patrolDone', { count: alerts.length }));
    } catch {
      notificationService.error(t('chief.actions.patrolFailed'));
    }
  }, [runPatrol, t]);

  const handleVectorToggle = useCallback(async (checked: boolean) => {
    const previous = vectorEnabled;
    setVectorEnabled(checked);
    if (!checked) {
      try {
        await updateVectorConfig({
          enabled: false,
          providerKind: vectorProvider,
          endpoint: vectorEndpoint,
          model: vectorModel,
          dimensions: vectorDimensions.trim() ? Number.parseInt(vectorDimensions, 10) || null : null,
          apiKey: null,
        });
        notificationService.success(t('chief.vector.disabledNotice'));
      } catch {
        setVectorEnabled(previous);
        notificationService.error(t('settings.actions.saveFailed'));
      }
    }
  }, [t, updateVectorConfig, vectorDimensions, vectorEnabled, vectorEndpoint, vectorModel, vectorProvider]);

  const handleVectorProviderChange = useCallback((raw: string | number | (string | number)[]) => {
    const next = normalizeSelectValue(raw) as VectorProviderKind;
    setVectorProvider(next);
    if (!vectorEndpoint.trim()) {
      setVectorEndpoint(defaultEndpointForProvider(next));
    }
  }, [vectorEndpoint]);

  const handleSaveVectorConfig = useCallback(async () => {
    try {
      await updateVectorConfig({
        enabled: vectorEnabled,
        providerKind: vectorProvider,
        endpoint: vectorEndpoint.trim() || defaultEndpointForProvider(vectorProvider),
        model: vectorModel.trim(),
        dimensions: vectorDimensions.trim() ? Number.parseInt(vectorDimensions, 10) || null : null,
        apiKey: vectorApiKey.trim() || null,
      });
      setVectorApiKey('');
      notificationService.success(t('chief.vector.saved'));
    } catch {
      notificationService.error(t('settings.actions.saveFailed'));
    }
  }, [t, updateVectorConfig, vectorApiKey, vectorDimensions, vectorEnabled, vectorEndpoint, vectorModel, vectorProvider]);

  const handleSearch = useCallback(async () => {
    const q = searchQuery.trim();
    if (!q) {
      clearSearch();
      return;
    }
    try {
      await searchChiefMemory(q, includeSuperseded);
    } catch {
      notificationService.error(t('chief.tables.searchFailed'));
    }
  }, [clearSearch, includeSuperseded, searchChiefMemory, searchQuery, t]);

  const handleOpenCommandCenter = useCallback(() => {
    useSceneStore.getState().openScene('super-agent');
  }, []);

  const isLocalProvider = vectorProvider === 'local_ollama' || vectorProvider === 'local_open_ai_compat';
  const displayedTimeline = searchResult ? searchResult.hits.map((h) => h.entry) : (overview?.recentTimeline ?? []);
  const profiles = overview?.profiles ?? [];
  const threads = overview?.activeThreads ?? [];

  return (
    <div
      className="nursery-page acp-page"
      data-openbitfun-component="chief-config-page"
      data-openbitfun-part="root"
      data-testid="chief-config-page"
    >
      <header className="acp-settings-toolbar" data-openbitfun-component="chief-config-page" data-openbitfun-part="toolbar">
        <nav className="acp-settings-breadcrumb" aria-label={t('chief.title')}>
          <button
            type="button"
            className="acp-settings-breadcrumb__back"
            onClick={openGallery}
            aria-label={t('settings.backToList')}
          >
            <ChevronLeft size={16} aria-hidden="true" />
            <span>{t('nursery.gallery.title')}</span>
          </button>
          <span className="acp-settings-breadcrumb__sep" aria-hidden="true">/</span>
          <span className="acp-settings-breadcrumb__current">{resolveChiefDisplayName(chief?.displayName, t('chief.title'))}</span>
        </nav>
      </header>

      <ScrollArea className="acp-page__scroll">
        <div className="acp-settings-layout" data-openbitfun-component="chief-config-page" data-openbitfun-part="layout">
          {/* L2 Chief Hero Card */}
          <section className="acp-settings-hero" data-openbitfun-component="chief-config-page" data-openbitfun-part="hero">
            <span className="chief-spotlight__avatar" aria-hidden="true">
              <Radar size={22} />
            </span>
            <div className="acp-settings-hero__body">
              <div className="acp-settings-hero__title-row">
                <strong className="chief-spotlight__name">{resolveChiefDisplayName(chief?.displayName, t('chief.title'))}</strong>
                <span className="acp-settings-hero__pill acp-settings-hero__pill--accent">
                  {t('chief.tierBadge')}
                </span>
                <span className="acp-settings-hero__pill">
                  {localizeEngineLabel(chief?.engine, t)}
                </span>
              </div>
              <p className="chief-spotlight__desc">{t('chief.subtitle')}</p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
              <Button type="button" variant="secondary" size="sm" onClick={() => { void handleEditChiefIdentity(); }}>
                {t('chief.actions.editIdentity', { defaultValue: '头像与人设' })}
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={() => { void handleStartChiefChat(); }}>
                {t('chief.actions.startChat', { defaultValue: '直接对话' })}
              </Button>
              <Button type="button" variant="primary" size="sm" onClick={handleOpenCommandCenter}>
                {t('chief.actions.openDashboard')}
              </Button>
            </div>
          </section>

          {/* Group 1: Chief Engine & Guardrails */}
          <section className="acp-settings-group" data-openbitfun-component="chief-config-page" data-openbitfun-part="section" aria-label={t('chief.groups.engineAndGuardrails')}>
            <h3 className="acp-settings-group__title">{t('chief.groups.engineAndGuardrails')}</h3>
            <div className="acp-settings-card">
              <div className="acp-settings-row" data-testid="chief-row-engine">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Bot size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('chief.rows.engine.label')}</span>
                    <span className="acp-settings-row__desc">{t('chief.rows.engine.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <Select
                    className="acp-settings-row__select"
                    size="sm"
                    value={chief?.engine ?? 'Standard'}
                    options={engineOptions}
                    disabled={busyAction === 'chiefConfig'}
                    aria-label={t('chief.rows.engine.label')}
                    onValueChange={(value) => void handleEngineChange(value)}
                  />
                </div>
              </div>

              <div className="sa-settings-note">
                <Sparkles size={14} className="sa-settings-note__icon" aria-hidden="true" />
                <span>{t('chief.rows.engine.crossHarnessHint')}</span>
              </div>

              <div className="sa-settings-grid">
                <label className="sa-settings-field">
                  <span className="sa-settings-field__label">{t('chief.rows.displayName.label')}</span>
                  <Input
                    size="sm"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                  />
                </label>
                <label className="sa-settings-field">
                  <span className="sa-settings-field__label">{t('chief.rows.model.label')}</span>
                  <Input
                    size="sm"
                    value={modelId}
                    placeholder={t('settings.rows.model.followGlobal')}
                    onChange={(e) => setModelId(e.target.value)}
                  />
                </label>
                <label className="sa-settings-field">
                  <span className="sa-settings-field__label">{t('chief.rows.maxWriteWorkers.label')}</span>
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={12}
                    value={maxWriteWorkers}
                    onChange={(e) => setMaxWriteWorkers(e.target.value)}
                  />
                  <span className="sa-settings-field__hint">{t('chief.rows.maxWriteWorkers.hint')}</span>
                </label>
                <label className="sa-settings-field">
                  <span className="sa-settings-field__label">{t('chief.rows.maxRetryRounds.label')}</span>
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={6}
                    value={maxRetryRounds}
                    onChange={(e) => setMaxRetryRounds(e.target.value)}
                  />
                  <span className="sa-settings-field__hint">{t('chief.rows.maxRetryRounds.hint')}</span>
                </label>
              </div>

              <div className="acp-settings-row" data-testid="chief-row-proactive">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Activity size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('chief.rows.proactive.label')}</span>
                    <span className="acp-settings-row__desc">{t('chief.rows.proactive.description')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    loading={busyAction === 'patrol'}
                    onClick={() => void handleRunPatrol()}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    <span>{t('chief.actions.runPatrol')}</span>
                  </Button>
                  <Switch
                    checked={chief?.proactiveEnabled ?? true}
                    aria-label={t('chief.rows.proactive.label')}
                    onCheckedChange={(checked) => void handleProactiveToggle(checked)}
                  />
                </div>
              </div>

              <div className="sa-settings-footer-bar">
                <span className="sa-settings-field__hint">{t('chief.guardrailsHint')}</span>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={busyAction === 'chiefConfig'}
                  onClick={() => void handleSaveChiefBasics()}
                >
                  {t('common:actions.save')}
                </Button>
              </div>
            </div>
          </section>

          {/* Group 2: Pluggable Vector Model Switch */}
          <section className="acp-settings-group" aria-label={t('chief.groups.memoryAndVector')}>
            <h3 className="acp-settings-group__title">{t('chief.groups.memoryAndVector')}</h3>
            <div className="acp-settings-card">
              <div className="acp-settings-row" data-testid="chief-row-vector-switch">
                <div className="acp-settings-row__lead">
                  <span className="acp-settings-row__icon" aria-hidden="true">
                    <Database size={15} />
                  </span>
                  <div className="acp-settings-row__copy">
                    <span className="acp-settings-row__label">{t('chief.vector.toggleLabel')}</span>
                    <span className="acp-settings-row__desc">{t('chief.vector.toggleDescription')}</span>
                  </div>
                </div>
                <div className="acp-settings-row__control">
                  <Switch
                    checked={vectorEnabled}
                    aria-label={t('chief.vector.toggleLabel')}
                    onCheckedChange={(checked) => void handleVectorToggle(checked)}
                  />
                </div>
              </div>

              <div className="sa-settings-note">
                <ShieldAlert size={14} className="sa-settings-note__icon" aria-hidden="true" />
                <span>{t('chief.vector.ftsSourceOfTruthNote')}</span>
              </div>

              {vectorEnabled && (
                <>
                  <div className="sa-settings-grid">
                    <label className="sa-settings-field">
                      <span className="sa-settings-field__label">{t('chief.vector.providerLabel')}</span>
                      <Select
                        size="sm"
                        value={vectorProvider}
                        options={vectorProviderOptions}
                        aria-label={t('chief.vector.providerLabel')}
                        onValueChange={handleVectorProviderChange}
                      />
                    </label>
                    <label className="sa-settings-field">
                      <span className="sa-settings-field__label">{t('chief.vector.modelLabel')}</span>
                      <Input
                        size="sm"
                        value={vectorModel}
                        placeholder={isLocalProvider ? 'nomic-embed-text' : 'text-embedding-3-small'}
                        onChange={(e) => setVectorModel(e.target.value)}
                      />
                    </label>
                    <label className="sa-settings-field sa-settings-field--full">
                      <span className="sa-settings-field__label">{t('chief.vector.endpointLabel')}</span>
                      <Input
                        size="sm"
                        value={vectorEndpoint}
                        placeholder={defaultEndpointForProvider(vectorProvider)}
                        onChange={(e) => setVectorEndpoint(e.target.value)}
                      />
                    </label>
                    <label className="sa-settings-field">
                      <span className="sa-settings-field__label">{t('chief.vector.dimensionsLabel')}</span>
                      <Input
                        size="sm"
                        type="number"
                        value={vectorDimensions}
                        placeholder="1536"
                        onChange={(e) => setVectorDimensions(e.target.value)}
                      />
                    </label>
                    <label className="sa-settings-field">
                      <span className="sa-settings-field__label">{t('chief.vector.apiKeyLabel')}</span>
                      <Input
                        size="sm"
                        type="password"
                        value={vectorApiKey}
                        placeholder={
                          isLocalProvider
                            ? t('chief.vector.apiKeyOptionalLocal')
                            : (vector?.apiKeyMasked ?? t('chief.vector.apiKeyPlaceholder'))
                        }
                        onChange={(e) => setVectorApiKey(e.target.value)}
                      />
                    </label>
                  </div>

                  <div className="sa-settings-footer-bar">
                    <span className="sa-settings-field__hint">
                      {isLocalProvider ? t('chief.vector.localLoopbackHint') : t('chief.vector.cloudHint')}
                    </span>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={busyAction === 'vectorConfig'}
                      onClick={() => void handleSaveVectorConfig()}
                    >
                      {t('chief.vector.saveButton')}
                    </Button>
                  </div>
                </>
              )}
            </div>
          </section>

          {/* Group 3: Chief 3 Living Tables */}
          <section className="acp-settings-group" aria-label={t('chief.groups.livingTables')}>
            <h3 className="acp-settings-group__title">{t('chief.groups.livingTables')}</h3>
            <div className="acp-settings-card">
              <div className="chief-tables-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTable === 'timeline'}
                  className={`sa-chip${activeTable === 'timeline' ? ' is-selected' : ''}`}
                  onClick={() => setActiveTable('timeline')}
                >
                  <Layers size={13} aria-hidden="true" />
                  <span>{t('chief.tables.timelineTab', { count: overview?.recentTimeline.length ?? 0 })}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTable === 'profiles'}
                  className={`sa-chip${activeTable === 'profiles' ? ' is-selected' : ''}`}
                  onClick={() => setActiveTable('profiles')}
                >
                  <Cpu size={13} aria-hidden="true" />
                  <span>{t('chief.tables.profilesTab', { count: profiles.length })}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTable === 'threads'}
                  className={`sa-chip${activeTable === 'threads' ? ' is-selected' : ''}`}
                  onClick={() => setActiveTable('threads')}
                >
                  <Activity size={13} aria-hidden="true" />
                  <span>{t('chief.tables.threadsTab', { count: threads.length })}</span>
                </button>
              </div>

              {activeTable === 'timeline' && (
                <>
                  <div className="chief-tables-search">
                    <Input
                      className="chief-tables-search__input"
                      size="sm"
                      value={searchQuery}
                      placeholder={t('chief.tables.searchPlaceholder')}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleSearch();
                      }}
                    />
                    <label className="sa-chip">
                      <input
                        type="checkbox"
                        checked={includeSuperseded}
                        onChange={(e) => setIncludeSuperseded(e.target.checked)}
                      />
                      <span>{t('chief.tables.includeSuperseded')}</span>
                    </label>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      loading={searching}
                      onClick={() => void handleSearch()}
                    >
                      <Search size={13} aria-hidden="true" />
                      <span>{t('chief.tables.searchButton')}</span>
                    </Button>
                  </div>

                  {searchResult && (
                    <div className="sa-settings-note">
                      <span>
                        {searchResult.vectorEnabled && !searchResult.degraded
                          ? t('chief.tables.searchModeHybrid', { model: searchResult.embeddingModel ?? '' })
                          : searchResult.degraded
                            ? t('chief.tables.searchModeDegraded', { reason: searchResult.degraded })
                            : t('chief.tables.searchModeFts')}
                      </span>
                    </div>
                  )}

                  <div className="chief-tables-list">
                    {displayedTimeline.length === 0 ? (
                      <p className="chief-tables-empty">{t('chief.tables.emptyTimeline')}</p>
                    ) : (
                      displayedTimeline.map((entry) => (
                        <div key={entry.id} className="chief-tables-item">
                          <div className="chief-tables-item__head">
                            <span className="chief-tables-item__title">{entry.title}</span>
                            <div className="chief-tables-item__meta">
                              <span className="sa-stat-badge">{assistantNameMap.get(entry.assistantId) ?? entry.assistantId}</span>
                              <span className="sa-stat-badge">{localizeMemoryTrack(entry.track, t)}</span>
                              <span className="sa-stat-badge">{localizeMemoryStatus(entry.status, t)}</span>
                            </div>
                          </div>
                          <p className="chief-tables-item__summary">{entry.summary}</p>
                        </div>
                      ))
                    )}
                  </div>
                </>
              )}

              {activeTable === 'profiles' && (
                <div className="chief-tables-list">
                  {profiles.length === 0 ? (
                    <p className="chief-tables-empty">{t('chief.tables.emptyProfiles')}</p>
                  ) : (
                    profiles.map((profile) => {
                      const matchedWs = allAssistantWorkspacesList.find(
                        (w) => w.id === profile.assistantId || w.assistantId === profile.assistantId,
                      );
                      return (
                        <div key={profile.assistantId} className="chief-tables-item">
                          <div className="chief-tables-item__head">
                            <span className="chief-tables-item__title">{profile.displayName || profile.assistantId}</span>
                            <div className="chief-tables-item__meta">
                              <span className="sa-stat-badge">{localizeEngineLabel(profile.engine, t)}</span>
                              <span className="sa-stat-badge">
                                {t('chief.tables.profileMetrics', {
                                  completed: profile.totalCompleted,
                                  failed: profile.totalFailed,
                                  rejected: profile.totalRejected,
                                })}
                              </span>
                              {matchedWs && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="xs"
                                  onClick={() => openAssistant(matchedWs.id)}
                                >
                                  {t('nursery.card.configure')}
                                </Button>
                              )}
                            </div>
                          </div>
                          {profile.specialties.length > 0 && (
                            <div className="sa-stats-strip">
                              {profile.specialties.map((spec) => (
                                <span key={spec} className="sa-stat-badge">{spec}</span>
                              ))}
                            </div>
                          )}
                          {profile.notes && <p className="chief-tables-item__summary">{profile.notes}</p>}
                        </div>
                      );
                    })
                  )}
                </div>
              )}

              {activeTable === 'threads' && (
                <div className="chief-tables-list">
                  {threads.length === 0 ? (
                    <p className="chief-tables-empty">{t('chief.tables.emptyThreads')}</p>
                  ) : (
                    threads.map((thread) => (
                      <div key={thread.id} className="chief-tables-item">
                        <div className="chief-tables-item__head">
                          <span className="chief-tables-item__title">{thread.title}</span>
                          <span className="sa-stat-badge">{localizeThreadStatus(thread.status, t)}</span>
                        </div>
                        {thread.conflictNote && (
                          <p className="chief-tables-item__summary">{thread.conflictNote}</p>
                        )}
                        <div className="chief-tables-item__meta">
                          {thread.assistantIds.map((id) => (
                            <span key={id} className="sa-stat-badge">{assistantNameMap.get(id) ?? id}</span>
                          ))}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      </ScrollArea>
    </div>
  );
};

export default ChiefConfigPage;
