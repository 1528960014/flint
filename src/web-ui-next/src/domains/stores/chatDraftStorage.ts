import type { SessionComposerDraft } from '../contracts/chat';

export const COMPOSER_DRAFTS_STORAGE_KEY = 'flint:composer-drafts:v1';
const MAX_PERSISTED_BYTES = 256 * 1024;
const MAX_SESSIONS = 32;

let pendingPayload: Record<string, SessionComposerDraft> | null = null;

function sanitizeDraft(raw: unknown): SessionComposerDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const text = typeof r.text === 'string' ? r.text : '';
  const attachmentPaths = Array.isArray(r.attachmentPaths)
    ? r.attachmentPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : [];
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0;
  const modelId = typeof r.modelId === 'string' ? r.modelId : undefined;
  const mode = typeof r.mode === 'string' ? r.mode : undefined;
  const reasoningEffort = typeof r.reasoningEffort === 'string' ? r.reasoningEffort : undefined;
  const permissionMode =
    r.permissionMode === 'read_only' ||
    r.permissionMode === 'ask' ||
    r.permissionMode === 'auto_approve' ||
    r.permissionMode === 'full_access'
      ? r.permissionMode
      : undefined;
  if (!text && !attachmentPaths.length && !modelId && !mode && !reasoningEffort && !permissionMode) {
    return null;
  }
  return {
    text,
    attachmentPaths,
    updatedAt,
    ...(modelId !== undefined ? { modelId } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
  };
}

export function readPersistedDrafts(): Record<string, SessionComposerDraft> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, SessionComposerDraft> = {};
    for (const [sid, value] of Object.entries(parsed as Record<string, unknown>)) {
      const clean = sanitizeDraft(value);
      if (sid && clean) out[sid] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

function packDrafts(drafts: Record<string, SessionComposerDraft>): string {
  const entries = Object.entries(drafts)
    .map(([sid, draft]) => [sid, sanitizeDraft(draft)] as const)
    .filter((entry): entry is readonly [string, SessionComposerDraft] => entry[1] !== null)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_SESSIONS);

  const kept: Record<string, SessionComposerDraft> = {};
  let size = 2;
  for (const [sid, draft] of entries) {
    const chunk = JSON.stringify(sid) + ':' + JSON.stringify(draft) + ',';
    if (size + chunk.length > MAX_PERSISTED_BYTES) continue;
    kept[sid] = draft;
    size += chunk.length;
  }
  return JSON.stringify(kept);
}

/** Persist non-empty drafts within the 256 KiB cap; retain pending writes on storage failure for retry. */
export function writePersistedDrafts(drafts: Record<string, SessionComposerDraft>): boolean {
  pendingPayload = drafts;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    const serialized = packDrafts(drafts);
    if (serialized === '{}') window.localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    else window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, serialized);
    pendingPayload = null;
    return true;
  } catch {
    return false;
  }
}

export function hasPendingDraftWrite(): boolean {
  return pendingPayload !== null;
}

export function flushPendingDraftWrite(): boolean {
  return pendingPayload ? writePersistedDrafts(pendingPayload) : true;
}

export function clearPersistedDrafts(): void {
  pendingPayload = null;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in sandboxed frames.
  }
}

/** Merge externally recovered drafts without clobbering locally newer edits. */
export function mergeRecoveredDrafts(
  current: Record<string, SessionComposerDraft>,
  recovered: Record<string, SessionComposerDraft>,
): Record<string, SessionComposerDraft> {
  let changed = false;
  const next = { ...current };
  for (const [sid, incoming] of Object.entries(recovered)) {
    const local = current[sid];
    if (!local || incoming.updatedAt > local.updatedAt) {
      next[sid] = incoming;
      changed = true;
    }
  }
  return changed ? next : current;
}
