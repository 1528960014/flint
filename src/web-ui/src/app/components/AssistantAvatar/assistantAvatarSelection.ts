import { DEFAULT_ASSISTANT_PACK_ID } from '@/shared/character-engine';
import {
  defaultAssistantAvatarPreset,
  formatAssistantCharacterPresetId,
  resolveAssistantAvatarPreset,
  resolveAssistantCharacterAccent,
} from './assistantAvatarPresets';

const CUSTOM_IMAGE_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[a-z\d+/=\s]+$/i;

export interface AssistantAvatarValue {
  packId: string;
  characterIndex: number;
  color: string;
  customImage: string | null;
}

export function createDefaultAssistantAvatarValue(
  stableKey?: string | null,
  defaultPackId: string = DEFAULT_ASSISTANT_PACK_ID,
): AssistantAvatarValue {
  const preset = defaultAssistantAvatarPreset(stableKey, defaultPackId);
  return {
    packId: preset.packId,
    characterIndex: preset.characterIndex,
    color: resolveAssistantCharacterAccent(preset.packId, preset.characterIndex),
    customImage: null,
  };
}

export function serializeAssistantAvatarValue(value: AssistantAvatarValue): string {
  if (value.customImage && CUSTOM_IMAGE_PATTERN.test(value.customImage)) {
    return value.customImage;
  }
  return formatAssistantCharacterPresetId(value.packId, value.characterIndex);
}

export function parseAssistantAvatarValue(
  rawValue?: string | null,
  stableKey?: string | null,
  defaultPackId: string = DEFAULT_ASSISTANT_PACK_ID,
): AssistantAvatarValue {
  const fallback = createDefaultAssistantAvatarValue(stableKey, defaultPackId);
  const value = rawValue?.trim() ?? '';
  if (!value) return fallback;
  if (CUSTOM_IMAGE_PATTERN.test(value)) {
    return { ...fallback, customImage: value };
  }

  const preset = resolveAssistantAvatarPreset(value, stableKey, defaultPackId);
  return {
    packId: preset.packId,
    characterIndex: preset.characterIndex,
    color: resolveAssistantCharacterAccent(preset.packId, preset.characterIndex),
    customImage: null,
  };
}
