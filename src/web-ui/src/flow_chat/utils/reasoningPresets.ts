import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';

const storageKey = () => getActiveSurfaceScope().key('reasoning-presets.recent.v2');

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function getRecentReasoningPreset(modelId: string): string | undefined {
  if (!nonEmpty(modelId) || typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(storageKey());
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const value = parsed[modelId.trim()];
    return nonEmpty(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function setRecentReasoningPreset(modelId: string, presetId?: string | null): void {
  if (!nonEmpty(modelId) || typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(storageKey());
    const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    const key = modelId.trim();
    if (nonEmpty(presetId)) parsed[key] = presetId.trim();
    else delete parsed[key];
    window.localStorage.setItem(storageKey(), JSON.stringify(parsed));
  } catch {
    // Preferences are best-effort and must not block model selection.
  }
}

