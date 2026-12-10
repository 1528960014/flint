import { daemonSdk } from '@/daemon-sdk';
import { readScopedHistory } from '@/daemon-sdk/domains/parity-extras/scopedHistory';
import { reduceRestoredSessionView } from '@/domains/chat-engine/turnReducer';
import { flattenSessionItemIds } from '@/domains/stores/chatStreamStore';
import { isCurrentSearchScope, sessionInSearchScope, type SessionSearchScope } from '@/domains/sessionContentSearch';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import type { SearchTarget } from '@/domains/stores/searchTarget';

export async function loadSearchTurn({ workspaceId, workspacePath, sessionId, turnId }: SearchTarget, signal: AbortSignal) {
  const scope = { workspaceId, workspacePath };
  const check = () => {
    signal.throwIfAborted();
    if (!isCurrentSearchScope(scope) || useSessionCatalogStore.getState().activeSessionId !== sessionId)
      throw Error('会话已切换');
  };
  check();
  const view = await readScopedHistory(scope, sessionId, check, signal, 1, daemonSdk.sessions);
  check();
  const catalog = view.turnCatalog;
  if (view.metadata?.sessionId !== sessionId || !sessionInSearchScope(view.metadata, scope) ||
      catalog?.sessionId !== sessionId || !catalog.revision)
    throw Error('未取得此工作区会话的历史目录');
  const entry = catalog.entries.find(e => e.turnId === turnId);
  if (!entry) throw Error('命中回合已变化，请重新搜索');
  const page = await daemonSdk.sessions.loadTurnWindow({ ...scope, sessionId,
    targetStorageTurnIndex: entry.storageTurnIndex, before: 0, after: 0, expectedCatalogRevision: catalog.revision }, signal);
  check();
  if (page.status !== 'ready' || page.catalogRevision !== catalog.revision || page.turnCatalog?.sessionId !== sessionId ||
      page.targetTurnId !== turnId || page.turns.length !== 1 ||
      (page.turns[0]?.turnId ?? page.turns[0]?.turn_id) !== turnId)
    throw Error('命中回合已变化，请重新搜索');
  // Project the bounded historical window separately. It must not replace
  // the live transcript, watermark, permission mailbox or composer.
  const data = reduceRestoredSessionView({ sessionsById: {}, turnsById: {}, roundsById: {}, itemsById: {} },
    { sessionId, turns: page.turns });
  return flattenSessionItemIds(data, sessionId).map(id => data.itemsById[id]!)
    .filter(item => item.kind !== 'thinking' && item.text.trim());
}


export async function searchTurnIdAtOrdinal(scope: SessionSearchScope, sessionId: string, index: number, signal: AbortSignal) {
  if (!Number.isSafeInteger(index) || index < 0) throw Error('搜索结果的回合序号无效');
  const check = () => { if (!isCurrentSearchScope(scope)) throw Error('搜索所属工作区已切换'); };
  const view = await readScopedHistory(scope, sessionId, check, signal, 1, daemonSdk.sessions);
  if (!sessionInSearchScope(view.metadata, scope) || view.turnCatalog?.sessionId !== sessionId)
    throw Error('命中回合不属于此会话');
  // search_session_content returns an ordinal, not the storage turn index.
  const id = view.turnCatalog.entries.find(e => e.ordinal === index)?.turnId;
  if (!id) throw Error('命中回合已变化，请重新搜索');
  return id;
}
