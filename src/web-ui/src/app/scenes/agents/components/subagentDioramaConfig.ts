import type { CharacterState } from '@/shared/character-engine';
import { normalizeSubagentTypeKey } from './subagentCharacterIdentity';

export type SubagentDioramaKind =
  | 'compass'
  | 'scout-hover'
  | 'forest-stone'
  | 'arcane-rune'
  | 'astral-ring'
  | 'tactical'
  | 'audit-stone'
  | 'craft-wood'
  | 'uniform';

export const SUBAGENT_DIORAMA_KINDS: readonly SubagentDioramaKind[] = [
  'compass',
  'scout-hover',
  'forest-stone',
  'arcane-rune',
  'astral-ring',
  'tactical',
  'audit-stone',
  'craft-wood',
  'uniform',
] as const;

export interface SubagentDioramaProfile {
  kind: SubagentDioramaKind;
  idleState: CharacterState;
  hoverState: CharacterState;
  /** Default accent fallback before character pack manifest accent resolves. */
  fallbackAccent: string;
  /** Visual size in px inside the 204x150 diorama rig for Heroes pack. */
  heroActorSize: number;
  /** Visual size in px inside the 204x150 diorama rig for non-Heroes packs (e.g. Tufts). */
  otherActorSize: number;
  /** Per-character optical horizontal centering nudge in px. */
  dx: number;
  /** Fine vertical adjustment relative to the pedestal's seatY in px. */
  seatDelta: number;
  /** Deterministic desync phase [0, 1) so adjacent cards don't breathe in lockstep. */
  initialPhase: number;
}

const PEDESTAL_STORAGE_KEY = 'flint.subagent-diorama-pedestals.v1';

const BUILTIN_DIORAMA_PROFILES: Readonly<Record<string, Omit<SubagentDioramaProfile, 'initialPhase'>>> = {
  deepresearch: {
    kind: 'compass',
    idleState: 'read',
    hoverState: 'done',
    fallbackAccent: '#FFD54A',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 0,
    seatDelta: 0,
  },
  explore: {
    kind: 'scout-hover',
    idleState: 'run',
    hoverState: 'done',
    fallbackAccent: '#DF5D5D',
    heroActorSize: 108,
    otherActorSize: 102,
    dx: 2,
    seatDelta: 0,
  },
  generalpurpose: {
    kind: 'forest-stone',
    idleState: 'idle',
    hoverState: 'done',
    fallbackAccent: '#7BAC4F',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 0,
    seatDelta: 0,
  },
  paperwriting: {
    kind: 'arcane-rune',
    idleState: 'edit',
    hoverState: 'done',
    fallbackAccent: '#D18BFF',
    heroActorSize: 112,
    otherActorSize: 104,
    dx: -2,
    seatDelta: 0,
  },
  researchspecialist: {
    kind: 'astral-ring',
    idleState: 'think',
    hoverState: 'done',
    fallbackAccent: '#7FD8FF',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 1,
    seatDelta: 0,
  },
  swarmplanner: {
    kind: 'tactical',
    idleState: 'think',
    hoverState: 'help',
    fallbackAccent: '#84CC16',
    heroActorSize: 108,
    otherActorSize: 104,
    dx: 2,
    seatDelta: 0,
  },
  swarmreviewer: {
    kind: 'audit-stone',
    idleState: 'read',
    hoverState: 'done',
    fallbackAccent: '#E2D6C8',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 0,
    seatDelta: 0,
  },
  swarmworker: {
    kind: 'craft-wood',
    idleState: 'edit',
    hoverState: 'run',
    fallbackAccent: '#DF8962',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 0,
    seatDelta: 0,
  },
  codereview: {
    kind: 'audit-stone',
    idleState: 'read',
    hoverState: 'done',
    fallbackAccent: '#7FD8FF',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 0,
    seatDelta: 0,
  },
  deepreview: {
    kind: 'audit-stone',
    idleState: 'read',
    hoverState: 'done',
    fallbackAccent: '#E2D6C8',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 0,
    seatDelta: 0,
  },
  reviewfixer: {
    kind: 'craft-wood',
    idleState: 'edit',
    hoverState: 'done',
    fallbackAccent: '#DF8962',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 0,
    seatDelta: 0,
  },
  computeruse: {
    kind: 'tactical',
    idleState: 'edit',
    hoverState: 'done',
    fallbackAccent: '#638EF2',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 0,
    seatDelta: 0,
  },
  init: {
    kind: 'compass',
    idleState: 'think',
    hoverState: 'done',
    fallbackAccent: '#FFD54A',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 0,
    seatDelta: 0,
  },
};

const READONLY_FALLBACK_KINDS: readonly SubagentDioramaKind[] = [
  'audit-stone',
  'astral-ring',
  'compass',
  'scout-hover',
];

const READWRITE_FALLBACK_KINDS: readonly SubagentDioramaKind[] = [
  'forest-stone',
  'craft-wood',
  'tactical',
  'arcane-rune',
  'compass',
];

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function isValidDioramaKind(value: unknown): value is SubagentDioramaKind {
  return typeof value === 'string' && (SUBAGENT_DIORAMA_KINDS as readonly string[]).includes(value);
}

function readPedestalOverrides(): Record<string, SubagentDioramaKind> {
  if (typeof window === 'undefined') return {};
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(PEDESTAL_STORAGE_KEY) ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, SubagentDioramaKind> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (isValidDioramaKind(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function getStoredSubagentPedestal(agentId: string): SubagentDioramaKind | null {
  const overrides = readPedestalOverrides();
  return overrides[agentId] ?? null;
}

export function saveSubagentPedestal(agentId: string, kind: SubagentDioramaKind): SubagentDioramaKind {
  if (typeof window !== 'undefined') {
    try {
      const next = { ...readPedestalOverrides(), [agentId]: kind };
      window.localStorage.setItem(PEDESTAL_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }
  return kind;
}

export function nextSubagentPedestal(current: SubagentDioramaKind): SubagentDioramaKind {
  const idx = SUBAGENT_DIORAMA_KINDS.indexOf(current);
  return SUBAGENT_DIORAMA_KINDS[(idx + 1) % SUBAGENT_DIORAMA_KINDS.length];
}

export function resolveSubagentDioramaProfile(
  agentId: string,
  options?: { isReadonly?: boolean; isReview?: boolean },
): SubagentDioramaProfile {
  const key = normalizeSubagentTypeKey(agentId);
  const seed = hashString(key || 'subagent');
  const initialPhase = ((seed % 97) / 97);
  const storedKind = getStoredSubagentPedestal(agentId);

  const builtin = BUILTIN_DIORAMA_PROFILES[key];
  if (builtin) {
    return {
      ...builtin,
      kind: storedKind ?? builtin.kind,
      initialPhase,
    };
  }

  const pool = options?.isReadonly ? READONLY_FALLBACK_KINDS : READWRITE_FALLBACK_KINDS;
  const fallbackKind = options?.isReview
    ? 'audit-stone'
    : pool[seed % pool.length];
  const idleState: CharacterState = options?.isReview
    ? 'read'
    : options?.isReadonly
      ? 'think'
      : 'idle';

  return {
    kind: storedKind ?? fallbackKind,
    idleState,
    hoverState: 'done',
    fallbackAccent: '#638EF2',
    heroActorSize: 110,
    otherActorSize: 104,
    dx: 0,
    seatDelta: 0,
    initialPhase,
  };
}

export const SUBAGENT_DIORAMA_SEAT_Y: Readonly<Record<SubagentDioramaKind, number>> = {
  compass: 112,
  'scout-hover': 110,
  'forest-stone': 112,
  'arcane-rune': 112,
  'astral-ring': 111,
  tactical: 112,
  'audit-stone': 112,
  'craft-wood': 112,
  uniform: 112,
};
