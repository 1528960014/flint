import type { ChatItemKind, ChatItemStatus } from '../contracts/chat';
import { appendNormalizedNewlineChunk } from './newlineNormalizer';

export interface TextBufferEntry {
  sessionId: string;
  turnId: string;
  roundId?: string;
  itemId: string;
  kind: Extract<ChatItemKind, 'assistant_text' | 'thinking'>;
  text: string;
  status: ChatItemStatus;
  createdAt: number;
  updatedAt: number;
}

export interface ToolBufferPatch {
  mergeKey: string;
  sessionId: string;
  turnId: string;
  roundId?: string;
  attemptId?: string;
  itemId: string;
  toolCallId: string;
  toolName: string;
  status: ChatItemStatus;
  text?: string;
  toolInput?: Record<string, unknown>;
  toolOutput?: unknown;
  durationMs?: number;
  updatedAt: number;
}

export interface DrainedStreamBatch {
  itemOrder?: string[];
  textUpdates: TextBufferEntry[];
  toolUpdates: ToolBufferPatch[];
}

export interface StreamBufferPoolOptions {
  /** Upper bound on simultaneously retained text buffers before LRU eviction kicks in. */
  maxTextEntries?: number;
}

const DEFAULT_MAX_TEXT_ENTRIES = 128;

export function buildToolMergeKey(parts: {
  sessionId: string;
  roundId?: string;
  attemptId?: string;
  toolCallId: string;
}): string {
  return `${parts.sessionId}::${parts.roundId ?? 'r0'}::${parts.attemptId ?? 'a0'}::${parts.toolCallId}`;
}

/**
 * Non-reactive mutable buffer pool for high-frequency token streams and tool updates.
 * Kept completely outside React/Zustand state so individual tokens do not trigger renders,
 * and evicts finalized/stale buffers so completed text does not stay duplicated in memory.
 */
export class StreamBufferPool {
  private readonly maxTextEntries: number;
  private readonly textBuffers = new Map<string, TextBufferEntry>();
  private readonly dirtyOrder = new Set<string>();
  private readonly dirtyTextIds = new Set<string>();
  private readonly dirtyToolPatches = new Map<string, ToolBufferPatch>();

  constructor(options: StreamBufferPoolOptions = {}) {
    this.maxTextEntries = Math.max(1, options.maxTextEntries ?? DEFAULT_MAX_TEXT_ENTRIES);
  }

  appendTextDelta(input: {
    sessionId: string;
    turnId: string;
    roundId?: string;
    itemId: string;
    kind: Extract<ChatItemKind, 'assistant_text' | 'thinking'>;
    delta: string;
    now?: number;
  }): TextBufferEntry {
    this.dirtyOrder.add(input.itemId);
    const timestamp = input.now ?? Date.now();
    const existing = this.textBuffers.get(input.itemId);
    if (existing) {
      existing.text = appendNormalizedNewlineChunk(existing.text, input.delta);
      existing.updatedAt = timestamp;
      // Refresh LRU insertion order.
      this.textBuffers.delete(input.itemId);
      this.textBuffers.set(input.itemId, existing);
      this.dirtyTextIds.add(input.itemId);
      return existing;
    }

    const entry: TextBufferEntry = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      roundId: input.roundId,
      itemId: input.itemId,
      kind: input.kind,
      text: appendNormalizedNewlineChunk('', input.delta),
      status: 'streaming',
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.textBuffers.set(input.itemId, entry);
    this.dirtyTextIds.add(input.itemId);
    this.enforceCapacity();
    return entry;
  }

  markTextStatus(itemId: string, status: ChatItemStatus, now = Date.now()): boolean {
    const existing = this.textBuffers.get(itemId);
    if (!existing) return false;
    this.dirtyOrder.add(itemId);
    existing.status = status;
    existing.updatedAt = now;
    // Strip any dangling trailing CR on finalization.
    if (status !== 'streaming' && existing.text.endsWith('\r')) {
      existing.text = `${existing.text.slice(0, -1)}\n`;
    }
    this.dirtyTextIds.add(itemId);
    return true;
  }

  upsertToolEvent(patch: Omit<ToolBufferPatch, 'mergeKey'>): ToolBufferPatch {
    const mergeKey = buildToolMergeKey({
      sessionId: patch.sessionId,
      roundId: patch.roundId,
      attemptId: patch.attemptId,
      toolCallId: patch.toolCallId,
    });
    this.dirtyOrder.add(patch.itemId);
    const prev = this.dirtyToolPatches.get(mergeKey);
    const merged: ToolBufferPatch = {
      ...(prev ?? {}),
      ...patch,
      mergeKey,
      toolInput: patch.toolInput ?? prev?.toolInput,
      toolOutput: patch.toolOutput !== undefined ? patch.toolOutput : prev?.toolOutput,
      text: patch.text !== undefined ? patch.text : prev?.text,
      durationMs: patch.durationMs ?? prev?.durationMs,
    };
    this.dirtyToolPatches.set(mergeKey, merged);
    return merged;
  }

  hasDirty(): boolean {
    return this.dirtyTextIds.size > 0 || this.dirtyToolPatches.size > 0;
  }

  drainDirty(): DrainedStreamBatch {
    const textUpdates: TextBufferEntry[] = [];
    for (const itemId of this.dirtyTextIds) {
      const entry = this.textBuffers.get(itemId);
      if (entry) {
        textUpdates.push({ ...entry });
        // Once a text/thinking segment reaches a terminal status and has been handed off
        // to the store, evict it immediately so full body text is not kept twice in memory.
        if (entry.status !== 'streaming') {
          this.textBuffers.delete(itemId);
        }
      }
    }
    this.dirtyTextIds.clear();

    const toolUpdates = Array.from(this.dirtyToolPatches.values());
    this.dirtyToolPatches.clear();

    const itemOrder = Array.from(this.dirtyOrder);
    this.dirtyOrder.clear();
    return { textUpdates, toolUpdates, itemOrder };
  }

  getBufferedText(itemId: string): string | undefined {
    return this.textBuffers.get(itemId)?.text;
  }

  hasBufferedText(itemId: string): boolean {
    return this.textBuffers.has(itemId);
  }

  getTextBufferCount(): number {
    return this.textBuffers.size;
  }

  getDirtyToolPatchCount(): number {
    return this.dirtyToolPatches.size;
  }

  evictRound(sessionId: string, roundId: string): number {
    let evicted = 0;
    for (const [itemId, entry] of this.textBuffers.entries()) {
      if (entry.sessionId === sessionId && entry.roundId === roundId) {
        this.textBuffers.delete(itemId);
        this.dirtyOrder.delete(itemId);
        this.dirtyTextIds.delete(itemId);
        evicted += 1;
      }
    }
    for (const [key, patch] of this.dirtyToolPatches.entries()) {
      if (patch.sessionId === sessionId && patch.roundId === roundId) {
        this.dirtyOrder.delete(patch.itemId);
        this.dirtyToolPatches.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  evictTurn(sessionId: string, turnId: string): number {
    let evicted = 0;
    for (const [itemId, entry] of this.textBuffers.entries()) {
      if (entry.sessionId === sessionId && entry.turnId === turnId) {
        this.textBuffers.delete(itemId);
        this.dirtyOrder.delete(itemId);
        this.dirtyTextIds.delete(itemId);
        evicted += 1;
      }
    }
    for (const [key, patch] of this.dirtyToolPatches.entries()) {
      if (patch.sessionId === sessionId && patch.turnId === turnId) {
        this.dirtyOrder.delete(patch.itemId);
        this.dirtyToolPatches.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  evictInactiveSessions(activeSessionId: string | null): number {
    let evicted = 0;
    for (const [itemId, entry] of this.textBuffers.entries()) {
      if (entry.sessionId !== activeSessionId && !this.dirtyTextIds.has(itemId)) {
        this.textBuffers.delete(itemId);
        evicted += 1;
      }
    }
    return evicted;
  }

  clearSession(sessionId: string): void {
    for (const [itemId, entry] of this.textBuffers.entries()) {
      if (entry.sessionId === sessionId) {
        this.textBuffers.delete(itemId);
        this.dirtyOrder.delete(itemId);
        this.dirtyTextIds.delete(itemId);
      }
    }
    for (const [key, patch] of this.dirtyToolPatches.entries()) {
      if (patch.sessionId === sessionId) {
        this.dirtyOrder.delete(patch.itemId);
        this.dirtyToolPatches.delete(key);
      }
    }
  }

  clearAll(): void {
    this.textBuffers.clear();
    this.dirtyOrder.clear();
    this.dirtyTextIds.clear();
    this.dirtyToolPatches.clear();
  }

  private enforceCapacity(): void {
    if (this.textBuffers.size <= this.maxTextEntries) return;
    // Pass 1: evict oldest non-dirty entries first.
    for (const itemId of this.textBuffers.keys()) {
      if (this.textBuffers.size <= this.maxTextEntries) return;
      if (!this.dirtyTextIds.has(itemId)) {
        this.textBuffers.delete(itemId);
      }
    }
    // Pass 2: if still over capacity, evict oldest entries regardless of dirty flag.
    for (const itemId of this.textBuffers.keys()) {
      if (this.textBuffers.size <= this.maxTextEntries) return;
      this.textBuffers.delete(itemId);
      this.dirtyOrder.delete(itemId);
      this.dirtyTextIds.delete(itemId);
    }
  }
}
