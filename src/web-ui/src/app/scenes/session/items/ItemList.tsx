/**
 * ItemList — grouped, scannable item index shared by the inspector and the
 * cross-project inbox.
 *
 * Needs-you items lead as warm tactile decision cards with their question gist,
 * optional completion criteria, and at most three one-click answers. Every
 * other group is a collapsible section with a five-row window. When no active
 * working/waiting items exist, `stale` auto-expands so the pane never falls
 * into an empty void.
 */

import { useCallback, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Target } from 'lucide-react';
import { OverflowText } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import {
  FLINT_ITEM_FOLDED_GROUPS,
  FLINT_ITEM_GROUP_WINDOW,
  buildFlintItemGroups,
  isItemUnseen,
  type FlintItemGroupId,
} from '@/core/orchestration/itemGroups';
import {
  flintItemNeedsYou,
  flintItemOwner,
  flintItemQuestionGist,
  type FlintItem,
} from '@/core/orchestration/types';
import { ItemOwnerBadge } from './ItemOwnerBadge';
import { ItemStatusGlyph } from './ItemStatusPill';
import './ItemsPanel.scss';

const FOLDED_GROUPS = new Set(FLINT_ITEM_FOLDED_GROUPS);
const LEAD_OPTION_LIMIT = 3;

export interface ItemListProps {
  items: FlintItem[];
  selectedItemId: string | null;
  onSelect: (itemId: string) => void;
  seenEventIds?: Record<string, string>;
  /** Tests and the inbox can pin a clock; production uses wall time. */
  now?: number;
  /** The cross-project inbox "All" tab also lists closed items. */
  includeClosed?: boolean;
}

function itemActivityTime(item: FlintItem): string {
  const parsed = Date.parse(item.updatedAt);
  return Number.isNaN(parsed) ? item.createdAt : new Date(parsed).toISOString();
}

function groupDotTone(groupId: FlintItemGroupId): string {
  if (groupId === 'working' || groupId === 'needs_you') return 'is-accent';
  if (groupId === 'waiting') return 'is-info';
  return 'is-muted';
}

function GroupSection({
  groupId,
  items,
  selectedItemId,
  onSelect,
  seenEventIds,
  windowSize,
  onShowMore,
  defaultCollapsed,
}: {
  groupId: FlintItemGroupId;
  items: FlintItem[];
  selectedItemId: string | null;
  onSelect: (itemId: string) => void;
  seenEventIds: Record<string, string>;
  windowSize: number;
  onShowMore: () => void;
  defaultCollapsed: boolean;
}) {
  const { t, formatRelativeTime } = useI18n('components');
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const remaining = items.length - windowSize;

  return (
    <section
      className="flint-items-panel__group"
      data-openbitfun-component="items-panel"
      data-openbitfun-part="groupSection"
      data-openbitfun-group={groupId}
      data-openbitfun-state={collapsed ? 'collapsed' : undefined}
      data-testid={`item-group-${groupId}`}
    >
      <h3 className="flint-items-panel__group-heading">
        <button
          type="button"
          className="flint-items-panel__group-toggle"
          aria-expanded={!collapsed}
          data-openbitfun-component="items-panel"
          data-openbitfun-part="groupToggle"
          data-testid={`item-group-toggle-${groupId}`}
          onClick={() => setCollapsed(value => !value)}
        >
          {collapsed ? <ChevronRight size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
          <span className={`flint-items-panel__group-dot ${groupDotTone(groupId)}`} aria-hidden="true" />
          <span className="flint-items-panel__group-label">{t(`itemsPanel.group.${groupId}`)}</span>
          <span className="flint-items-panel__group-count">{items.length}</span>
        </button>
      </h3>
      {!collapsed && (
        <ul className="flint-items-panel__rows" data-openbitfun-component="items-panel" data-openbitfun-part="groupRows">
          {items.slice(0, windowSize).map(item => (
            <ItemRow
              key={item.id}
              item={item}
              selected={item.id === selectedItemId}
              onSelect={onSelect}
              unseen={isItemUnseen(item, seenEventIds)}
              relativeTime={typeof formatRelativeTime === 'function'
                ? formatRelativeTime(new Date(itemActivityTime(item)))
                : ''}
            />
          ))}
          {remaining > 0 && (
            <li>
              <button
                type="button"
                className="flint-items-panel__group-more"
                data-openbitfun-component="items-panel"
                data-openbitfun-part="groupMore"
                data-testid={`item-group-more-${groupId}`}
                onClick={onShowMore}
              >
                {t('itemsPanel.groupShowMore', { count: remaining })}
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

function ItemRow({
  item,
  selected,
  onSelect,
  unseen,
  relativeTime,
}: {
  item: FlintItem;
  selected: boolean;
  onSelect: (itemId: string) => void;
  unseen: boolean;
  relativeTime: string;
}) {
  const gist = flintItemNeedsYou(item) ? flintItemQuestionGist(item) : (item.waitingNote || null);
  return (
    <li>
      <button
        type="button"
        className={`flint-items-panel__row${selected ? ' is-selected' : ''}${flintItemNeedsYou(item) ? ' is-needs-you' : ''}`}
        data-openbitfun-component="items-panel"
        data-openbitfun-part="itemRow"
        data-openbitfun-state={`${item.status === 'needs_you' ? 'needs-you' : item.status}${selected ? ' selected' : ''}${unseen ? ' unseen' : ''}`}
        aria-current={selected ? 'true' : undefined}
        data-testid="inspector-items-row"
        onClick={() => onSelect(item.id)}
      >
        <ItemStatusGlyph status={item.status} />
        <span className="flint-items-panel__row-number">#{item.number}</span>
        <span className="flint-items-panel__row-body">
          <span className="flint-items-panel__row-title-line">
            <OverflowText className="flint-items-panel__row-title">{item.title}</OverflowText>
            {unseen && (
              <span
                className="flint-items-panel__unseen"
                data-openbitfun-component="items-panel"
                data-openbitfun-part="unseenDot"
                data-testid="item-unseen-dot"
              />
            )}
          </span>
          {gist && (
            <span className="flint-items-panel__row-gist" data-openbitfun-component="items-panel" data-openbitfun-part="rowGist">
              {gist}
            </span>
          )}
        </span>
        <span className="flint-items-panel__row-side">
          <ItemOwnerBadge item={item} compact />
          <span className="flint-items-panel__row-time">{relativeTime}</span>
        </span>
      </button>
    </li>
  );
}

function NeedsYouLead({
  items,
  selectedItemId,
  onSelect,
  seenEventIds,
}: {
  items: FlintItem[];
  selectedItemId: string | null;
  onSelect: (itemId: string) => void;
  seenEventIds: Record<string, string>;
}) {
  const { t, formatRelativeTime } = useI18n('components');
  const answerItemQuestion = useOrchestrationStore(state => state.answerItemQuestion);
  const [answering, setAnswering] = useState<string | null>(null);

  const answer = useCallback((itemId: string, questionId: string, label: string) => {
    const key = `${itemId}:${questionId}:${label}`;
    setAnswering(key);
    void answerItemQuestion(itemId, questionId, label).finally(() => setAnswering(null));
  }, [answerItemQuestion]);

  if (items.length === 0) return null;

  return (
    <section
      className="flint-items-panel__needs-you"
      data-openbitfun-component="items-panel"
      data-openbitfun-part="needsYouLead"
      data-testid="item-needs-you-lead"
    >
      <div className="flint-items-panel__needs-you-heading">
        <span className="flint-items-panel__group-dot is-accent" aria-hidden="true" />
        <span className="flint-items-panel__group-label">{t('itemsPanel.needsYouHeading')}</span>
        <span className="flint-items-panel__group-count">{items.length}</span>
      </div>
      {items.map(item => {
        const question = item.questions[0];
        const options = (question?.options ?? []).slice(0, LEAD_OPTION_LIMIT);
        const selected = item.id === selectedItemId;
        const unseen = isItemUnseen(item, seenEventIds);
        const namedOwner = Boolean(flintItemOwner(item)?.name?.trim());
        const relativeTime = typeof formatRelativeTime === 'function'
          ? formatRelativeTime(new Date(itemActivityTime(item)))
          : '';
        const doneMeans = item.doneMeans?.trim();

        return (
          <article
            key={item.id}
            className={`flint-items-panel__needs-you-card${selected ? ' is-selected' : ''}`}
            data-openbitfun-component="items-panel"
            data-openbitfun-part="needsYouCard"
            data-openbitfun-state={[unseen ? 'unseen' : '', selected ? 'selected' : ''].filter(Boolean).join(' ') || undefined}
            data-testid="item-needs-you-card"
          >
            <button
              type="button"
              className="flint-items-panel__needs-you-main"
              aria-current={selected ? 'true' : undefined}
              data-testid="item-needs-you-main"
              onClick={() => onSelect(item.id)}
            >
              <span className="flint-items-panel__row-number">#{item.number}</span>
              <OverflowText className="flint-items-panel__needs-you-title">{item.title}</OverflowText>
              <span className="flint-items-panel__needs-you-time">{relativeTime}</span>
              <ChevronRight size={13} className="flint-items-panel__needs-you-caret" aria-hidden="true" />
            </button>
            {flintItemQuestionGist(item) && (
              <p
                className="flint-items-panel__needs-you-question"
                data-openbitfun-component="items-panel"
                data-openbitfun-part="needsYouQuestion"
                onClick={() => onSelect(item.id)}
              >
                {flintItemQuestionGist(item)}
              </p>
            )}
            {doneMeans && (
              <div className="flint-items-panel__needs-you-context" title={doneMeans}>
                <Target size={11} aria-hidden="true" />
                <span>{doneMeans}</span>
              </div>
            )}
            <div className="flint-items-panel__needs-you-foot">
              {options.length > 0 ? (
                <div className="flint-items-panel__needs-you-options">
                  {options.map(option => {
                    const key = `${item.id}:${question.id}:${option.label}`;
                    return (
                      <button
                        key={option.label}
                        type="button"
                        className={`flint-items-panel__answer-chip${option.recommended ? ' is-recommended' : ''}`}
                        data-openbitfun-component="items-panel"
                        data-openbitfun-part="answerChip"
                        data-testid="item-needs-you-option"
                        disabled={answering === key}
                        onClick={() => answer(item.id, question.id, option.label)}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <button
                  type="button"
                  className="flint-items-panel__answer-chip is-recommended"
                  data-openbitfun-component="items-panel"
                  data-openbitfun-part="answerChip"
                  data-testid="item-needs-you-answer"
                  onClick={() => onSelect(item.id)}
                >
                  {t('itemsPanel.question.answer')}
                </button>
              )}
              {namedOwner && (
                <div className="flint-items-panel__needs-you-owner">
                  <ItemOwnerBadge item={item} compact />
                </div>
              )}
            </div>
          </article>
        );
      })}
    </section>
  );
}

export function ItemList({ items, selectedItemId, onSelect, seenEventIds = {}, now, includeClosed = false }: ItemListProps) {
  const groups = useMemo(
    () => buildFlintItemGroups(items, { now, seenEventIds, includeClosed }),
    [items, now, seenEventIds, includeClosed],
  );
  const [windows, setWindows] = useState<Record<string, number>>({});

  const needsYou = groups.find(group => group.id === 'needs_you');
  const visibleGroups = groups.filter(group => group.id !== 'needs_you');
  const hasActiveGroups = visibleGroups.some(group => group.id === 'working' || group.id === 'waiting');

  return (
    <div className="flint-items-panel__groups" data-openbitfun-component="items-panel" data-openbitfun-part="groups">
      {needsYou && (
        <NeedsYouLead
          items={needsYou.items}
          selectedItemId={selectedItemId}
          onSelect={onSelect}
          seenEventIds={seenEventIds}
        />
      )}
      {visibleGroups.map(group => {
        const autoExpandStale = group.id === 'stale' && !hasActiveGroups;
        const defaultCollapsed = autoExpandStale ? false : FOLDED_GROUPS.has(group.id);
        return (
          <GroupSection
            key={group.id}
            groupId={group.id}
            items={group.items}
            selectedItemId={selectedItemId}
            onSelect={onSelect}
            seenEventIds={seenEventIds}
            defaultCollapsed={defaultCollapsed}
            windowSize={windows[group.id] ?? FLINT_ITEM_GROUP_WINDOW}
            onShowMore={() => setWindows(current => ({
              ...current,
              [group.id]: (current[group.id] ?? FLINT_ITEM_GROUP_WINDOW) + FLINT_ITEM_GROUP_WINDOW,
            }))}
          />
        );
      })}
    </div>
  );
}

export default ItemList;
