/**
 * Unified Undo/Redo subsystem + Closed-Items Cache + decoupled Session Restoration
 * read/write switches (Arc Round 7).
 *
 * Key guarantees:
 * - Grouped transactions (`beginGroup` / `endGroup`) so one user intent = one Ctrl+Z
 * - Re-entrancy guard (`isUndoing`) so undo/redo actions never re-record themselves
 * - Expiration via `invalidationId` (`undoActionInvalidationID`)
 * - Closed items cached separately instead of soft-delete flags (`ClosedItemsCache`)
 * - Session restoration has independent read/write switches for safe rollouts
 */

import { recordDiagnosticAction } from '@/infrastructure/diagnostics';

export interface UndoStep {
  label?: string;
  undo: () => void | Promise<void>;
  redo: () => void | Promise<void>;
  invalidationId?: string;
}

export interface UndoTransaction {
  id: string;
  label: string;
  steps: UndoStep[];
  invalidationIds: Set<string>;
  createdAt: number;
}

const DEFAULT_MAX_HISTORY = 100;

export class UndoManager {
  private undoStack: UndoTransaction[] = [];
  private redoStack: UndoTransaction[] = [];
  private activeGroup: { label: string; steps: UndoStep[]; depth: number } | null = null;
  private executing = false;
  private seq = 0;

  constructor(private readonly maxHistory = DEFAULT_MAX_HISTORY) {}

  get isUndoing(): boolean {
    return this.executing;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  getUndoStackSize(): number {
    return this.undoStack.length;
  }

  getRedoStackSize(): number {
    return this.redoStack.length;
  }

  beginGroup(label: string): void {
    if (this.executing) return;
    if (!this.activeGroup) {
      this.activeGroup = { label, steps: [], depth: 1 };
    } else {
      this.activeGroup.depth += 1;
    }
  }

  endGroup(): void {
    if (this.executing || !this.activeGroup) return;
    this.activeGroup.depth -= 1;
    if (this.activeGroup.depth > 0) return;

    const group = this.activeGroup;
    this.activeGroup = null;
    if (group.steps.length === 0) return;

    this.pushTransaction(group.label, group.steps);
  }

  registerUndo(step: UndoStep): void {
    if (this.executing) return;
    if (this.activeGroup) {
      this.activeGroup.steps.push(step);
      return;
    }
    this.pushTransaction(step.label ?? 'action', [step]);
  }

  registerUndos(label: string, steps: UndoStep[]): void {
    if (this.executing || steps.length === 0) return;
    if (this.activeGroup) {
      this.activeGroup.steps.push(...steps);
      return;
    }
    this.pushTransaction(label, steps);
  }

  private pushTransaction(label: string, steps: UndoStep[]): void {
    const invalidationIds = new Set<string>();
    for (const s of steps) {
      if (s.invalidationId) invalidationIds.add(s.invalidationId);
    }

    const tx: UndoTransaction = {
      id: `undo_${++this.seq}`,
      label,
      steps: [...steps],
      invalidationIds,
      createdAt: Date.now(),
    };

    this.undoStack.push(tx);
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    this.redoStack = [];
    recordDiagnosticAction('undo', 'register', `${label} (${steps.length} steps)`);
  }

  async undo(): Promise<boolean> {
    if (this.executing) return false;
    const tx = this.undoStack.pop();
    if (!tx) return false;

    this.executing = true;
    try {
      for (let i = tx.steps.length - 1; i >= 0; i -= 1) {
        await tx.steps[i]!.undo();
      }
      this.redoStack.push(tx);
      recordDiagnosticAction('undo', 'undo', tx.label);
      return true;
    } finally {
      this.executing = false;
    }
  }

  async redo(): Promise<boolean> {
    if (this.executing) return false;
    const tx = this.redoStack.pop();
    if (!tx) return false;

    this.executing = true;
    try {
      for (let i = 0; i < tx.steps.length; i += 1) {
        await tx.steps[i]!.redo();
      }
      this.undoStack.push(tx);
      recordDiagnosticAction('undo', 'redo', tx.label);
      return true;
    } finally {
      this.executing = false;
    }
  }

  invalidate(invalidationId: string): number {
    const before = this.undoStack.length + this.redoStack.length;
    this.undoStack = this.undoStack.filter((tx) => !tx.invalidationIds.has(invalidationId));
    this.redoStack = this.redoStack.filter((tx) => !tx.invalidationIds.has(invalidationId));
    const removed = before - (this.undoStack.length + this.redoStack.length);
    if (removed > 0) {
      recordDiagnosticAction('undo', 'invalidate', `${invalidationId} (-${removed})`);
    }
    return removed;
  }

  clearHistory(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.activeGroup = null;
  }
}

/**
 * Arc `ClosedSidebarItemsCache` pattern: remove closed items cleanly from live
 * lists while keeping snapshots here so undo restores them verbatim without
 * polluting list logic with `isDeleted` checks.
 */
export class ClosedItemsCache<T> {
  private readonly items = new Map<string, { item: T; closedAt: number }>();

  constructor(private readonly maxEntries = 64) {}

  put(id: string, item: T): void {
    if (this.items.has(id)) {
      this.items.delete(id);
    }
    this.items.set(id, { item, closedAt: Date.now() });
    if (this.items.size > this.maxEntries) {
      const oldestKey = this.items.keys().next().value;
      if (oldestKey !== undefined) {
        this.items.delete(oldestKey);
      }
    }
  }

  take(id: string): T | undefined {
    const entry = this.items.get(id);
    if (!entry) return undefined;
    this.items.delete(id);
    return entry.item;
  }

  peek(id: string): T | undefined {
    return this.items.get(id)?.item;
  }

  size(): number {
    return this.items.size;
  }

  clear(): void {
    this.items.clear();
  }
}

/**
 * Decoupled session restoration policy with independent read & write switches
 * (Arc `sessionRestorationReadEnabled` / `sessionRestorationWriteEnabled`).
 */
export interface SessionRestorationPolicy {
  readEnabled: boolean;
  writeEnabled: boolean;
}

export class SessionRestorationPolicyController {
  private policy: SessionRestorationPolicy;

  constructor(initial: SessionRestorationPolicy = { readEnabled: true, writeEnabled: true }) {
    this.policy = { ...initial };
  }

  getPolicy(): Readonly<SessionRestorationPolicy> {
    return this.policy;
  }

  setReadEnabled(enabled: boolean): void {
    this.policy = { ...this.policy, readEnabled: enabled };
  }

  setWriteEnabled(enabled: boolean): void {
    this.policy = { ...this.policy, writeEnabled: enabled };
  }

  canRead(): boolean {
    return this.policy.readEnabled;
  }

  canWrite(): boolean {
    return this.policy.writeEnabled;
  }
}

export const globalUndoManager = new UndoManager();
export const sessionRestorationPolicy = new SessionRestorationPolicyController();
