import { getActiveSurfaceScope, type SurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import type { ConversationSessionRef } from '../../contexts/conversationViewScope';
import type { SessionViewportState } from './ModernFlowChatContainer';

export interface ConversationHandoffRef extends ConversationSessionRef {
  /** Optional view identifier to isolate concurrent views of the same session. */
  viewId?: string;
}

type Reader = { scope: SurfaceScope; read: (sessionId: string) => SessionViewportState | null };
const readers = new Map<string, Reader>();
const transfers = new Map<string, { scope: SurfaceScope; state: SessionViewportState; revision: number }>();
let revision = 0;

const normalizeViewId = (viewId?: string) => viewId?.trim() || 'main';
const readerKey = (ref: ConversationHandoffRef) => JSON.stringify([ref.surfaceId, normalizeViewId(ref.viewId)]);
const transferKey = (ref: ConversationHandoffRef) =>
  ref.viewId?.trim()
    ? JSON.stringify([ref.surfaceId, ref.sessionId, normalizeViewId(ref.viewId)])
    : JSON.stringify([ref.surfaceId, ref.sessionId]);
const sharedSessionTransferKey = (ref: ConversationSessionRef) => JSON.stringify([ref.surfaceId, ref.sessionId]);

/** Only an explicit host move hands off presentation. Runtime state is never copied. */
export function registerConversationReader(ref: ConversationHandoffRef, read: Reader['read']) {
  const reader = { scope: getActiveSurfaceScope(), read };
  const id = readerKey(ref);
  readers.set(id, reader);
  return () => { if (readers.get(id) === reader) readers.delete(id); };
}

export function stageConversationViewTransfer(ref: ConversationHandoffRef) {
  const exactId = readerKey(ref);
  let reader = readers.get(exactId);
  if (!reader && !ref.viewId) {
    // Legacy caller without explicit viewId: fall back to the first current
    // reader registered for the same surfaceId if `'main'` is absent.
    for (const [registeredId, candidate] of readers) {
      if (candidate.scope.isCurrent() && candidate.scope.surfaceId === ref.surfaceId) {
        void registeredId;
        reader = candidate;
        break;
      }
    }
  }
  if (!reader?.scope.isCurrent() || reader.scope.surfaceId !== ref.surfaceId) return;
  const state = reader.read(ref.sessionId);
  if (!state) return;
  const entry = { scope: reader.scope, state, revision: ++revision };
  transfers.set(transferKey(ref), entry);
  // When staged with an explicit viewId, also keep the session-level handoff
  // slot only if caller didn't target a specific viewId; explicit viewId
  // transfers stay isolated per viewId.
  if (!ref.viewId) {
    transfers.set(sharedSessionTransferKey(ref), entry);
  }
}

export function peekConversationViewTransfer(ref: ConversationHandoffRef) {
  const exact = transfers.get(transferKey(ref));
  if (exact?.scope.isCurrent()) return exact;
  if (ref.viewId) {
    const shared = transfers.get(sharedSessionTransferKey(ref));
    if (shared?.scope.isCurrent()) return shared;
  }
  return undefined;
}

export function takeConversationViewTransfer(ref: ConversationHandoffRef, expectedRevision?: number) {
  const exactId = transferKey(ref);
  const exact = transfers.get(exactId);
  if (exact) {
    if (expectedRevision !== undefined && exact.revision !== expectedRevision) return undefined;
    transfers.delete(exactId);
    return exact.scope.isCurrent() ? exact : undefined;
  }
  if (ref.viewId) {
    const sharedId = sharedSessionTransferKey(ref);
    const shared = transfers.get(sharedId);
    if (shared) {
      if (expectedRevision !== undefined && shared.revision !== expectedRevision) return undefined;
      transfers.delete(sharedId);
      return shared.scope.isCurrent() ? shared : undefined;
    }
  }
  return undefined;
}
