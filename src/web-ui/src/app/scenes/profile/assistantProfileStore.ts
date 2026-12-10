import { create } from 'zustand';

export type AssistantReasoningEffort = 'default' | 'low' | 'medium' | 'high';
export type AssistantPermissionMode =
  | 'inherit'
  | 'ask'
  | 'auto_approve'
  | 'full_access'
  | 'readonly';

export interface AssistantLocalProfileSettings {
  reasoningEffort: AssistantReasoningEffort;
  permissionMode: AssistantPermissionMode;
  /** Local status marker only. Keep the v1 storage key; this is not a runtime permission. */
  enabled: boolean;
}

export const DEFAULT_ASSISTANT_LOCAL_PROFILE_SETTINGS: AssistantLocalProfileSettings = {
  reasoningEffort: 'default',
  permissionMode: 'inherit',
  enabled: true,
};

const STORAGE_KEY = 'flint.assistant-profile-settings.v1';

const VALID_REASONING = new Set<AssistantReasoningEffort>(['default', 'low', 'medium', 'high']);
const VALID_PERMISSIONS = new Set<AssistantPermissionMode>([
  'inherit',
  'ask',
  'auto_approve',
  'full_access',
  'readonly',
]);

function normalizeProfileEntry(raw: unknown): AssistantLocalProfileSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_ASSISTANT_LOCAL_PROFILE_SETTINGS };
  }
  const record = raw as Record<string, unknown>;
  const reasoningEffort =
    typeof record.reasoningEffort === 'string' && VALID_REASONING.has(record.reasoningEffort as AssistantReasoningEffort)
      ? (record.reasoningEffort as AssistantReasoningEffort)
      : DEFAULT_ASSISTANT_LOCAL_PROFILE_SETTINGS.reasoningEffort;
  const permissionMode =
    typeof record.permissionMode === 'string' && VALID_PERMISSIONS.has(record.permissionMode as AssistantPermissionMode)
      ? (record.permissionMode as AssistantPermissionMode)
      : DEFAULT_ASSISTANT_LOCAL_PROFILE_SETTINGS.permissionMode;
  const enabled = typeof record.enabled === 'boolean' ? record.enabled : DEFAULT_ASSISTANT_LOCAL_PROFILE_SETTINGS.enabled;
  return { reasoningEffort, permissionMode, enabled };
}

function readPersistedProfiles(): Record<string, AssistantLocalProfileSettings> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, AssistantLocalProfileSettings> = {};
    for (const [workspaceId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (workspaceId) {
        result[workspaceId] = normalizeProfileEntry(entry);
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writePersistedProfiles(profiles: Record<string, AssistantLocalProfileSettings>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(profiles));
  } catch {
    // Keep in-memory state working when browser storage is unavailable.
  }
}

interface AssistantProfileStoreState {
  profiles: Record<string, AssistantLocalProfileSettings>;
  getProfile: (workspaceId: string) => AssistantLocalProfileSettings;
  updateProfile: (workspaceId: string, patch: Partial<AssistantLocalProfileSettings>) => void;
  removeProfile: (workspaceId: string) => void;
}

export const useAssistantProfileStore = create<AssistantProfileStoreState>((set, get) => ({
  profiles: readPersistedProfiles(),

  getProfile: (workspaceId) => {
    if (!workspaceId) return DEFAULT_ASSISTANT_LOCAL_PROFILE_SETTINGS;
    return get().profiles[workspaceId] ?? DEFAULT_ASSISTANT_LOCAL_PROFILE_SETTINGS;
  },

  updateProfile: (workspaceId, patch) => {
    if (!workspaceId) return;
    set((state) => {
      const current = state.profiles[workspaceId] ?? DEFAULT_ASSISTANT_LOCAL_PROFILE_SETTINGS;
      const nextEntry = normalizeProfileEntry({ ...current, ...patch });
      const nextProfiles = { ...state.profiles, [workspaceId]: nextEntry };
      writePersistedProfiles(nextProfiles);
      return { profiles: nextProfiles };
    });
  },

  removeProfile: (workspaceId) => {
    if (!workspaceId) return;
    set((state) => {
      if (!(workspaceId in state.profiles)) return state;
      const nextProfiles = { ...state.profiles };
      delete nextProfiles[workspaceId];
      writePersistedProfiles(nextProfiles);
      return { profiles: nextProfiles };
    });
  },
}));
