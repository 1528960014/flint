import { useEffect, useReducer, useState } from 'react';
import type { DesktopCardChangedPayload, DesktopCardRecord } from '@/domains/desktop-surfaces/cards';

interface Port { onChanged(listener: (event: DesktopCardChangedPayload) => void): () => void }
export interface InitialCards { cards: DesktopCardRecord[]; enabled: boolean; ownId?: string }
type Receipt = DesktopCardRecord | null | void; // null = confirmed deletion, void = no data change
type Operation<P> = (port: P) => Promise<Receipt>;
export type CardAction<P> = (id: string, operation: Operation<P>) => void;
interface Feed<P> extends InitialCards {
  source: P | undefined;
  revision: number;
  busy: ReadonlySet<string>;
  errors: ReadonlyMap<string, string>;
  run: CardAction<P>;
  confirm: (id: string, operation: Operation<P>) => Promise<void>;
}

function message(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

function apply(cards: Map<string, DesktopCardRecord>, id: string, record: DesktopCardRecord | null) {
  if (record === null) cards.delete(id);
  else if (record.id === id && (cards.get(id)?.updatedAtMs ?? -Infinity) <= record.updatedAtMs) cards.set(id, record);
}

/** One mount = one capability, subscription and set of in-flight receipts.
 * Install the listener before the first read and merge changes by id, including
 * tombstones. A late list/get or write must not resurrect a removed card.
 */
export function useCardFeed<P extends Port>(
  source: P | undefined, connect: () => P, read: (port: P) => Promise<InitialCards>,
) {
  const [revision, reload] = useReducer((n: number) => n + 1, 0);
  const [view, setView] = useState<Feed<P> | null>(null);
  const [fault, setFault] = useState<{ source?: P; revision: number; message: string } | null>(null);
  useEffect(() => {
    let live = true;
    let ready = false;
    let unsubscribe: (() => void) | undefined;
    let port: P;
    let enabled = false;
    let ownId: string | undefined;
    const changes = new Map<string, DesktopCardRecord | null>();
    const records = new Map<string, DesktopCardRecord>();
    const pending = new Map<string, { observed: boolean }>();
    const errors = new Map<string, string>();

    function publish() {
      if (!live || !ready) return;
      setView({ source, revision, ownId, enabled,
        cards: [...records.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs),
        busy: new Set(pending.keys()), errors: new Map(errors),
        run: (id, op) => { void submit(id, op, false); },
        confirm: (id, op) => submit(id, op, true),
      });
    }

    async function submit(id: string, op: Operation<P>, dialog: boolean) {
      if (!live || !ready || !enabled || !records.has(id) || pending.has(id)) {
        if (dialog) throw new Error('卡片已不在当前列表中或正在处理其他操作');
        return;
      }
      const ticket = { observed: false };
      pending.set(id, ticket);
      errors.delete(id);
      publish();
      try {
        const result = await op(port);
        if (!live || result === undefined) return;
        if (result && result.id !== id) throw new Error('收到不匹配的卡片回执');
        // A change delivered during the command may be newer than its ACK.
        // Prefer it (in particular, never undo a tombstone with a late ACK).
        if (!ticket.observed || (result && records.has(id) && result.updatedAtMs > records.get(id)!.updatedAtMs)) {
          apply(records, id, result);
        }
      } catch (cause) {
        if (dialog) throw cause; // AlertDialog owns the error and remains open.
        if (live && records.has(id)) errors.set(id, message(cause));
      } finally {
        pending.delete(id);
        publish();
      }
    }

    async function start() {
      try {
        port = source ?? connect();
        unsubscribe = port.onChanged(({ cardId, card }) => {
          if (!live || (card && card.id !== cardId) || (ownId !== undefined && cardId !== ownId)) return;
          if (!ready) {
            const prev = changes.get(cardId);
            if (!prev || !card || prev.updatedAtMs <= card.updatedAtMs) changes.set(cardId, card);
            return;
          }
          const ticket = pending.get(cardId);
          if (ticket) ticket.observed = true;
          if (!card) errors.delete(cardId);
          apply(records, cardId, card);
          publish();
        });
        const initial = await read(port);
        if (!live) return;
        ownId = initial.ownId;
        enabled = initial.enabled;
        for (const record of initial.cards) apply(records, record.id, record);
        for (const [id, card] of changes) if (ownId === undefined || id === ownId) apply(records, id, card);
        changes.clear();
        ready = true;
        publish();
      } catch (cause) {
        if (live) {
          unsubscribe?.();
          unsubscribe = undefined;
          setFault({ source, revision, message: message(cause) });
        }
      }
    }
    void start();
    return () => { live = false; unsubscribe?.(); };
  }, [source, connect, read, revision]);
  return {
    view: view && view.source === source && view.revision === revision ? view : null,
    error: fault && fault.source === source && fault.revision === revision ? fault.message : null,
    reload,
  };
}
