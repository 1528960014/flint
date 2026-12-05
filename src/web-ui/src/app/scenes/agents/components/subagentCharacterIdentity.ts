import {
  BUILTIN_CHARACTER_PACKS,
  DEFAULT_SUBAGENT_PACK_ID,
  getRegisteredPackDescriptor,
} from '@/shared/character-engine';
import { characterPackService } from '@/infrastructure/config/services/CharacterPackService';

export interface SubagentCharacter {
  packId: string;
  characterIndex: number;
}

export interface SubagentCharacterMeta {
  subagentType?: string | null;
  agentType?: string | null;
  sessionId?: string | null;
  fallbackId?: string | null;
}

const STORAGE_KEY = 'flint.subagent-character-assignments.v1';
const assignmentListeners = new Set<() => void>();

interface ActiveSlotEntry {
  slot: number;
  refs: number;
}

/**
 * Tracks currently mounted runtime subagent instances per canonical subagent type
 * so parallel dispatches of the same type (e.g. two GeneralPurpose workers) each
 * receive a distinct character offset within the same pack, while the first worker
 * always matches the Agents overview card.
 */
const activeRuntimeSlotsByType = new Map<string, Map<string, ActiveSlotEntry>>();

export function normalizeSubagentTypeKey(typeName?: string | null): string {
  return (typeName ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

export function acquireSubagentRuntimeSlot(
  typeName: string | null | undefined,
  instanceId: string | null | undefined,
): number {
  const typeKey = normalizeSubagentTypeKey(typeName);
  const sid = instanceId?.trim() ?? '';
  if (!typeKey || !sid) return 0;

  let byInstance = activeRuntimeSlotsByType.get(typeKey);
  if (!byInstance) {
    byInstance = new Map();
    activeRuntimeSlotsByType.set(typeKey, byInstance);
  }
  const existing = byInstance.get(sid);
  if (existing) {
    existing.refs += 1;
    return existing.slot;
  }

  const usedSlots = new Set<number>();
  for (const entry of byInstance.values()) {
    usedSlots.add(entry.slot);
  }
  let slot = 0;
  while (usedSlots.has(slot)) {
    slot += 1;
  }
  byInstance.set(sid, { slot, refs: 1 });
  return slot;
}

export function releaseSubagentRuntimeSlot(
  typeName: string | null | undefined,
  instanceId: string | null | undefined,
): void {
  const typeKey = normalizeSubagentTypeKey(typeName);
  const sid = instanceId?.trim() ?? '';
  if (!typeKey || !sid) return;

  const byInstance = activeRuntimeSlotsByType.get(typeKey);
  if (!byInstance) return;
  const existing = byInstance.get(sid);
  if (!existing) return;
  existing.refs -= 1;
  if (existing.refs <= 0) {
    byInstance.delete(sid);
    if (byInstance.size === 0) {
      activeRuntimeSlotsByType.delete(typeKey);
    }
  }
}

export function getActiveSubagentRuntimeSlot(
  typeName: string | null | undefined,
  instanceId: string | null | undefined,
): number {
  const typeKey = normalizeSubagentTypeKey(typeName);
  const sid = instanceId?.trim() ?? '';
  if (!typeKey || !sid) return 0;
  return activeRuntimeSlotsByType.get(typeKey)?.get(sid)?.slot ?? 0;
}

function notifyAssignmentListeners(): void {
  assignmentListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Keep other subscribers resilient.
    }
  });
}

export function subscribeSubagentCharacterAssignments(listener: () => void): () => void {
  assignmentListeners.add(listener);
  const unsubPacks = characterPackService.subscribe(listener);
  return () => {
    assignmentListeners.delete(listener);
    unsubPacks();
  };
}

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function normalizeCharacter(packId: string, characterIndex: number): SubagentCharacter {
  const pack =
    getRegisteredPackDescriptor(packId)
    ?? getRegisteredPackDescriptor(characterPackService.getSubagentPackId())
    ?? getRegisteredPackDescriptor(DEFAULT_SUBAGENT_PACK_ID)
    ?? BUILTIN_CHARACTER_PACKS[0];
  const count = Math.max(1, pack.characterCount);
  const safeIndex = ((Math.trunc(characterIndex) % count) + count) % count;
  return {
    packId: pack.id,
    characterIndex: safeIndex,
  };
}

function readAssignments(): Record<string, SubagentCharacter> {
  if (typeof window === 'undefined') return {};
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, SubagentCharacter> = {};
    for (const [key, raw] of Object.entries(parsed)) {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const record = raw as Record<string, unknown>;
        if (typeof record.packId === 'string' && typeof record.characterIndex === 'number' && Number.isFinite(record.characterIndex)) {
          result[key] = normalizeCharacter(record.packId, record.characterIndex);
        }
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** Deterministic, distinct default indices for built-in subagents so cards look varied out of the box. */
const BUILTIN_SUBAGENT_DEFAULT_INDICES: Readonly<Record<string, number>> = {
  explore: 0,
  researchspecialist: 1,
  computeruse: 2,
  generalpurpose: 3,
  codereview: 4,
  swarmplanner: 5,
  swarmreviewer: 6,
  swarmworker: 7,
  reviewfixer: 8,
  paperwriting: 9,
  deepresearch: 10,
  init: 11,
  deepreview: 12,
  // Super-Agent L0 templates & background worker identities
  researcher: 0,
  frontend: 2,
  uidev: 2,
  coder: 3,
  verifier: 4,
  qaverifier: 4,
  delegation: 5,
  worker: 7,
};

function defaultIndexForBuiltin(agentId: string): number | null {
  const normalized = agentId.trim().toLowerCase().replace(/[\s_-]+/g, '');
  const idx = BUILTIN_SUBAGENT_DEFAULT_INDICES[normalized];
  return typeof idx === 'number' ? idx : null;
}

export function resolveSubagentCharacter(
  agentId: string,
  defaultPackId: string = characterPackService.getSubagentPackId(),
): SubagentCharacter {
  const assignments = readAssignments();
  const explicit = assignments[agentId];
  if (explicit) return explicit;

  const builtinIdx = defaultIndexForBuiltin(agentId);
  if (builtinIdx !== null) {
    return normalizeCharacter(defaultPackId, builtinIdx);
  }
  return normalizeCharacter(defaultPackId, hashSeed(agentId || 'subagent'));
}

export function resolveSubagentCharacterFromMeta(
  meta: SubagentCharacterMeta & { slotOffset?: number },
  defaultPackId: string = characterPackService.getSubagentPackId(),
): SubagentCharacter {
  const assignments = readAssignments();
  const candidates = [meta.subagentType, meta.agentType, meta.sessionId, meta.fallbackId]
    .map((value) => value?.trim() ?? '')
    .filter(Boolean);

  const primaryType = meta.subagentType?.trim() || meta.agentType?.trim() || '';
  const slotOffset =
    typeof meta.slotOffset === 'number' && Number.isFinite(meta.slotOffset) && meta.slotOffset > 0
      ? Math.trunc(meta.slotOffset)
      : primaryType && meta.sessionId?.trim()
        ? getActiveSubagentRuntimeSlot(primaryType, meta.sessionId)
        : 0;

  const applySlotOffset = (base: SubagentCharacter): SubagentCharacter =>
    slotOffset > 0
      ? normalizeCharacter(base.packId, base.characterIndex + slotOffset)
      : base;

  for (const candidate of candidates) {
    if (assignments[candidate]) {
      return applySlotOffset(assignments[candidate]);
    }
  }

  for (const typeCandidate of [meta.subagentType, meta.agentType]) {
    const trimmed = typeCandidate?.trim();
    if (!trimmed) continue;
    const idx = defaultIndexForBuiltin(trimmed);
    if (idx !== null) return applySlotOffset(normalizeCharacter(defaultPackId, idx));
  }

  for (const idCandidate of [meta.sessionId, meta.fallbackId]) {
    const trimmed = idCandidate?.trim();
    if (!trimmed) continue;
    const idx = defaultIndexForBuiltin(trimmed);
    if (idx !== null) return applySlotOffset(normalizeCharacter(defaultPackId, idx));
  }

  return applySlotOffset(normalizeCharacter(defaultPackId, hashSeed(candidates[0] ?? 'subagent')));
}

export function resolveSubagentDisplayName(meta: {
  subagentType?: string | null;
  agentType?: string | null;
  title?: string | null;
  character: SubagentCharacter;
}): string {
  const typeLabel = meta.subagentType?.trim() || meta.agentType?.trim();
  if (typeLabel) return typeLabel;
  const titleLabel = meta.title?.trim();
  if (titleLabel) return titleLabel;
  const pack = getRegisteredPackDescriptor(meta.character.packId);
  return `${pack?.displayName ?? meta.character.packId} #${meta.character.characterIndex + 1}`;
}

export function assignSubagentCharacter(
  agentId: string,
  packId: string,
  characterIndex: number,
): SubagentCharacter {
  const normalized = normalizeCharacter(packId, characterIndex);
  if (typeof window !== 'undefined') {
    try {
      const next = { ...readAssignments(), [agentId]: normalized };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // In-memory selection still applies if localStorage is unavailable.
    }
  }
  notifyAssignmentListeners();
  return normalized;
}

export function randomSubagentCharacter(
  packId: string,
  currentIndex?: number,
): SubagentCharacter {
  const pack = getRegisteredPackDescriptor(packId) ?? BUILTIN_CHARACTER_PACKS[0];
  const count = Math.max(1, pack.characterCount);
  if (count === 1) return { packId: pack.id, characterIndex: 0 };
  let nextIdx = Math.floor(Math.random() * count);
  if (nextIdx === currentIndex) {
    nextIdx = (nextIdx + 1) % count;
  }
  return { packId: pack.id, characterIndex: nextIdx };
}

export function formatSubagentCharacterLabel(character: SubagentCharacter): string {
  const pack = getRegisteredPackDescriptor(character.packId);
  const packName = pack?.displayName ?? character.packId;
  return `${packName} #${String(character.characterIndex + 1).padStart(2, '0')}`;
}
