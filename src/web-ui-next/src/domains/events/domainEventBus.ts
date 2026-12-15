import type { ContentRef, PaneId, ResourceId } from '../contracts/layout';
import type { SettingsTabId, ToastItem } from '../contracts/navigation';

export interface DomainEventMap {
  'workspace:activated': { workspaceId: string; rootPath: string };
  'session:selected': { sessionId: string; workspaceId?: string };
  'session:created': { sessionId: string; workspaceId?: string };
  'session:deleted': { sessionId: string };
  'session:historyRestored': { sessionId: string };
  'workbench:openContent': {
    paneId?: PaneId;
    contentRef: ContentRef;
    resourceId?: ResourceId | null;
  };
  'settings:openRequested': { tab?: SettingsTabId };
  'settings:dirtyChanged': { dirty: boolean; sectionId: string };
  'daemon:reconnected': { previousState: string };
  'daemon:eventStreamLagged': { sessionId?: string; dropped?: number };
  'acp:accountSwitched': { accountId: string | null };
  'toast:push': Omit<ToastItem, 'id'>;
}

export type DomainEventName = keyof DomainEventMap;
export type DomainEventListener<K extends DomainEventName> = (payload: DomainEventMap[K]) => void;

/**
 * Controlled cross-domain event bus that replaces direct store-to-store imports.
 */
export class DomainEventBus {
  private readonly listeners = new Map<DomainEventName, Set<(payload: unknown) => void>>();

  on<K extends DomainEventName>(event: K, listener: DomainEventListener<K>): () => void {
    let bucket = this.listeners.get(event);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(event, bucket);
    }
    const wrapped = listener as (payload: unknown) => void;
    bucket.add(wrapped);
    return () => {
      const current = this.listeners.get(event);
      if (!current) return;
      current.delete(wrapped);
      if (current.size === 0) {
        this.listeners.delete(event);
      }
    };
  }

  emit<K extends DomainEventName>(event: K, payload: DomainEventMap[K]): void {
    const bucket = this.listeners.get(event);
    if (!bucket || bucket.size === 0) return;
    for (const listener of [...bucket]) {
      listener(payload);
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

export const domainEventBus = new DomainEventBus();
