import {
  BUILTIN_CHARACTER_PACKS,
  DEFAULT_ASSISTANT_PACK_ID,
  getCachedCharacterAccent,
  getRegisteredPackDescriptor,
  listRegisteredPackDescriptors,
  type CharacterPackDescriptor,
} from '@/shared/character-engine';

export type AssistantAvatarFamily = string;
export type AssistantAvatarPresetId = string;

export interface AssistantAvatarPreset {
  id: string;
  packId: string;
  characterIndex: number;
  family: string;
}

const CHARACTER_PREFIX = 'flint-char:v1:';
const LEGACY_ORCA_MASCOT_PREFIX = 'flint-mascot:v1:';

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function formatAssistantCharacterPresetId(packId: string, characterIndex: number): string {
  const safePack = packId.trim() || DEFAULT_ASSISTANT_PACK_ID;
  const safeIdx = Math.max(0, Math.trunc(characterIndex));
  return `${CHARACTER_PREFIX}${safePack}:${safeIdx}`;
}

export function parseAssistantCharacterPresetId(
  rawValue?: string | null,
): { packId: string; characterIndex: number } | null {
  const value = rawValue?.trim() ?? '';
  if (!value) return null;

  if (value.startsWith(CHARACTER_PREFIX)) {
    const rest = value.slice(CHARACTER_PREFIX.length);
    const sep = rest.lastIndexOf(':');
    if (sep <= 0) return null;
    const packId = rest.slice(0, sep).trim();
    const index = Number(rest.slice(sep + 1));
    if (!packId || !Number.isInteger(index) || index < 0) return null;
    return { packId, characterIndex: index };
  }

  // Also accept short "packId:index" form when packId is known.
  const colonIdx = value.lastIndexOf(':');
  if (colonIdx > 0 && !value.startsWith('data:')) {
    const packId = value.slice(0, colonIdx).trim();
    const index = Number(value.slice(colonIdx + 1));
    if (packId && Number.isInteger(index) && index >= 0 && getRegisteredPackDescriptor(packId)) {
      return { packId, characterIndex: index };
    }
  }

  return null;
}

export function getPackPresets(pack: CharacterPackDescriptor): AssistantAvatarPreset[] {
  const count = Math.max(1, pack.characterCount);
  return Array.from({ length: count }, (_, characterIndex) => ({
    id: formatAssistantCharacterPresetId(pack.id, characterIndex),
    packId: pack.id,
    characterIndex,
    family: pack.id,
  }));
}

export const ASSISTANT_AVATAR_PRESETS: readonly AssistantAvatarPreset[] =
  BUILTIN_CHARACTER_PACKS.flatMap((pack) => getPackPresets(pack));

export function listAssistantAvatarPresetsForPack(packId?: string | null): AssistantAvatarPreset[] {
  const resolvedPack =
    (packId ? getRegisteredPackDescriptor(packId) : undefined)
    ?? getRegisteredPackDescriptor(DEFAULT_ASSISTANT_PACK_ID)
    ?? listRegisteredPackDescriptors()[0]
    ?? BUILTIN_CHARACTER_PACKS[0];
  return getPackPresets(resolvedPack);
}

export function getAssistantAvatarPreset(
  presetId?: string | null,
): AssistantAvatarPreset | undefined {
  const parsed = parseAssistantCharacterPresetId(presetId);
  if (!parsed) return undefined;
  const pack = getRegisteredPackDescriptor(parsed.packId);
  const count = Math.max(1, pack?.characterCount ?? 25);
  const characterIndex = ((parsed.characterIndex % count) + count) % count;
  const resolvedPackId = pack?.id ?? DEFAULT_ASSISTANT_PACK_ID;
  return {
    id: formatAssistantCharacterPresetId(resolvedPackId, characterIndex),
    packId: resolvedPackId,
    characterIndex,
    family: resolvedPackId,
  };
}

export function defaultAssistantAvatarPreset(
  stableKey?: string | null,
  defaultPackId: string = DEFAULT_ASSISTANT_PACK_ID,
): AssistantAvatarPreset {
  const pack =
    getRegisteredPackDescriptor(defaultPackId)
    ?? BUILTIN_CHARACTER_PACKS[0];
  const count = Math.max(1, pack.characterCount);
  const trimmed = stableKey?.trim() ?? '';
  const characterIndex = trimmed ? hashString(trimmed) % count : 0;
  return {
    id: formatAssistantCharacterPresetId(pack.id, characterIndex),
    packId: pack.id,
    characterIndex,
    family: pack.id,
  };
}

export function resolveAssistantAvatarPreset(
  presetId?: string | null,
  stableKey?: string | null,
  defaultPackId: string = DEFAULT_ASSISTANT_PACK_ID,
): AssistantAvatarPreset {
  const direct = getAssistantAvatarPreset(presetId);
  if (direct) return direct;

  const trimmed = presetId?.trim() ?? '';
  if (trimmed) {
    // Deterministically migrate retired Orca / legacy preset IDs into the active assistant pack.
    const seed = trimmed.startsWith(LEGACY_ORCA_MASCOT_PREFIX)
      ? trimmed.slice(LEGACY_ORCA_MASCOT_PREFIX.length)
      : trimmed;
    return defaultAssistantAvatarPreset(seed, defaultPackId);
  }

  return defaultAssistantAvatarPreset(stableKey, defaultPackId);
}

export function resolveAssistantCharacterAccent(packId: string, characterIndex: number): string {
  return getCachedCharacterAccent(packId, characterIndex) ?? 'var(--openbitfun-color-surface-subtle)';
}
