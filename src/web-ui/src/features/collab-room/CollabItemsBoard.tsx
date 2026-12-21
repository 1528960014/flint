/**
 * CollabItemsBoard — Phase 2 shared item board tab.
 *
 * Create items, assign them to mounted agents, flip statuses
 * (planned / in_progress / review / done), append notes, and trigger a
 * handoff dispatch straight from a task card. Status pills reuse the visual
 * language of the items-panel `ItemStatusPill` (same tone mapping) via local
 * `collab-room__item-pill` classes so the room bundle stays decoupled from the
 * session items scene.
 */

import React, { useMemo, useState } from 'react';
import { ClipboardList, CornerDownRight, Plus, SendHorizontal } from 'lucide-react';
import { Button, Input, Select, Textarea } from '@openbitfun/ui';
import type { SelectOption } from '@openbitfun/ui';
import type { MountedAgentInfo, RoomItemStatus, RoomItemView } from './types';
import { normalizeItemNotes } from './collabPhase2Helpers';

export type CollabItemTranslate = (key: string, options?: Record<string, unknown>) => string;

export interface CollabItemsBoardProps {
  items: RoomItemView[];
  mountedAgents: MountedAgentInfo[];
  t: CollabItemTranslate;
  disabled?: boolean;
  onItemOp: (params: {
    action: 'add' | 'assign' | 'status' | 'comment' | 'close';
    itemId?: string;
    title?: string;
    status?: RoomItemStatus;
    assignee?: string;
    note?: string;
  }) => Promise<void>;
  /** Dispatch a handoff relay for an item (title used as the objective). */
  onDispatchHandoff: (item: RoomItemView) => void;
}

const ITEM_STATUSES: RoomItemStatus[] = ['planned', 'in_progress', 'review', 'done'];

/** Status -> items-panel tone mapping (visual parity with ItemStatusPill). */
const STATUS_TONE: Record<RoomItemStatus, string> = {
  planned: 'is-planned',
  in_progress: 'is-working',
  review: 'is-waiting',
  done: 'is-success',
};

export function CollabItemStatusPill({
  status,
  t,
}: {
  status: RoomItemStatus | string;
  t: CollabItemTranslate;
}) {
  const normalized: RoomItemStatus = ITEM_STATUSES.includes(status as RoomItemStatus)
    ? (status as RoomItemStatus)
    : 'planned';
  return (
    <span
      className={`collab-room__item-pill ${STATUS_TONE[normalized]}`}
      data-testid="collab-item-status-pill"
    >
      {t(`collabRoom.items.status.${normalized}`)}
    </span>
  );
}

export const CollabItemsBoard: React.FC<CollabItemsBoardProps> = ({
  items,
  mountedAgents,
  t,
  disabled = false,
  onItemOp,
  onDispatchHandoff,
}) => {
  const [newTitle, setNewTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [noteDraftByItem, setNoteDraftByItem] = useState<Record<string, string>>({});
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [expandedNoteItemId, setExpandedNoteItemId] = useState<string | null>(null);

  const assigneeOptions = useMemo<SelectOption[]>(
    () => [
      { value: '__unassigned__', label: t('collabRoom.items.unassigned') },
      ...mountedAgents.map(agent => ({
        value: agent.displayName,
        label: agent.displayName,
      })),
    ],
    [mountedAgents, t],
  );

  const sortedItems = useMemo(
    () =>
      [...items].sort((a, b) => {
        if (a.status === 'done' && b.status !== 'done') return 1;
        if (b.status === 'done' && a.status !== 'done') return -1;
        return b.updatedAt - a.updatedAt;
      }),
    [items],
  );

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title || creating || disabled) return;
    setCreating(true);
    try {
      await onItemOp({ action: 'add', title });
      setNewTitle('');
    } finally {
      setCreating(false);
    }
  };

  const runItemOp = async (
    itemId: string,
    params: {
      action: 'assign' | 'status' | 'comment' | 'close';
      status?: RoomItemStatus;
      assignee?: string;
      note?: string;
    },
  ) => {
    if (disabled || busyItemId) return;
    setBusyItemId(itemId);
    const { action, ...rest } = params;
    try {
      await onItemOp({ action, itemId, ...rest });
      if (params.action === 'comment') {
        setNoteDraftByItem(prev => ({ ...prev, [itemId]: '' }));
        setExpandedNoteItemId(null);
      }
    } finally {
      setBusyItemId(null);
    }
  };

  return (
    <div className="collab-room__items-board" data-testid="collab-items-board">
      <form className="collab-room__items-create" onSubmit={e => void handleCreate(e)}>
        <Input
          value={newTitle}
          onChange={e => setNewTitle(e.target.value)}
          placeholder={t('collabRoom.items.newTitlePlaceholder')}
          aria-label={t('collabRoom.items.newTitleLabel')}
          disabled={disabled}
          data-testid="collab-items-new-title"
        />
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={disabled || creating || !newTitle.trim()}
          data-testid="collab-items-create"
        >
          <Plus size={13} aria-hidden="true" />
          <span>{t('collabRoom.items.createAction')}</span>
        </Button>
      </form>

      {sortedItems.length === 0 ? (
        <div className="collab-room__items-empty" data-testid="collab-items-empty">
          <ClipboardList size={16} aria-hidden="true" />
          <p>{t('collabRoom.items.empty')}</p>
        </div>
      ) : (
        <ul className="collab-room__items-list">
          {sortedItems.map(item => {
            const noteDraft = noteDraftByItem[item.itemId] ?? '';
            const isBusy = busyItemId === item.itemId;
            const safeNotes = normalizeItemNotes(item.notes, item.updatedAt);
            const selectStatus: RoomItemStatus = ITEM_STATUSES.includes(item.status)
              ? item.status
              : 'planned';
            return (
              <li key={item.itemId} className="collab-room__item-card" data-testid={`collab-item-${item.itemId}`}>
                <div className="collab-room__item-head">
                  <CollabItemStatusPill status={item.status} t={t} />
                  <span className="collab-room__item-title">{item.title}</span>
                </div>
                {item.assignee && (
                  <span className="collab-room__item-assignee">
                    {t('collabRoom.items.assignee', { name: item.assignee })}
                  </span>
                )}

                {safeNotes.length > 0 && (
                  <ul className="collab-room__item-notes">
                    {safeNotes.map((note, idx) => (
                      <li key={idx} className="collab-room__item-note">
                        <span className="collab-room__item-note-author">{note.author}</span>
                        <span className="collab-room__item-note-body">{note.body}</span>
                      </li>
                    ))}
                  </ul>
                )}

                <div className="collab-room__item-controls">
                  <Select
                    size="sm"
                    width="full"
                    aria-label={t('collabRoom.items.assignAria', { title: item.title })}
                    value={item.assignee ?? '__unassigned__'}
                    options={assigneeOptions}
                    disabled={disabled || isBusy}
                    onValueChange={value => {
                      const next = String(value);
                      if (next === (item.assignee ?? '__unassigned__')) return;
                      void runItemOp(item.itemId, {
                        action: 'assign',
                        assignee: next === '__unassigned__' ? '' : next,
                      });
                    }}
                  />
                  <Select
                    size="sm"
                    aria-label={t('collabRoom.items.statusAria', { title: item.title })}
                    value={selectStatus}
                    options={ITEM_STATUSES.map(status => ({
                      value: status,
                      label: t(`collabRoom.items.status.${status}`),
                    }))}
                    disabled={disabled || isBusy}
                    onValueChange={value =>
                      void runItemOp(item.itemId, {
                        action: 'status',
                        status: String(value) as RoomItemStatus,
                      })
                    }
                  />
                </div>

                {expandedNoteItemId === item.itemId ? (
                  <form
                    className="collab-room__item-note-form"
                    onSubmit={e => {
                      e.preventDefault();
                      if (!noteDraft.trim()) return;
                      void runItemOp(item.itemId, { action: 'comment', note: noteDraft.trim() });
                    }}
                  >
                    <Textarea
                      value={noteDraft}
                      onChange={e =>
                        setNoteDraftByItem(prev => ({ ...prev, [item.itemId]: e.target.value }))
                      }
                      placeholder={t('collabRoom.items.notePlaceholder')}
                      aria-label={t('collabRoom.items.noteLabel')}
                      disabled={disabled || isBusy}
                      rows={2}
                    />
                    <div className="collab-room__item-note-actions">
                      <Button
                        type="button"
                        size="sm"
                        variant="quiet"
                        disabled={isBusy}
                        onClick={() => setExpandedNoteItemId(null)}
                      >
                        {t('collabRoom.actions.cancel')}
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        variant="primary"
                        disabled={isBusy || !noteDraft.trim()}
                      >
                        <SendHorizontal size={12} aria-hidden="true" />
                        <span>{t('collabRoom.items.noteSubmit')}</span>
                      </Button>
                    </div>
                  </form>
                ) : (
                  <div className="collab-room__item-actions">
                    <Button
                      size="sm"
                      variant="quiet"
                      disabled={disabled || isBusy}
                      data-testid={`collab-item-note-${item.itemId}`}
                      onClick={() => setExpandedNoteItemId(item.itemId)}
                    >
                      {t('collabRoom.items.addNote')}
                    </Button>
                    {item.status !== 'done' && (
                      <Button
                        size="sm"
                        variant="quiet"
                        disabled={disabled || isBusy}
                        data-testid={`collab-item-close-${item.itemId}`}
                        onClick={() => void runItemOp(item.itemId, { action: 'close' })}
                      >
                        {t('collabRoom.items.closeAction')}
                      </Button>
                    )}
                    {item.status !== 'done' && mountedAgents.length > 0 && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={disabled || isBusy}
                        data-testid={`collab-item-handoff-${item.itemId}`}
                        onClick={() => onDispatchHandoff(item)}
                      >
                        <CornerDownRight size={12} aria-hidden="true" />
                        <span>{t('collabRoom.items.dispatchHandoff')}</span>
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};

export default CollabItemsBoard;
