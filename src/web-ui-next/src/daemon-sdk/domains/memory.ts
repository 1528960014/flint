import { daemonEventStream, type DaemonEventStream } from '../eventStream';
import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type { RpcCallOptions } from '../types/common';
import type {
  MemoryScope, MemoryContext, MemoryEntry, MemoryScopeDescriptor, MemoryWorkbenchSnapshot, MemoryListRequest, MemorySearchHit, MemorySearchResponse, MemoryConsolidationResult, MemoryApi
} from '../types/memory';

// Wire DTOs: flint/memory2/src/types.rs and daemon-rpc/src/flint_native.rs.
// A malformed reply is not an empty list, a global entry or a successful write.
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
// Optional metadata has been both omitted and serialized as null across daemon versions.
const nullableString = (v: unknown) => v == null || isString(v);
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const nullableNumber = (v: unknown) => v == null || isNumber(v);
const isBoolean = (v: unknown): v is boolean => typeof v === 'boolean';
const isScope = (v: unknown): v is MemoryScope =>
  v === 'global' || v === 'project' || v === 'assistant';

function isEntry(v: unknown): v is MemoryEntry {
  return isRecord(v) && isString(v.id) && v.id.trim() !== '' && isScope(v.scope)
    && isString(v.title) && isString(v.text) && (v.durability === 'evergreen' || v.durability === 'episodic')
    && isBoolean(v.pinned) && Array.isArray(v.tags) && v.tags.every(isString)
    && nullableString(v.source) && isString(v.createdAt) && isString(v.updatedAt)
    && nullableString(v.supersededBy) && nullableString(v.supersededAt);
}

function isDescriptor(v: unknown): v is MemoryScopeDescriptor {
  return isRecord(v) && isScope(v.id) && isNumber(v.entryCount) && isNumber(v.evergreenCount)
    && isNumber(v.episodicCount) && (v.path === undefined || isString(v.path));
}

function isSnapshot(v: unknown): v is MemoryWorkbenchSnapshot {
  return isRecord(v) && isString(v.generatedAt) && Array.isArray(v.entries) && v.entries.every(isEntry)
    && Array.isArray(v.scopes) && v.scopes.every(isDescriptor);
}

function isHit(v: unknown): v is MemorySearchHit {
  return isRecord(v) && isEntry(v.entry) && isNumber(v.score)
    && (v.matchedBy === 'keyword' || v.matchedBy === 'semantic' || v.matchedBy === 'hybrid')
    && nullableNumber(v.ftsRank) && nullableNumber(v.semanticRank) && nullableNumber(v.similarity);
}

function isSearchResponse(v: unknown): v is MemorySearchResponse {
  return isRecord(v) && isString(v.query) && Array.isArray(v.hits) && v.hits.every(isHit)
    && nullableString(v.degraded) && nullableString(v.embeddingModel) && isNumber(v.candidateCount);
}

function isConsolidation(v: unknown): v is MemoryConsolidationResult {
  return isRecord(v) && isBoolean(v.changed) && isString(v.summary);
}

function requireScope(scope: MemoryScope): MemoryScope {
  if (!isScope(scope)) throw new TypeError('Expected a concrete Memory workbench scope');
  return scope;
}

function contextFields({ workspacePath, isAssistantWorkspace, assistantRoot }: MemoryContext) {
  return {
    ...(workspacePath !== undefined && { workspacePath }),
    ...(isAssistantWorkspace !== undefined && { isAssistantWorkspace }),
    ...(assistantRoot !== undefined && { assistantRoot }),
  };
}

function listFields(options: MemoryListRequest) {
  // Invalid MemoryListOptions deserialize to an unfiltered list in this daemon.
  if (options.includeSuperseded !== undefined && !isBoolean(options.includeSuperseded)) {
    throw new TypeError('Expected a boolean includeSuperseded filter');
  }
  return {
    ...contextFields(options),
    ...(options.scope !== undefined && options.scope !== 'all' && { scope: requireScope(options.scope) }),
    ...(options.includeSuperseded !== undefined && { includeSuperseded: options.includeSuperseded }),
  };
}

export function createMemoryApi(
  rpc: Pick<DaemonRpcClient, 'invoke'> = daemonRpc,
  events: Pick<DaemonEventStream, 'listen'> = daemonEventStream,
): MemoryApi {
  async function call<T>(
    command: string,
    request: Record<string, unknown>,
    valid: (value: unknown) => value is T,
    options: RpcCallOptions,
  ): Promise<T> {
    const result = await rpc.invoke<unknown>(command, { request }, options);
    if (!valid(result)) throw new TypeError(`Invalid response from ${command}`);
    return result;
  }

  return {
    async list(request = {}, signal) {
      return call('memory_workbench_list', listFields(request), isSnapshot, { idempotent: true, signal });
    },
    async search(options, signal) {
      // The engine chooses keyword/hybrid based on embedding availability, not a mode flag.
      const request = {
        ...listFields(options),
        query: options.query,
        ...(options.limit !== undefined && { limit: options.limit }),
        ...(options.durability !== undefined && { durability: options.durability }),
        trackAccess: false,
      };
      return call('memory_workbench_search', request, isSearchResponse, {
        timeoutTier: 'heavy', idempotent: true, signal,
      });
    },
    async remember(options) {
      const request = {
        ...contextFields(options),
        scope: requireScope(options.scope),
        text: options.text,
        ...(options.title !== undefined && { title: options.title }),
        ...(options.durability !== undefined && { durability: options.durability }),
        ...(options.pinned !== undefined && { pinned: options.pinned }),
        ...(options.tags !== undefined && { tags: options.tags }),
        ...(options.topic !== undefined && { topic: options.topic }),
        ...(options.supersedes !== undefined && { supersedes: options.supersedes }),
      };
      return call('memory_workbench_remember', request, isEntry, { idempotent: false });
    },
    async updateEntry({ id, patch, ...context }) {
      // Serde ignores unknown patch fields. Don't report a mixed edit as applied.
      if (Object.keys(patch).some(key => !['title', 'text', 'durability', 'pinned'].includes(key))) {
        throw new TypeError('Memory patches only accept title, text, durability and pinned');
      }
      if (Object.values(patch).every(value => value === undefined)) {
        throw new TypeError('Memory update carries no fields');
      }
      return call('memory_workbench_update_entry', { ...contextFields(context), id, patch }, isEntry, {
        idempotent: false,
      });
    },
    forgetEntry(options) {
      const request = { ...contextFields(options), id: options.id };
      return call('memory_workbench_forget_entry', request, isBoolean, { idempotent: false });
    },
    async consolidate(options) {
      const request = { ...contextFields(options), scope: requireScope(options.scope) };
      return call('memory_workbench_consolidate', request, isConsolidation, {
        timeoutTier: 'heavy', idempotent: false,
      });
    },
    onUpdated(listener) {
      const invalidate = () => listener();
      // Current flint-daemon emits memory://updated; also accept the Memory 2.0 notification.
      const offDaemon = events.listen('memory://updated', invalidate);
      try {
        const offAlias = events.listen('flint-memory2://updated', invalidate);
        return () => {
          try { offAlias(); } finally { offDaemon(); }
        };
      } catch (error) {
        offDaemon();
        throw error;
      }
    },
  };
}

export const memoryApi = createMemoryApi();
