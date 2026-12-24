import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  IconButton,
  Input,
  SearchField,
  SegmentedControl,
  StatusPill,
  Switch,
  Textarea,
  Tooltip,
} from '@openbitfun/ui';
import {
  Check,
  ChevronDown,
  ChevronRight,
  CloudOff,
  History,
  Info,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import {
  memoryWorkbenchApi as defaultMemoryWorkbenchApi,
  MemoryWorkbenchUnavailableError,
  type MemoryWorkbenchApi,
} from './memoryWorkbenchApi';
import {
  countEntriesForScope,
  defaultEntryTitle,
  filterAndSortMemoryEntries,
  type MemoryDurabilityFilter,
} from './memoryWorkbenchModel';
import { useMemoryWorkbenchNavigationStore } from './memoryWorkbenchNavigation';
import type {
  MemoryConsolidationDiff,
  MemoryDurability,
  MemoryEntry,
  MemoryEntryPatch,
  MemoryScopeId,
  MemorySearchHit,
  MemoryWorkbenchSnapshot,
} from './types';
import './MemoryWorkbenchPanel.scss';

const SCOPE_IDS: readonly MemoryScopeId[] = ['global', 'project', 'assistant'];

const EMPTY_SNAPSHOT: MemoryWorkbenchSnapshot = {
  entries: [],
  scopes: [],
  generatedAt: '',
};

export interface MemoryWorkbenchPanelProps {
  api?: MemoryWorkbenchApi;
}

type LoadState = 'loading' | 'ready' | 'unavailable' | 'failed';

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return typeof error === 'string' ? error : '';
}

export function MemoryWorkbenchPanel({ api }: MemoryWorkbenchPanelProps) {
  const { t } = useTranslation('settings/memory');
  const { formatNumber } = useI18n();
  const activeApi = api ?? defaultMemoryWorkbenchApi;
  const [snapshot, setSnapshot] = useState<MemoryWorkbenchSnapshot>(EMPTY_SNAPSHOT);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [loadError, setLoadError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const pendingScope = useMemoryWorkbenchNavigationStore(state => state.pendingScope);
  const pendingTarget = useMemoryWorkbenchNavigationStore(state => state.pendingTarget);
  const consumePendingScope = useMemoryWorkbenchNavigationStore(state => state.consumeScope);
  const consumePendingTarget = useMemoryWorkbenchNavigationStore(state => state.consumeTarget);
  const [activeScope, setActiveScope] = useState<MemoryScopeId>(() => {
    const requested = useMemoryWorkbenchNavigationStore.getState().consumeScope();
    return requested ?? 'global';
  });
  const [targetContext, setTargetContext] = useState(() => {
    return useMemoryWorkbenchNavigationStore.getState().consumeTarget();
  });
  const [query, setQuery] = useState('');
  const [durability, setDurability] = useState<MemoryDurabilityFilter>('all');
  const [includeSuperseded, setIncludeSuperseded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftText, setDraftText] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [diffOpen, setDiffOpen] = useState(false);
  const [diff, setDiff] = useState<MemoryConsolidationDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [diffNotice, setDiffNotice] = useState('');
  const [rollingBack, setRollingBack] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newText, setNewText] = useState('');
  const [submitting, setSubmitting] = useState<'remember' | 'consolidate' | null>(null);
  const [actionNotice, setActionNotice] = useState('');
  const [searchRevision, refreshSearch] = useState(0);
  const [searchResult, setSearchResult] = useState<{ key: string; hits: MemorySearchHit[]; error?: string }>();

  useEffect(() => {
    if (!pendingScope && !pendingTarget) return;
    const requested = consumePendingScope();
    const requestedTarget = consumePendingTarget();
    if (requested) {
      setActiveScope(requested);
    }
    if (requestedTarget !== null) {
      setTargetContext(requestedTarget);
      setDiff(null);
      setDiffError('');
      setDiffNotice('');
    }
  }, [pendingScope, pendingTarget, consumePendingScope, consumePendingTarget]);

  const loadSnapshot = useCallback(async () => {
    try {
      const next = await activeApi.listMemories({
        includeSuperseded: true,
        ...(targetContext ?? {}),
      });
      setSnapshot({
        entries: next.entries,
        scopes: next.scopes,
        generatedAt: next.generatedAt,
      });
      setLoadState('ready');
      setLoadError('');
    } catch (error) {
      if (error instanceof MemoryWorkbenchUnavailableError) {
        setLoadState('unavailable');
        setLoadError('');
        return;
      }
      setLoadState('failed');
      setLoadError(errorMessage(error));
    }
  }, [activeApi, targetContext]);

  useEffect(() => {
    let cancelled = false;
    setLoadState('loading');
    activeApi
      .listMemories({
        includeSuperseded: true,
        ...(targetContext ?? {}),
      })
      .then(next => {
        if (cancelled) {
          return;
        }
        setSnapshot({
          entries: next.entries,
          scopes: next.scopes,
          generatedAt: next.generatedAt,
        });
        setLoadState('ready');
        setLoadError('');
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        if (error instanceof MemoryWorkbenchUnavailableError) {
          setLoadState('unavailable');
          setLoadError('');
          return;
        }
        setLoadState('failed');
        setLoadError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [activeApi, targetContext]);

  const searchQuery = query.trim();
  const searchKey = JSON.stringify([searchQuery, activeScope, durability, includeSuperseded, searchRevision, targetContext]);
  const currentSearch = searchResult?.key === searchKey ? searchResult : undefined;

  useEffect(() => {
    if (!searchQuery || loadState !== 'ready') return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void activeApi.searchMemories({
        query: searchQuery,
        scope: activeScope,
        durability: durability === 'all' ? undefined : durability,
        includeSuperseded,
        ...(targetContext ?? {}),
      }).then(hits => {
        if (!cancelled) setSearchResult({ key: searchKey, hits });
      }).catch((error: unknown) => {
        if (!cancelled) setSearchResult({
          key: searchKey,
          hits: [],
          error: error instanceof MemoryWorkbenchUnavailableError
            ? t('workbench.errors.unavailable')
            : t('workbench.errors.actionFailed', { error: errorMessage(error) }),
        });
      });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeApi, activeScope, durability, includeSuperseded, loadState, searchKey, searchQuery, t, targetContext]);

  const visibleEntries = useMemo(
    () => searchQuery
      ? currentSearch?.hits.map(hit => hit.entry) ?? []
      : filterAndSortMemoryEntries(snapshot.entries, { scope: activeScope, query: '', durability, includeSuperseded }),
    [snapshot.entries, activeScope, searchQuery, currentSearch, durability, includeSuperseded],
  );
  const hitsById = useMemo(() => new Map(currentSearch?.hits.map(hit => [hit.entry.id, hit])), [currentSearch]);

  const scopeOptions = useMemo(
    () =>
      SCOPE_IDS.map(scope => {
        const counts = countEntriesForScope(snapshot.entries, scope);
        const label =
          scope === 'global'
            ? t('workbench.scopes.global.label')
            : scope === 'project'
              ? t('workbench.scopes.project.label')
              : t('shared:agents.Claw');
        return {
          value: scope,
          label: `${label} · ${counts.total}`,
        };
      }),
    [snapshot.entries, t],
  );

  const durabilityOptions = useMemo(
    () => [
      { value: 'all', label: t('workbench.filters.all') },
      { value: 'evergreen', label: t('workbench.durability.evergreen') },
      { value: 'episodic', label: t('workbench.durability.episodic') },
    ],
    [t],
  );

  const scopeDescriptor = snapshot.scopes.find(scope => scope.id === activeScope);
  const scopePath =
    scopeDescriptor?.path ??
    (activeScope === 'global'
      ? t('workbench.scopes.global.path')
      : activeScope === 'project'
        ? t('workbench.scopes.project.path')
        : t('workbench.scopes.assistant.path'));
  const scopeDescription =
    activeScope === 'global'
      ? t('workbench.scopes.global.description')
      : activeScope === 'project'
        ? t('workbench.scopes.project.description')
        : t('workbench.scopes.assistant.description');

  const handleRefresh = async () => {
    setRefreshing(true);
    await loadSnapshot();
    refreshSearch(revision => revision + 1);
    setRefreshing(false);
  };

  const loadDiff = useCallback(async () => {
    setDiffLoading(true);
    setDiffError('');
    try {
      const next = targetContext
        ? await activeApi.getConsolidationDiff(targetContext)
        : await activeApi.getConsolidationDiff();
      setDiff(next);
    } catch (error) {
      if (error instanceof MemoryWorkbenchUnavailableError) {
        setDiffError(t('workbench.diff.unavailable'));
      } else {
        setDiffError(t('workbench.errors.actionFailed', { error: errorMessage(error) }));
      }
    } finally {
      setDiffLoading(false);
    }
  }, [activeApi, t, targetContext]);

  const handleWrite = async (kind: 'remember' | 'consolidate') => {
    setSubmitting(kind);
    setActionError('');
    setActionNotice('');
    try {
      if (kind === 'remember') {
        await activeApi.rememberMemory({
          scope: activeScope,
          title: newTitle.trim() || undefined,
          text: newText.trim(),
          ...(targetContext ?? {}),
        });
        setAdding(false);
        setNewTitle('');
        setNewText('');
        setQuery('');
      } else {
        const result = targetContext
          ? await activeApi.consolidateMemories(activeScope, targetContext)
          : await activeApi.consolidateMemories(activeScope);
        setActionNotice(t(result.changed ? 'workbench.consolidate.changed' : 'workbench.consolidate.unchanged'));
        setDiff(null);
        if (diffOpen) await loadDiff();
      }
      await loadSnapshot();
      refreshSearch(revision => revision + 1);
    } catch (error) {
      setActionError(error instanceof MemoryWorkbenchUnavailableError
        ? t('workbench.errors.unavailable')
        : t('workbench.errors.actionFailed', { error: errorMessage(error) }));
    } finally {
      setSubmitting(null);
    }
  };

  const handleUpdate = async (
    entry: MemoryEntry,
    patch: MemoryEntryPatch,
  ): Promise<boolean> => {
    setBusyId(entry.id);
    setActionError('');
    try {
      const updated = targetContext
        ? await activeApi.updateMemory(entry.id, patch, targetContext)
        : await activeApi.updateMemory(entry.id, patch);
      setSnapshot(current => ({
        ...current,
        entries: current.entries.map(candidate =>
          candidate.id === updated.id ? updated : candidate,
        ),
      }));
      refreshSearch(revision => revision + 1);
      return true;
    } catch (error) {
      if (error instanceof MemoryWorkbenchUnavailableError) {
        setActionError(t('workbench.errors.unavailable'));
      } else {
        setActionError(t('workbench.errors.actionFailed', { error: errorMessage(error) }));
      }
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleDurability = (entry: MemoryEntry) => {
    const next: MemoryDurability = entry.durability === 'evergreen' ? 'episodic' : 'evergreen';
    void handleUpdate(entry, { durability: next });
  };

  const handleTogglePinned = (entry: MemoryEntry) => {
    void handleUpdate(entry, { pinned: !entry.pinned });
  };

  const handleForget = async (entry: MemoryEntry) => {
    setBusyId(entry.id);
    setActionError('');
    try {
      if (targetContext) {
        await activeApi.forgetMemory(entry.id, targetContext);
      } else {
        await activeApi.forgetMemory(entry.id);
      }
      setSnapshot(current => ({
        ...current,
        entries: current.entries.filter(candidate => candidate.id !== entry.id),
      }));
      refreshSearch(revision => revision + 1);
      if (editingId === entry.id) {
        setEditingId(null);
      }
    } catch (error) {
      if (error instanceof MemoryWorkbenchUnavailableError) {
        setActionError(t('workbench.errors.unavailable'));
      } else {
        setActionError(t('workbench.errors.actionFailed', { error: errorMessage(error) }));
      }
      return;
    } finally {
      setBusyId(null);
    }
  };

  const beginEdit = (entry: MemoryEntry) => {
    setEditingId(entry.id);
    setDraftTitle(entry.title);
    setDraftText(entry.text);
  };

  const saveEdit = async (entry: MemoryEntry) => {
    const saved = await handleUpdate(entry, {
      title: draftTitle.trim(),
      text: draftText,
    });
    if (saved) {
      setEditingId(null);
    }
  };

  const toggleDiff = () => {
    const next = !diffOpen;
    setDiffOpen(next);
    if (next && diff === null && !diffLoading) {
      void loadDiff();
    }
  };

  const handleRollback = async () => {
    if (!diff) {
      return;
    }
    setRollingBack(true);
    setDiffNotice('');
    try {
      const result = targetContext
        ? await activeApi.rollbackConsolidation(diff.commitId, targetContext)
        : await activeApi.rollbackConsolidation(diff.commitId);
      setDiffNotice(t('workbench.diff.rolledBack', { count: result.restoredFiles }));
      setDiff(null);
      await loadSnapshot();
      refreshSearch(revision => revision + 1);
    } catch (error) {
      if (error instanceof MemoryWorkbenchUnavailableError) {
        setDiffError(t('workbench.diff.unavailable'));
      } else {
        setDiffError(t('workbench.errors.actionFailed', { error: errorMessage(error) }));
      }
    } finally {
      setRollingBack(false);
    }
  };

  return (
    <div
      className="memory-workbench"
      data-openbitfun-component="memory-workbench"
      data-openbitfun-part="root"
      data-testid="memory-workbench"
    >
      {loadState === 'unavailable' && (
        <div className="memory-workbench__notice" role="status">
          <span className="memory-workbench__notice-copy">
            <CloudOff size={15} aria-hidden />
            <span>{t('workbench.unavailable')}</span>
          </span>
        </div>
      )}

      {loadState === 'failed' && (
        <div className="memory-workbench__notice memory-workbench__notice--error" role="alert">
          <span>{t('workbench.errors.loadFailed', { error: loadError })}</span>
          <Button variant="outline" size="xs" onClick={() => void handleRefresh()}>
            {t('workbench.retry')}
          </Button>
        </div>
      )}

      {loadState !== 'unavailable' && loadState !== 'failed' && (
        <>
          <div className="memory-workbench__topbar">
            <div className="memory-workbench__scope-group">
              <SegmentedControl
                className="memory-workbench__scopes"
                value={activeScope}
                options={scopeOptions}
                disabled={submitting !== null || adding}
                onValueChange={value => setActiveScope(value as MemoryScopeId)}
                size="sm"
                variant="bar"
                tone="neutral"
                aria-label={t('workbench.scopeLabel')}
              />
              <Tooltip content={`${scopeDescription} · ${scopePath}`} placement="top" trigger="hover-focus">
                <IconButton
                  size="xs"
                  variant="annotation"
                  aria-label={scopeDescription}
                  icon={<Info size={13} aria-hidden />}
                />
              </Tooltip>
            </div>

            <div className="memory-workbench__topbar-actions">
              <Tooltip content={t('workbench.refresh')} placement="top" trigger="hover-focus">
                <IconButton
                  size="sm"
                  variant="quiet"
                  aria-label={t('workbench.refresh')}
                  icon={<RotateCcw size={14} aria-hidden />}
                  loading={refreshing}
                  onClick={() => void handleRefresh()}
                />
              </Tooltip>
              <Button
                size="sm"
                variant="outline"
                loading={submitting === 'consolidate'}
                disabled={loadState !== 'ready' || !scopeDescriptor || submitting !== null || adding}
                onClick={() => void handleWrite('consolidate')}
              >
                {t('workbench.consolidate.label')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                leadingIcon={<Plus size={14} aria-hidden />}
                disabled={loadState !== 'ready' || !scopeDescriptor || submitting !== null || adding}
                onClick={() => setAdding(true)}
              >
                {t('workbench.add')}
              </Button>
            </div>
          </div>

          {adding && (
            <form
              className="memory-workbench__add-form"
              onSubmit={event => {
                event.preventDefault();
                if (newText.trim() && submitting === null) void handleWrite('remember');
              }}
            >
              <div className="memory-workbench__editor">
                <Input
                  aria-label={t('workbench.actions.title')}
                  placeholder={t('workbench.actions.title')}
                  size="sm"
                  value={newTitle}
                  onValueChange={setNewTitle}
                  disabled={submitting !== null}
                />
                <Textarea
                  aria-label={t('workbench.actions.text')}
                  placeholder={t('workbench.actions.text')}
                  rows={3}
                  value={newText}
                  onValueChange={setNewText}
                  disabled={submitting !== null}
                />
              </div>
              <div className="memory-workbench__form-actions">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={submitting !== null}
                  onClick={() => { setAdding(false); setNewTitle(''); setNewText(''); }}
                >
                  {t('workbench.actions.cancel')}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  loading={submitting === 'remember'}
                  disabled={!newText.trim() || submitting !== null}
                >
                  {t('workbench.actions.save')}
                </Button>
              </div>
            </form>
          )}

          <div className="memory-workbench__toolbar">
            <SearchField
              data-testid="memory-workbench-search"
              className="memory-workbench__search"
              size="sm"
              value={query}
              placeholder={t('workbench.filters.searchPlaceholder')}
              clearLabel={t('workbench.filters.clearSearch')}
              onChange={event => setQuery(event.target.value)}
              onClear={() => setQuery('')}
            />
            <SegmentedControl
              value={durability}
              options={durabilityOptions}
              onValueChange={value => setDurability(value as MemoryDurabilityFilter)}
              size="sm"
              variant="bar"
              tone="neutral"
              aria-label={t('workbench.filters.durabilityLabel')}
            />
            <label className="memory-workbench__superseded">
              <Switch
                data-testid="memory-workbench-include-superseded"
                checked={includeSuperseded}
                onCheckedChange={setIncludeSuperseded}
                aria-label={t('workbench.filters.includeSuperseded')}
              />
              <span>{t('workbench.filters.includeSuperseded')}</span>
            </label>
          </div>

          {actionError && (
            <div className="memory-workbench__notice memory-workbench__notice--error" role="alert">
              {actionError}
            </div>
          )}
          {actionNotice && (
            <div className="memory-workbench__notice" role="status">
              {actionNotice}
            </div>
          )}
          {currentSearch?.error && (
            <div className="memory-workbench__notice memory-workbench__notice--error" role="alert">
              <span>{currentSearch.error}</span>
              <Button size="xs" variant="outline" onClick={() => refreshSearch(revision => revision + 1)}>
                {t('workbench.retry')}
              </Button>
            </div>
          )}

          {loadState === 'loading' || (searchQuery && !currentSearch) ? (
            <div className="memory-workbench__empty">
              <p className="memory-workbench__empty-text">{t('workbench.loading')}</p>
            </div>
          ) : currentSearch?.error ? null : visibleEntries.length === 0 ? (
            <div className="memory-workbench__empty">
              <p className="memory-workbench__empty-text">{t('workbench.empty')}</p>
            </div>
          ) : (
            <ul className="memory-workbench__list" aria-label={t('workbench.listLabel')}>
              {visibleEntries.map(entry => {
                const superseded = Boolean(entry.supersededBy);
                const hit = hitsById.get(entry.id);
                const busy = busyId === entry.id;
                const editing = editingId === entry.id;
                return (
                  <li
                    key={entry.id}
                    className="memory-workbench__item"
                    data-testid={`memory-entry-${entry.id}`}
                    data-durability={entry.durability}
                    data-superseded={superseded ? 'true' : 'false'}
                    data-editing={editing ? 'true' : 'false'}
                  >
                    <div className="memory-workbench__item-head">
                      <div className="memory-workbench__item-title">
                        <span className="memory-workbench__item-name">
                          {defaultEntryTitle(entry)}
                        </span>
                        <StatusPill
                          tone={entry.durability === 'evergreen' ? 'success' : 'neutral'}
                          shape="pill"
                        >
                          {entry.durability === 'evergreen'
                            ? t('workbench.durability.evergreen')
                            : t('workbench.durability.episodic')}
                        </StatusPill>
                        {hit && (
                          <StatusPill tone="neutral" shape="pill">
                            {t(hit.matchedBy === 'hybrid' ? 'workbench.search.hybrid' : hit.matchedBy === 'semantic' ? 'workbench.search.semantic' : 'workbench.search.keyword')}
                            {' · '}{formatNumber(hit.score, { maximumFractionDigits: 3 })}
                          </StatusPill>
                        )}
                        {entry.pinned && (
                          <StatusPill tone="accent" shape="pill">
                            {t('workbench.status.pinned')}
                          </StatusPill>
                        )}
                        {superseded && (
                          <StatusPill tone="warning" shape="pill">
                            {t('workbench.status.superseded', { id: entry.supersededBy })}
                          </StatusPill>
                        )}
                      </div>
                      <div className="memory-workbench__item-actions">
                        {editing ? (
                          <>
                            <IconButton
                              aria-label={t('workbench.actions.save')}
                              icon={<Check size={14} aria-hidden />}
                              size="xs"
                              variant="primary"
                              loading={busy}
                              onClick={() => void saveEdit(entry)}
                            />
                            <IconButton
                              aria-label={t('workbench.actions.cancel')}
                              icon={<X size={14} aria-hidden />}
                              size="xs"
                              variant="quiet"
                              onClick={() => setEditingId(null)}
                            />
                          </>
                        ) : (
                          <>
                            <IconButton
                              data-testid={`memory-entry-${entry.id}-edit`}
                              aria-label={t('shared:tools.edit')}
                              icon={<Pencil size={14} aria-hidden />}
                              size="xs"
                              variant="quiet"
                              onClick={() => beginEdit(entry)}
                            />
                            <IconButton
                              data-testid={`memory-entry-${entry.id}-pin`}
                              aria-label={
                                entry.pinned
                                  ? t('workbench.actions.unpin')
                                  : t('workbench.actions.pin')
                              }
                              icon={entry.pinned ? <PinOff size={14} aria-hidden /> : <Pin size={14} aria-hidden />}
                              size="xs"
                              variant="quiet"
                              loading={busy}
                              onClick={() => handleTogglePinned(entry)}
                            />
                            <IconButton
                              data-testid={`memory-entry-${entry.id}-durability`}
                              aria-label={
                                entry.durability === 'evergreen'
                                  ? t('workbench.actions.markEpisodic')
                                  : t('workbench.actions.markEvergreen')
                              }
                              icon={<History size={14} aria-hidden />}
                              size="xs"
                              variant="quiet"
                              loading={busy}
                              onClick={() => handleToggleDurability(entry)}
                            />
                            <IconButton
                              data-testid={`memory-entry-${entry.id}-forget`}
                              aria-label={t('workbench.actions.forget')}
                              icon={<Trash2 size={14} aria-hidden />}
                              size="xs"
                              variant="quiet"
                              tone="danger"
                              loading={busy}
                              onClick={() => void handleForget(entry)}
                            />
                          </>
                        )}
                      </div>
                    </div>

                    {editing ? (
                      <div className="memory-workbench__editor">
                        <Input
                          aria-label={t('workbench.actions.title')}
                          value={draftTitle}
                          onValueChange={setDraftTitle}
                          size="sm"
                        />
                        <Textarea
                          aria-label={t('workbench.actions.text')}
                          value={draftText}
                          onValueChange={setDraftText}
                          autoResize
                          resize="vertical"
                          rows={4}
                        />
                      </div>
                    ) : (
                      <p className="memory-workbench__item-text">{entry.text}</p>
                    )}

                    {(entry.source || entry.tags.length > 0) && (
                      <div className="memory-workbench__item-meta">
                        {entry.source && <span>{entry.source}</span>}
                        {entry.tags.map(tag => (
                          <span key={tag} className="memory-workbench__tag">
                            #{tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          <div className="memory-workbench__diff">
            <button
              type="button"
              className="memory-workbench__diff-toggle"
              aria-expanded={diffOpen}
              data-testid="memory-workbench-diff-toggle"
              onClick={toggleDiff}
            >
              <span className="memory-workbench__diff-title">{t('workbench.diff.title')}</span>
              <span className="memory-workbench__diff-chevron" aria-hidden>
                {diffOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              </span>
            </button>

            {diffOpen && (
              <div className="memory-workbench__diff-body">
                {diffLoading && <p className="memory-workbench__empty-text">{t('workbench.diff.loading')}</p>}
                {diffError && <div className="memory-workbench__notice memory-workbench__notice--error">{diffError}</div>}
                {diffNotice && <div className="memory-workbench__notice">{diffNotice}</div>}
                {!diffLoading && !diffError && diff === null && (
                  <p className="memory-workbench__empty-text">{t('workbench.diff.empty')}</p>
                )}
                {diff && (
                  <>
                    <div className="memory-workbench__diff-summary">
                      <span>{t('workbench.diff.commit', { id: diff.commitId })}</span>
                      <span>{t('workbench.diff.files', { count: diff.files.length })}</span>
                    </div>
                    <p className="memory-workbench__diff-text">{diff.summary}</p>
                    <ul className="memory-workbench__diff-files">
                      {diff.files.map(file => (
                        <li key={`${file.path}-${file.status}`} className="memory-workbench__diff-file">
                          <div className="memory-workbench__diff-file-head">
                            <span>{file.path}</span>
                            <span>
                              {file.status === 'added'
                                ? t('workbench.diff.status.added')
                                : file.status === 'removed'
                                  ? t('workbench.diff.status.removed')
                                  : t('workbench.diff.status.modified')}
                            </span>
                          </div>
                          <pre className="memory-workbench__diff-code">{file.diff}</pre>
                        </li>
                      ))}
                    </ul>
                    <div className="memory-workbench__diff-actions">
                      <Button
                        data-testid="memory-workbench-rollback"
                        variant="outline"
                        size="sm"
                        tone="danger"
                        leadingIcon={<RotateCcw size={14} aria-hidden />}
                        loading={rollingBack}
                        onClick={() => void handleRollback()}
                      >
                        {t('workbench.diff.rollback')}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
