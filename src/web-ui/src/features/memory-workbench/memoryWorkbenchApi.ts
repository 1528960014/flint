import { api } from '@/infrastructure/api/service-api/ApiClient';
import type {
  MemoryCloudEmbeddingConfig,
  MemoryCloudEmbeddingTestRequest,
  MemoryCloudEmbeddingTestResult,
  MemoryCloudEmbeddingWriteConfig,
  MemoryConsolidationDiff,
  MemoryConsolidationFileStatus,
  MemoryEntry,
  MemoryEntryPatch,
  MemoryListOptions,
  MemoryRememberInput,
  MemoryRollbackResult,
  MemoryScopeDescriptor,
  MemoryScopeId,
  MemorySearchHit,
  MemorySearchOptions,
  MemoryWorkbenchSnapshot,
} from './types';

export const MEMORY_WORKBENCH_COMMANDS = {
  search: 'memory_workbench_search',
  remember: 'memory_workbench_remember',
  consolidate: 'memory_workbench_consolidate',
  list: 'memory_workbench_list',
  update: 'memory_workbench_update_entry',
  forget: 'memory_workbench_forget_entry',
  consolidationDiff: 'memory_workbench_consolidation_diff',
  rollbackConsolidation: 'memory_workbench_rollback_consolidation',
  getCloudEmbeddingConfig: 'memory_cloud_embedding_get_config',
  setCloudEmbeddingConfig: 'memory_cloud_embedding_set_config',
  testCloudEmbedding: 'memory_cloud_embedding_test',
  reindex: 'memory_workbench_reindex',
} as const;

export const DEFAULT_CLOUD_EMBEDDING_CONFIG: MemoryCloudEmbeddingConfig = {
  enabled: false,
  endpoint: '',
  model: '',
  hasApiKey: false,
};

export const CLOUD_EMBEDDING_TEST_TIMEOUT_MS = 10000;

export class MemoryWorkbenchUnavailableError extends Error {
  readonly command: string;

  constructor(command: string, cause?: unknown) {
    super(`Memory command is not available: ${command}`);
    this.name = 'MemoryWorkbenchUnavailableError';
    this.command = command;
    (this as Error & { cause?: unknown }).cause = cause;
  }
}

export class CloudEmbeddingTestTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Cloud embedding test timed out after ${timeoutMs} ms`);
    this.name = 'CloudEmbeddingTestTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export type MemoryWorkbenchInvoke = <T>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export interface MemoryWorkbenchApi {
  listMemories(options?: MemoryListOptions): Promise<MemoryWorkbenchSnapshot>;
  searchMemories(options: MemorySearchOptions): Promise<MemorySearchHit[]>;
  rememberMemory(input: MemoryRememberInput): Promise<MemoryEntry>;
  consolidateMemories(scope: MemoryScopeId): Promise<{ changed: boolean; summary: string }>;
  updateMemory(id: string, patch: MemoryEntryPatch): Promise<MemoryEntry>;
  forgetMemory(id: string): Promise<void>;
  getConsolidationDiff(): Promise<MemoryConsolidationDiff | null>;
  rollbackConsolidation(commitId: string): Promise<MemoryRollbackResult>;
  getCloudEmbeddingConfig(): Promise<MemoryCloudEmbeddingConfig>;
  setCloudEmbeddingConfig(
    config: MemoryCloudEmbeddingWriteConfig,
  ): Promise<MemoryCloudEmbeddingConfig>;
  testCloudEmbedding(
    request: MemoryCloudEmbeddingTestRequest,
    options?: { timeoutMs?: number },
  ): Promise<MemoryCloudEmbeddingTestResult>;
  reindexMemories?(): Promise<{ indexedCount: number }>;
}

function errorText(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    for (const key of ['message', 'detail', 'error', 'code']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) {
        return value;
      }
    }
    try {
      return JSON.stringify(error);
    } catch {
      return '';
    }
  }
  return error === undefined || error === null ? '' : String(error);
}

const UNAVAILABLE_PATTERNS = [
  /command .* not found/i,
  /command .* does not exist/i,
  /command .* not registered/i,
  /command .* not (?:available|supported)/i,
  /unknown command/i,
  /no such command/i,
  /missing command/i,
  /unsupported command/i,
  /not implemented/i,
  /command_not_found/i,
];

export function isMemoryCommandUnavailable(error: unknown): boolean {
  if (error instanceof MemoryWorkbenchUnavailableError) {
    return true;
  }
  const text = errorText(error);
  if (!text) {
    return false;
  }
  return UNAVAILABLE_PATTERNS.some(pattern => pattern.test(text));
}

async function runCommand<T>(
  command: string,
  invoke: MemoryWorkbenchInvoke,
  args: Record<string, unknown>,
): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    if (isMemoryCommandUnavailable(error)) {
      throw error instanceof MemoryWorkbenchUnavailableError
        ? error
        : new MemoryWorkbenchUnavailableError(command, error);
    }
    throw error;
  }
}

function normalizeScope(value: unknown): MemoryScopeId {
  return value === 'project' || value === 'assistant' ? value : 'global';
}

function normalizeDurability(value: unknown): MemoryEntry['durability'] {
  return value === 'episodic' ? 'episodic' : 'evergreen';
}

function normalizeEntry(raw: unknown): MemoryEntry | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.id.trim()) {
    return null;
  }
  const tags = Array.isArray(record.tags)
    ? record.tags.filter((tag): tag is string => typeof tag === 'string')
    : [];
  return {
    id: record.id,
    scope: normalizeScope(record.scope),
    title: typeof record.title === 'string' ? record.title : '',
    text: typeof record.text === 'string' ? record.text : '',
    durability: normalizeDurability(record.durability),
    pinned: record.pinned === true,
    tags,
    source: typeof record.source === 'string' ? record.source : undefined,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    supersededBy:
      typeof record.supersededBy === 'string' && record.supersededBy
        ? record.supersededBy
        : null,
    supersededAt:
      typeof record.supersededAt === 'string' && record.supersededAt
        ? record.supersededAt
        : null,
  };
}

function normalizeSnapshot(raw: unknown): MemoryWorkbenchSnapshot {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const entries = Array.isArray(record.entries)
    ? record.entries
        .map(normalizeEntry)
        .filter((entry): entry is MemoryEntry => entry !== null)
    : [];
  const scopes = Array.isArray(record.scopes)
    ? record.scopes
        .filter((scope): scope is Record<string, unknown> => Boolean(scope) && typeof scope === 'object')
        .map((scope): MemoryScopeDescriptor => {
          const id = normalizeScope(scope.id);
          const scoped = entries.filter(entry => entry.scope === id);
          return {
            id,
            entryCount:
              typeof scope.entryCount === 'number' ? scope.entryCount : scoped.length,
            evergreenCount:
              typeof scope.evergreenCount === 'number'
                ? scope.evergreenCount
                : scoped.filter(entry => entry.durability === 'evergreen').length,
            episodicCount:
              typeof scope.episodicCount === 'number'
                ? scope.episodicCount
                : scoped.filter(entry => entry.durability === 'episodic').length,
            path: typeof scope.path === 'string' ? scope.path : undefined,
          };
        })
    : [];
  return {
    entries,
    scopes,
    generatedAt: typeof record.generatedAt === 'string' ? record.generatedAt : '',
  };
}

function normalizeCloudEmbeddingConfig(raw: unknown): MemoryCloudEmbeddingConfig {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    enabled: record.enabled === true,
    endpoint: typeof record.endpoint === 'string' ? record.endpoint : '',
    model: typeof record.model === 'string' ? record.model : '',
    hasApiKey: record.hasApiKey === true,
    apiKeyMasked:
      typeof record.apiKeyMasked === 'string' ? record.apiKeyMasked : undefined,
  };
}

function normalizeDiffStatus(value: unknown): MemoryConsolidationFileStatus {
  return value === 'added' || value === 'removed' ? value : 'modified';
}

function normalizeDiff(raw: unknown): MemoryConsolidationDiff | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.commitId !== 'string' || !record.commitId) {
    return null;
  }
  const files = Array.isArray(record.files)
    ? record.files
        .filter((file): file is Record<string, unknown> => Boolean(file) && typeof file === 'object')
        .map(file => ({
          path: typeof file.path === 'string' ? file.path : '',
          status: normalizeDiffStatus(file.status),
          diff: typeof file.diff === 'string' ? file.diff : '',
        }))
    : [];
  return {
    commitId: record.commitId,
    committedAt: typeof record.committedAt === 'string' ? record.committedAt : '',
    summary: typeof record.summary === 'string' ? record.summary : '',
    files,
  };
}

function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  // The web target is ES2020, whose lib does not expose Promise.withResolvers.
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new CloudEmbeddingTestTimeoutError(timeoutMs));
    }, timeoutMs);
    operation.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function createMemoryWorkbenchApi(
  invoke: MemoryWorkbenchInvoke = (command, args) => api.invoke(command, args),
): MemoryWorkbenchApi {
  return {
    async listMemories(options = {}) {
      const request: Record<string, unknown> = {};
      if (options.scope && options.scope !== 'all') {
        request.scope = options.scope;
      }
      if (typeof options.includeSuperseded === 'boolean') {
        request.includeSuperseded = options.includeSuperseded;
      }
      const response = await runCommand<unknown>(
        MEMORY_WORKBENCH_COMMANDS.list,
        invoke,
        { request },
      );
      return normalizeSnapshot(response);
    },
    async searchMemories(options) {
      const { hits } = await runCommand<{ hits: Array<Omit<MemorySearchHit, 'entry'> & { entry: unknown }> }>(
        MEMORY_WORKBENCH_COMMANDS.search, invoke, { request: { ...options, trackAccess: false } },
      );
      return hits.flatMap(hit => {
        const entry = normalizeEntry(hit.entry);
        return entry ? [{ ...hit, entry }] : [];
      });
    },

    async rememberMemory(request) {
      const response = await runCommand<unknown>(MEMORY_WORKBENCH_COMMANDS.remember, invoke, { request });
      const entry = normalizeEntry(response);
      if (!entry) throw new Error('Memory remember response did not contain a valid entry');
      return entry;
    },

    async consolidateMemories(scope) {
      return runCommand(MEMORY_WORKBENCH_COMMANDS.consolidate, invoke, { request: { scope } });
    },


    async updateMemory(id, patch) {
      const response = await runCommand<unknown>(
        MEMORY_WORKBENCH_COMMANDS.update,
        invoke,
        { request: { id, patch } },
      );
      const entry = normalizeEntry(response);
      if (!entry) {
        throw new Error('Memory update response did not contain a valid entry');
      }
      return entry;
    },

    async forgetMemory(id) {
      await runCommand<unknown>(
        MEMORY_WORKBENCH_COMMANDS.forget,
        invoke,
        { request: { id } },
      );
    },

    async getConsolidationDiff() {
      const response = await runCommand<unknown>(
        MEMORY_WORKBENCH_COMMANDS.consolidationDiff,
        invoke,
        { request: {} },
      );
      return normalizeDiff(response);
    },

    async rollbackConsolidation(commitId) {
      const response = await runCommand<unknown>(
        MEMORY_WORKBENCH_COMMANDS.rollbackConsolidation,
        invoke,
        { request: { commitId } },
      );
      const record =
        response && typeof response === 'object'
          ? (response as Record<string, unknown>)
          : {};
      return {
        commitId:
          typeof record.commitId === 'string' ? record.commitId : commitId,
        restoredFiles:
          typeof record.restoredFiles === 'number' ? record.restoredFiles : 0,
      };
    },

    async getCloudEmbeddingConfig() {
      const response = await runCommand<unknown>(
        MEMORY_WORKBENCH_COMMANDS.getCloudEmbeddingConfig,
        invoke,
        { request: {} },
      );
      return normalizeCloudEmbeddingConfig(response);
    },

    async setCloudEmbeddingConfig(config) {
      const response = await runCommand<unknown>(
        MEMORY_WORKBENCH_COMMANDS.setCloudEmbeddingConfig,
        invoke,
        { request: { config } },
      );
      return normalizeCloudEmbeddingConfig(response);
    },

    async testCloudEmbedding(request, options = {}) {
      const timeoutMs = options.timeoutMs ?? CLOUD_EMBEDDING_TEST_TIMEOUT_MS;
      const operation = runCommand<unknown>(
        MEMORY_WORKBENCH_COMMANDS.testCloudEmbedding,
        invoke,
        { request },
      ).then(response => {
        const record =
          response && typeof response === 'object'
            ? (response as Record<string, unknown>)
            : {};
        return {
          ok: record.ok !== false,
          latencyMs:
            typeof record.latencyMs === 'number' ? record.latencyMs : 0,
          model:
            typeof record.model === 'string' ? record.model : request.model,
          dimensions:
            typeof record.dimensions === 'number' ? record.dimensions : undefined,
        };
      });
      return withTimeout(operation, timeoutMs);
    },

    async reindexMemories() {
      const response = await runCommand<unknown>(
        MEMORY_WORKBENCH_COMMANDS.reindex,
        invoke,
        { request: {} },
      );
      const record =
        response && typeof response === 'object'
          ? (response as Record<string, unknown>)
          : {};
      return {
        indexedCount:
          typeof record.indexedCount === 'number' ? record.indexedCount : 0,
      };
    },
  };
}

export const memoryWorkbenchApi: MemoryWorkbenchApi = createMemoryWorkbenchApi();
