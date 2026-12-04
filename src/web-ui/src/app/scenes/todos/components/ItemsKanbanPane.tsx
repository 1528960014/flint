/**
 * ItemsKanbanPane — the Tasks scene (kanban) view of M8 orchestration items.
 *
 * Reads the SAME unified useOrchestrationStore as the right-side inspector, so
 * an item answered in the inspector moves columns here instantly and vice
 * versa. Columns: planned / in_progress / needs_you / waiting, plus a compact
 * done list.
 */

import React, { useEffect, useMemo } from 'react';
import { useI18n } from '@/infrastructure/i18n';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import { flintItemNeedsYou } from '@/core/orchestration/types';
import type { FlintItem, FlintItemStatus } from '@/core/orchestration/types';
import { ItemStatusPill } from '@/app/scenes/session/items/ItemsPanel';
import OrchestrationLoadError from '@/app/scenes/session/items/OrchestrationLoadError';
import './ItemsKanbanPane.scss';

const COLUMNS: Array<{ id: FlintItemStatus; testId: string }> = [
  { id: 'planned', testId: 'items-kanban-column-planned' },
  { id: 'in_progress', testId: 'items-kanban-column-in_progress' },
  { id: 'needs_you', testId: 'items-kanban-column-needs_you' },
  { id: 'waiting', testId: 'items-kanban-column-waiting' },
];

function KanbanCard({
  item,
  onSelect,
}: {
  item: FlintItem;
  onSelect: (itemId: string) => void;
}) {
  return (
    <button
      type="button"
      className="flint-items-kanban__card"
      data-openbitfun-state={item.status}
      data-testid="items-kanban-card"
      onClick={() => onSelect(item.id)}
    >
      <span className="flint-items-kanban__card-number">#{item.number}</span>
      <span className="flint-items-kanban__card-title">{item.title}</span>
      {flintItemNeedsYou(item) && (
        <span className="flint-items-kanban__card-flag">?</span>
      )}
    </button>
  );
}

/** Kanban pane for orchestration items; state lives in the shared store. */
const ItemsKanbanPane: React.FC = () => {
  const { t } = useI18n('components');
  const items = useOrchestrationStore(state => state.items);
  const itemsLoaded = useOrchestrationStore(state => state.itemsLoaded);
  const itemsLoadError = useOrchestrationStore(state => state.itemsLoadError);
  const loadItems = useOrchestrationStore(state => state.loadItems);
  const selectItem = useOrchestrationStore(state => state.selectItem);

  useEffect(() => {
    if (!itemsLoaded) void loadItems();
  }, [itemsLoaded, loadItems]);

  const byColumn = useMemo(() => {
    const map = new Map<FlintItemStatus, FlintItem[]>();
    for (const column of COLUMNS) map.set(column.id, []);
    const done: FlintItem[] = [];
    for (const item of items) {
      if (item.status === 'done' || item.status === 'cancelled') {
        done.push(item);
      } else {
        map.get(item.status)?.push(item);
      }
    }
    return { columns: map, done };
  }, [items]);

  return (
    <section
      className="flint-items-kanban"
      data-openbitfun-scene="todos"
      data-openbitfun-part="itemsKanban"
      aria-label={t('itemsKanban.title')}
      data-testid="items-kanban-pane"
    >
      <header className="flint-items-kanban__head">
        <h3 className="flint-items-kanban__title">{t('itemsKanban.title')}</h3>
        <span className="flint-items-kanban__hint">{t('itemsKanban.hint')}</span>
      </header>
      {!itemsLoaded && itemsLoadError && (
        <OrchestrationLoadError
          label={t('itemsPanel.loadFailed')}
          retryLabel={t('itemsPanel.retry')}
          onRetry={() => void loadItems()}
          testId="items-kanban-load-error"
          className="flint-items-kanban__load-error"
        />
      )}
      <div className="flint-items-kanban__columns">
        {COLUMNS.map(column => {
          const rows = byColumn.columns.get(column.id) ?? [];
          return (
            <div
              key={column.id}
              className="flint-items-kanban__column"
              data-testid={column.testId}
              data-openbitfun-state={column.id}
            >
              <header className="flint-items-kanban__column-head">
                <ItemStatusPill status={column.id} />
                <span className="flint-items-kanban__column-count">{rows.length}</span>
              </header>
              {rows.length === 0 ? (
                <p className="flint-items-kanban__column-empty">{t('itemsKanban.empty')}</p>
              ) : (
                rows.map(item => <KanbanCard key={item.id} item={item} onSelect={selectItem} />)
              )}
            </div>
          );
        })}
        <div
          className="flint-items-kanban__column"
          data-testid="items-kanban-column-done"
          data-openbitfun-state="done"
        >
          <header className="flint-items-kanban__column-head">
            <ItemStatusPill status="done" />
            <span className="flint-items-kanban__column-count">{byColumn.done.length}</span>
          </header>
          {byColumn.done.length === 0 ? (
            <p className="flint-items-kanban__column-empty">{t('itemsKanban.empty')}</p>
          ) : (
            byColumn.done.slice(0, 6).map(item => (
              <KanbanCard key={item.id} item={item} onSelect={selectItem} />
            ))
          )}
        </div>
      </div>
    </section>
  );
};

export default ItemsKanbanPane;
