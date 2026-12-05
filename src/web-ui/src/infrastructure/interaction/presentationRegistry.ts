/**
 * Unified Presentation Layer Registry (Arc Round 9 Section 3).
 *
 * Separates "what the content is" from "where and in what form it is presented"
 * (`modal` | `pip` | `peek` | `split-pane` | `popover`), enabling:
 * - Explicit Z-order stacking (`bringToFront` / `moveToBottom`)
 * - Lossless cross-form transitions (`pictureInPictureModalBackToTab`, peek -> split-pane)
 * - Confirmation-gated closing (`requestClose` -> `confirmClose`)
 * - Cascading teardown for child presentations
 */

import { recordDiagnosticAction } from '@/infrastructure/diagnostics';

export type PresentationKind = 'modal' | 'pip' | 'peek' | 'split-pane' | 'popover';

export interface PresentationEntry {
  presentationId: string;
  kind: PresentationKind;
  contentId: string;
  origin: string;
  parentPresentationId?: string;
  zIndex: number;
  confirmBeforeClose: boolean;
  pendingCloseConfirmation: boolean;
  openedAt: number;
}

export interface OpenPresentationInput {
  presentationId?: string;
  kind: PresentationKind;
  contentId: string;
  origin: string;
  parentPresentationId?: string;
  confirmBeforeClose?: boolean;
}

const BASE_Z_INDEX: Record<PresentationKind, number> = {
  'split-pane': 10,
  peek: 100,
  popover: 200,
  modal: 300,
  pip: 400,
};

type PresentationListener = () => void;

export class PresentationRegistry {
  private readonly entries = new Map<string, PresentationEntry>();
  private readonly listeners = new Set<PresentationListener>();
  private seq = 0;
  private zSeq = 0;

  subscribe(listener: PresentationListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    this.listeners.forEach((fn) => {
      try {
        fn();
      } catch {
        // Never allow subscriber error to break presentation state.
      }
    });
  }

  openPresentation(input: OpenPresentationInput): PresentationEntry {
    const id = input.presentationId ?? `pres_${++this.seq}`;
    const entry: PresentationEntry = {
      presentationId: id,
      kind: input.kind,
      contentId: input.contentId,
      origin: input.origin,
      ...(input.parentPresentationId ? { parentPresentationId: input.parentPresentationId } : {}),
      zIndex: BASE_Z_INDEX[input.kind] + ++this.zSeq,
      confirmBeforeClose: Boolean(input.confirmBeforeClose),
      pendingCloseConfirmation: false,
      openedAt: Date.now(),
    };
    this.entries.set(id, entry);
    recordDiagnosticAction('presentation', 'open', `${input.kind}:${input.contentId}<-${input.origin}`);
    this.notify();
    return entry;
  }

  bringToFront(presentationId: string): PresentationEntry | null {
    const existing = this.entries.get(presentationId);
    if (!existing) return null;
    const updated: PresentationEntry = {
      ...existing,
      zIndex: BASE_Z_INDEX[existing.kind] + ++this.zSeq,
    };
    this.entries.set(presentationId, updated);
    this.notify();
    return updated;
  }

  moveToBottom(presentationId: string): PresentationEntry | null {
    const existing = this.entries.get(presentationId);
    if (!existing) return null;
    const updated: PresentationEntry = {
      ...existing,
      zIndex: BASE_Z_INDEX[existing.kind],
    };
    this.entries.set(presentationId, updated);
    this.notify();
    return updated;
  }

  /**
   * Transitions an active presentation seamlessly to another surface kind
   * (e.g. `pip` -> `split-pane`, `peek` -> `modal`) while keeping `contentId`.
   */
  transitionPresentation(
    presentationId: string,
    targetKind: PresentationKind,
  ): PresentationEntry | null {
    const existing = this.entries.get(presentationId);
    if (!existing) return null;
    const prevKind = existing.kind;
    const updated: PresentationEntry = {
      ...existing,
      kind: targetKind,
      zIndex: BASE_Z_INDEX[targetKind] + ++this.zSeq,
      pendingCloseConfirmation: false,
    };
    this.entries.set(presentationId, updated);
    recordDiagnosticAction('presentation', 'transition', `${prevKind}->${targetKind}:${existing.contentId}`);
    this.notify();
    return updated;
  }

  requestClose(
    presentationId: string,
  ): { closed: boolean; awaitingConfirmation: boolean; cascadedIds: string[] } {
    const existing = this.entries.get(presentationId);
    if (!existing) {
      return { closed: false, awaitingConfirmation: false, cascadedIds: [] };
    }

    if (existing.confirmBeforeClose && !existing.pendingCloseConfirmation) {
      this.entries.set(presentationId, { ...existing, pendingCloseConfirmation: true });
      this.notify();
      return { closed: false, awaitingConfirmation: true, cascadedIds: [] };
    }

    return this.forceClose(presentationId);
  }

  confirmClose(presentationId: string): { closed: boolean; cascadedIds: string[] } {
    const res = this.forceClose(presentationId);
    return { closed: res.closed, cascadedIds: res.cascadedIds };
  }

  private forceClose(
    presentationId: string,
  ): { closed: boolean; awaitingConfirmation: boolean; cascadedIds: string[] } {
    if (!this.entries.has(presentationId)) {
      return { closed: false, awaitingConfirmation: false, cascadedIds: [] };
    }

    const toRemove = new Set<string>([presentationId]);
    let grew = true;
    while (grew) {
      grew = false;
      this.entries.forEach((entry, id) => {
        if (entry.parentPresentationId && toRemove.has(entry.parentPresentationId) && !toRemove.has(id)) {
          toRemove.add(id);
          grew = true;
        }
      });
    }

    const cascadedIds: string[] = [];
    toRemove.forEach((id) => {
      this.entries.delete(id);
      if (id !== presentationId) cascadedIds.push(id);
    });

    recordDiagnosticAction('presentation', 'close', `${presentationId} (cascaded:${cascadedIds.length})`);
    this.notify();
    return { closed: true, awaitingConfirmation: false, cascadedIds };
  }

  getEntry(presentationId: string): PresentationEntry | undefined {
    return this.entries.get(presentationId);
  }

  listByZOrder(): PresentationEntry[] {
    return Array.from(this.entries.values()).sort((a, b) => a.zIndex - b.zIndex);
  }

  getTopPresentation(kind?: PresentationKind): PresentationEntry | null {
    const list = this.listByZOrder().filter((e) => !kind || e.kind === kind);
    return list.length > 0 ? list[list.length - 1]! : null;
  }

  clearForTests(): void {
    this.entries.clear();
    this.listeners.clear();
    this.seq = 0;
    this.zSeq = 0;
  }
}

export const globalPresentationRegistry = new PresentationRegistry();
