import { getActiveSurfaceId } from '@/infrastructure/peer-device/deviceSurface';

interface PendingActivationIntent {
  token: number;
  ephemeral: boolean;
  sessionId?: string;
}

const pendingIntentsBySurface = new Map<string, PendingActivationIntent[]>();
let nextIntentToken = 0;

export interface MainSessionActivationIntentOptions {
  /** Whether this navigation opens the session as an ephemeral browse tab. */
  ephemeral?: boolean;
  /** Optional target session id once known. */
  sessionId?: string;
}

/**
 * Mark that an explicit local session/assistant navigation currently owns
 * session selection on `surfaceId`.
 *
 * Background workspace bootstrap (`AppLayout` -> `FlowChatManager.initialize`)
 * checks this guard before auto-selecting a workspace's latest session or
 * creating an initial draft, preventing superseded clicks and cross-workspace
 * session opens from leaking unintended session tabs into SceneBar.
 */
export function beginMainSessionActivationIntent(
  surfaceId: string = getActiveSurfaceId(),
  options?: MainSessionActivationIntentOptions,
): () => void {
  const token = ++nextIntentToken;
  const entry: PendingActivationIntent = {
    token,
    ephemeral: Boolean(options?.ephemeral),
    sessionId: options?.sessionId,
  };
  let entries = pendingIntentsBySurface.get(surfaceId);
  if (!entries) {
    entries = [];
    pendingIntentsBySurface.set(surfaceId, entries);
  }
  entries.push(entry);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = pendingIntentsBySurface.get(surfaceId);
    if (!current) return;
    const index = current.findIndex(item => item.token === token);
    if (index >= 0) current.splice(index, 1);
    if (current.length === 0) {
      pendingIntentsBySurface.delete(surfaceId);
    }
  };
}

export function hasPendingMainSessionActivation(
  surfaceId: string = getActiveSurfaceId(),
): boolean {
  return (pendingIntentsBySurface.get(surfaceId)?.length ?? 0) > 0;
}

/**
 * Whether the latest in-flight activation on `surfaceId` is an ephemeral
 * assistant-row browse open (matching `sessionId` when specified).
 */
export function isEphemeralMainSessionActivation(
  surfaceId: string = getActiveSurfaceId(),
  sessionId?: string,
): boolean {
  const entries = pendingIntentsBySurface.get(surfaceId);
  if (!entries || entries.length === 0) return false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (sessionId && entry.sessionId && entry.sessionId !== sessionId) continue;
    return entry.ephemeral;
  }
  return false;
}

export function resetMainSessionActivationIntentsForTest(): void {
  pendingIntentsBySurface.clear();
}

// The shell owns tabs; FlowChat can request promotion without importing its store.
const promotionListeners = new Set<(sessionId: string) => void>();

export function onSessionTabPromotion(listener: (sessionId: string) => void): () => void {
  promotionListeners.add(listener);
  return () => { promotionListeners.delete(listener); };
}

export function requestSessionTabPromotion(sessionId: string): void {
  for (const listener of promotionListeners) listener(sessionId);
}
