/**
 * ItemsPanel — the right-side "Items" live items stream for the Conductor
 * Inspector.
 *
 * No item selected: clean inline filters plus the grouped item index. Selecting
 * an item swaps the pane for the Orca-grade detail (`ItemDetailPane`). Items are
 * created and owned by assistants; this pane never offers an orphan quick
 * create form.
 *
 * Every mutation goes through the unified useOrchestrationStore so all surfaces
 * stay synchronized.
 */

import React, { useCallback, useEffect, useMemo } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import { useOrchestrationStore, selectOpenItems, selectNeedsYouItems } from '@/core/orchestration/useOrchestrationStore';
import type { FlintItem, FlintItemFilter } from '@/core/orchestration/types';
import { ItemList } from './ItemList';
import { ItemDetailPane } from './ItemDetailPane';
import OrchestrationLoadError from './OrchestrationLoadError';
import './ItemsPanel.scss';

export { ItemStatusPill } from './ItemStatusPill';

/** List + detail surface; state lives in the unified orchestration store. */
const ItemsPanel: React.FC = () => {
  const { t } = useI18n('components');
  const items = useOrchestrationStore(state => state.items);
  const itemsLoaded = useOrchestrationStore(state => state.itemsLoaded);
  const itemsLoadError = useOrchestrationStore(state => state.itemsLoadError);
  const loadItems = useOrchestrationStore(state => state.loadItems);
  const filter = useOrchestrationStore(state => state.itemsFilter);
  const setItemsFilter = useOrchestrationStore(state => state.setItemsFilter);
  const selectedItemId = useOrchestrationStore(state => state.selectedItemId);
  const selectItem = useOrchestrationStore(state => state.selectItem);
  const seenEventIds = useOrchestrationStore(state => state.seenEventIds);

  useEffect(() => {
    if (!itemsLoaded) void loadItems();
  }, [itemsLoaded, loadItems]);

  const openItems = useMemo(() => selectOpenItems(items), [items]);
  const needsYouCount = useMemo(() => selectNeedsYouItems(items).length, [items]);
  const closedCount = Math.max(0, items.length - openItems.length);

  const filteredItems = useMemo(() => {
    if (filter === 'open') return openItems;
    if (filter === 'needs_you') return selectNeedsYouItems(items);
    return items;
  }, [filter, items, openItems]);

  const selectedItem: FlintItem | null = useMemo(
    () => items.find(candidate => candidate.id === selectedItemId) ?? null,
    [items, selectedItemId],
  );

  const stepIndex = useMemo(
    () => (selectedItem ? filteredItems.findIndex(candidate => candidate.id === selectedItem.id) : -1),
    [filteredItems, selectedItem],
  );

  const step = useCallback((delta: 1 | -1) => {
    const next = filteredItems[stepIndex + delta];
    if (next) selectItem(next.id);
  }, [filteredItems, stepIndex, selectItem]);

  const canStep = useCallback((delta: 1 | -1) => {
    return stepIndex >= 0 && stepIndex + delta >= 0 && stepIndex + delta < filteredItems.length;
  }, [filteredItems.length, stepIndex]);

  const positionLabel = stepIndex >= 0 && filteredItems.length > 0
    ? `${stepIndex + 1} / ${filteredItems.length}`
    : undefined;

  const filters: Array<{ id: FlintItemFilter; label: string; count: number }> = [
    { id: 'open', label: t('itemsPanel.filterOpen'), count: openItems.length },
    { id: 'needs_you', label: t('itemsPanel.filterNeedsYou'), count: needsYouCount },
    { id: 'all', label: t('itemsPanel.filterAll'), count: items.length },
  ];

  const summaryHint = needsYouCount > 0
    ? t('itemsPanel.summaryNeedsYou', { count: needsYouCount })
    : openItems.length > 0
      ? t('itemsPanel.summaryOpen', { count: openItems.length })
      : t('itemsPanel.summaryClear');

  const emptyMessage = items.length === 0
    ? t('itemsPanel.empty')
    : filter === 'needs_you'
      ? t('itemsPanel.allClear')
      : t('itemsPanel.emptyFiltered');

  return (
    <div
      className="flint-items-panel"
      data-openbitfun-component="items-panel"
      data-openbitfun-part="root"
      data-openbitfun-filter={filter}
      data-testid="inspector-items-panel"
    >
      {selectedItem ? (
        <ItemDetailPane
          key={`${getActiveSurfaceId()}:${selectedItem.id}`}
          item={selectedItem}
          positionLabel={positionLabel}
          onStep={step}
          canStep={canStep}
          onBack={() => selectItem(null)}
          offline={false}
        />
      ) : (
        <>
          <div className="flint-items-panel__toolbar" data-openbitfun-component="items-panel" data-openbitfun-part="toolbar">
            <div className="flint-items-panel__filters" role="tablist" aria-label={t('itemsPanel.filtersLabel')}>
              {filters.map(entry => (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === entry.id}
                  className={`flint-items-panel__filter${filter === entry.id ? ' is-active' : ''}${entry.id === 'needs_you' ? ' is-needs' : ''}`}
                  data-testid={`inspector-items-filter-${entry.id}`}
                  onClick={() => setItemsFilter(entry.id)}
                >
                  <span>{entry.label}</span>
                  {entry.count > 0 && <span className="flint-items-panel__filter-count">{entry.count}</span>}
                </button>
              ))}
            </div>
            <span className="flint-items-panel__toolbar-hint">{summaryHint}</span>
          </div>

          {!itemsLoaded && itemsLoadError ? (
            <OrchestrationLoadError
              label={t('itemsPanel.loadFailed')}
              retryLabel={t('itemsPanel.retry')}
              onRetry={() => void loadItems()}
              testId="inspector-items-load-error"
              className="flint-items-panel__empty"
            />
          ) : !itemsLoaded ? (
            <div className="flint-items-panel__empty" data-testid="inspector-items-loading" aria-busy="true">
              <p className="flint-items-panel__empty-title">{t('itemsPanel.loading')}</p>
            </div>
          ) : filteredItems.length > 0 ? (
            <div className="flint-items-panel__list" data-testid="inspector-items-list">
              <ItemList
                items={filteredItems}
                selectedItemId={selectedItemId}
                seenEventIds={seenEventIds}
                includeClosed={filter === 'all'}
                onSelect={selectItem}
              />
              {filter !== 'all' && closedCount > 0 && (
                <div className="flint-items-panel__archive-footer">
                  <span>{t('itemsPanel.archivedFooter', { count: closedCount })}</span>
                  <button
                    type="button"
                    className="flint-items-panel__archive-btn"
                    onClick={() => setItemsFilter('all')}
                  >
                    {t('itemsPanel.viewAll')}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="flint-items-panel__empty" data-testid="inspector-items-empty">
              <div className="flint-items-panel__empty-card">
                <span className="flint-items-panel__empty-icon" aria-hidden="true">
                  <CheckCircle2 size={17} />
                </span>
                <p className="flint-items-panel__empty-title">{emptyMessage}</p>
                <p className="flint-items-panel__empty-hint">
                  {t('itemsPanel.emptyHint')}
                </p>
                {filter !== 'all' && closedCount > 0 && (
                  <button
                    type="button"
                    className="flint-items-panel__answer-chip"
                    onClick={() => setItemsFilter('all')}
                  >
                    {t('itemsPanel.archivedFooter', { count: closedCount })}
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default ItemsPanel;
