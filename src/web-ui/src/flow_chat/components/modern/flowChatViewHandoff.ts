import { getActiveSurfaceScope, type SurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import type { ConversationSessionRef } from '../../contexts/conversationViewScope';
import type { SessionViewportState } from './ModernFlowChatContainer';

type Reader = { scope: SurfaceScope; read: (sessionId: string) => SessionViewportState | null };
const readers = new Map<string, Reader>();
const transfers = new Map<string, { scope: SurfaceScope; state: SessionViewportState; revision: number }>();
let revision = 0;
const key = (ref: ConversationSessionRef) => JSON.stringify([ref.surfaceId]);
const transferKey = (ref: ConversationSessionRef) => JSON.stringify([ref.surfaceId, ref.sessionId]);

/** Only an explicit host move hands off presentation. Runtime state is never copied. */
export function registerConversationReader(ref: ConversationSessionRef, read: Reader['read']) {
  const reader = { scope: getActiveSurfaceScope(), read };
  const id = key(ref);
  readers.set(id, reader);
  return () => { if (readers.get(id) === reader) readers.delete(id); };
}

export function stageConversationViewTransfer(ref: ConversationSessionRef) {
  const reader = readers.get(key(ref));
  if (!reader?.scope.isCurrent() || reader.scope.surfaceId !== ref.surfaceId) return;
  const state = reader.read(ref.sessionId);
  if (state) transfers.set(transferKey(ref), { scope: reader.scope, state, revision: ++revision });
}

export function peekConversationViewTransfer(ref: ConversationSessionRef) {
  const transfer = transfers.get(transferKey(ref));
  return transfer?.scope.isCurrent() ? transfer : undefined;
}

export function takeConversationViewTransfer(ref: ConversationSessionRef, expectedRevision?: number) {
  const id = transferKey(ref);
  const transfer = transfers.get(id);
  if (expectedRevision !== undefined && transfer?.revision !== expectedRevision) return undefined;
  transfers.delete(id);
  return transfer?.scope.isCurrent() ? transfer : undefined;
}
