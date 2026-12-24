import { api } from './ApiClient';
import { createTauriCommandError } from '../errors/TauriCommandError';
import type { ImageContextData } from './ImageContextTypes';

import type { MiniAppChrome as SparkChrome, MiniAppChromeAction as SparkChromeAction } from '../../../../../shared/miniapp-chrome/titlebar';
export type { SparkChrome, SparkChromeAction };

// ─── Types ────────────────────────────────────────────────────────────────────

export interface EsmDep {
  name: string;
  version?: string;
  url?: string;
}

export interface NpmDep {
  name: string;
  version: string;
}

export interface SparkSource {
  html: string;
  css: string;
  ui_js: string;
  esm_dependencies: EsmDep[];
  worker_js: string;
  npm_dependencies: NpmDep[];
}

export interface SparkPermissions {
  fs?: { read?: string[]; write?: string[] };
  shell?: { allow?: string[] };
  net?: { allow?: string[] };
  node?: { enabled?: boolean; max_memory_mb?: number; timeout_ms?: number };
  ai?: {
    enabled?: boolean;
    allowed_models?: string[];
    max_tokens_per_request?: number;
    rate_limit_per_minute?: number;
  };
  agent?: {
    enabled?: boolean;
    rate_limit_per_minute?: number;
  };
  notifications?: { system?: boolean };
  host?: {
    dialog?: boolean;
    clipboard_read?: boolean;
    clipboard_write?: boolean;
    open_external?: boolean;
    reveal_in_folder?: boolean;
    deck_render?: boolean;
    chat_composer?: boolean;
    system_info?: boolean;
  };
  db?: boolean;
  'flint.items'?: boolean;
  'flint.workspace'?: boolean;
  schedule?: boolean;
}

// ─── AI Types ─────────────────────────────────────────────────────────────────

export interface AiCompleteOptions {
  systemPrompt?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
}

export interface AiCompleteResult {
  text: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface AiChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiChatOptions {
  systemPrompt?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
}

export interface AiChatStartedResult {
  streamId: string;
}

export interface AiModelInfo {
  id: string;
  name: string;
  modelName: string;
  provider: string;
  isDefault: boolean;
}

// ─── Agent bridge types ───────────────────────────────────────────────────────

export interface AgentContextFile {
  name: string;
  content: string;
}

export interface AgentRunOptions {
  imageContexts?: ImageContextData[];
  runId?: string;
  sessionName?: string;
  displayText?: string;
  enableTools?: boolean;
  sessionId?: string;
  appDataWorkspace?: string;
  model?: string;
  contextFiles?: AgentContextFile[];
}

export interface AgentRunStartedResult {
  sessionId: string;
  turnId: string;
  actionRunId: string;
  status: string;
}

export interface AgentEnsureSessionOptions {
  sessionId?: string;
  sessionName?: string;
  appDataWorkspace: string;
  enableTools?: boolean;
  model?: string;
}

export interface AgentEnsureSessionResult {
  sessionId: string;
  workspaceId?: string;
  workspacePath: string;
  created: boolean;
}

export interface AgentTurnTextResult {
  text: string;
}

export interface AgentCancelStaleRunsResult {
  cancelledRuns: number;
}

export interface AgentLoadSessionHistoryResult {
  found: boolean;
  turns: import('@/shared/types/session-history').DialogTurnData[];
  authoritativeEmpty: boolean;
}

export interface SparkRuntimeState {
  source_revision: string;
  content_hash: string;
  deps_revision: string;
  deps_dirty: boolean;
  worker_restart_required: boolean;
  ui_recompile_required: boolean;
}

export type SparkRuntimeProfile = 'compatibility' | 'market_strict';

export interface SparkLocaleStrings {
  name?: string;
  description?: string;
  tags?: string[];
}

export interface SparkI18n {
  locales: Record<string, SparkLocaleStrings>;
}

export type SparkSurfaceKind =
  | 'stage'
  | 'tile'
  | 'pip'
  | 'island'
  | 'sidebar_widget'
  | 'command';

export interface SparkCommandSpec {
  id: string;
  title: string;
  description?: string;
  action: string;
  surface?: SparkSurfaceKind;
  keywords?: string[];
}

export interface SparkAgentToolSpec {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export interface SparkSurfaceManifest {
  surfaces?: SparkSurfaceKind[];
  commands?: SparkCommandSpec[];
  agent_tools?: SparkAgentToolSpec[];
  background_audio?: boolean;
  media_webview?: boolean;
  media_domains?: string[];
}

export type SparkScheduleTrigger =
  | { kind: 'interval'; every_secs: number }
  | { kind: 'cron'; expr: string; timezone?: string };

export interface SparkScheduleJob {
  id: string;
  sparkId: string;
  name: string;
  trigger: SparkScheduleTrigger;
  method: string;
  params?: Record<string, unknown>;
  status: 'active' | 'paused';
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  nextRunAt?: number;
  runCount: number;
  consecutiveFailures: number;
  lastError?: string;
  lastResultSummary?: unknown;
}

export interface SparkMeta {
  chrome?: SparkChrome;
  id: string;
  name: string;
  description: string;
  icon: string;
  category: string;
  tags: string[];
  version: number;
  created_at: number;
  updated_at: number;
  permissions: SparkPermissions;
  runtime?: SparkRuntimeState;
  runtime_profile?: SparkRuntimeProfile;
  i18n?: SparkI18n;
  display_name?: string;
  spark_surfaces?: SparkSurfaceManifest;
}

export interface Spark extends SparkMeta {
  source: SparkSource;
  compiled_html: string;
  ai_context?: {
    original_prompt: string;
    conversation_id?: string;
    iteration_history: string[];
  };
}

export interface CreateSparkRequest {
  chrome?: SparkChrome;
  name: string;
  description: string;
  icon?: string;
  category?: string;
  tags?: string[];
  source: SparkSource;
  permissions?: SparkPermissions;
  ai_context?: { original_prompt: string };
  spark_surfaces?: SparkSurfaceManifest;
}

export interface UpdateSparkRequest {
  chrome?: SparkChrome;
  name?: string;
  description?: string;
  icon?: string;
  category?: string;
  tags?: string[];
  source?: SparkSource;
  permissions?: SparkPermissions;
  spark_surfaces?: SparkSurfaceManifest | null;
}

export interface RuntimeStatus {
  available: boolean;
  kind?: string;
  version?: string;
  path?: string;
}

export interface InstallResult {
  success: boolean;
  stdout: string;
  stderr: string;
}

export interface RecompileResult {
  success: boolean;
  warnings?: string[];
}

export interface SparkDraft {
  appId: string;
  draftId: string;
  sourceVersion: number;
  status: string;
  createdAt: number;
  updatedAt: number;
  draftRoot: string;
  app: Spark;
}

export interface SparkPermissionDiff {
  high_risk: boolean;
  added: string[];
  expanded: string[];
  removed: string[];
}

export interface SparkCustomizationMetadata {
  origin: {
    kind: 'builtin' | 'imported' | 'user_created' | 'market';
    builtin_id?: string;
    builtin_version?: number;
    market?: {
      listingId: string;
      releaseId: string;
      releaseNumber: number;
      packageSha256: string;
    };
  };
  local_override: boolean;
  last_applied_draft_id?: string;
  available_builtin_update?: {
    builtin_version: number;
    source_hash: string;
    detected_at: number;
  };
  declined_builtin_updates?: Array<{
    builtin_version: number;
    source_hash: string;
    declined_at: number;
    local_app_version?: number | null;
    local_app_updated_at?: number | null;
    last_applied_draft_id?: string | null;
  }>;
  updated_at: number;
}

function normalizeSpark(raw: Spark & { compiledHtml?: string }): Spark {
  const compiledHtml = raw.compiled_html ?? raw.compiledHtml ?? '';
  return {
    ...raw,
    compiled_html: compiledHtml,
  };
}

export class SparkAPI {
  async listSparks(): Promise<SparkMeta[]> {
    try {
      return await api.invoke('flint_spark_list', {});
    } catch (error) {
      throw createTauriCommandError('flint_spark_list', error);
    }
  }

  async getSpark(sparkId: string, appearanceMode?: string, workspacePath?: string): Promise<Spark> {
    try {
      const raw = await api.invoke<Spark & { compiledHtml?: string }>('flint_spark_get', {
        request: { sparkId, appearanceMode: appearanceMode ?? undefined, workspacePath },
      });
      return normalizeSpark(raw);
    } catch (error) {
      throw createTauriCommandError('flint_spark_get', error, { sparkId, workspacePath });
    }
  }

  async createSpark(req: CreateSparkRequest, workspacePath?: string): Promise<Spark> {
    try {
      return await api.invoke('flint_spark_create', { request: { ...req, workspacePath } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_create', error, { workspacePath });
    }
  }

  async updateSpark(sparkId: string, req: UpdateSparkRequest, workspacePath?: string): Promise<Spark> {
    try {
      return await api.invoke('flint_spark_update', {
        request: { ...req, sparkId, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_update', error, { sparkId, workspacePath });
    }
  }

  async renameSpark(sparkId: string, displayName: string | null): Promise<SparkMeta> {
    try {
      return await api.invoke('flint_spark_manage', {
        request: { op: 'rename', sparkId, displayName },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId });
    }
  }

  async setSparkIcon(sparkId: string, icon: string): Promise<SparkMeta> {
    const trimmed = icon.trim();
    try {
      return await api.invoke('flint_spark_manage', {
        request: { op: 'setIcon', sparkId, icon: trimmed },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId });
    }
  }

  async deleteSpark(sparkId: string): Promise<void> {
    try {
      await api.invoke('flint_spark_delete', { request: { sparkId } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_delete', error, { sparkId });
    }
  }

  async getSparkVersions(sparkId: string): Promise<number[]> {
    try {
      return await api.invoke('flint_spark_manage', { request: { op: 'versions', sparkId } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId });
    }
  }

  async rollbackSpark(sparkId: string, version: number): Promise<Spark> {
    try {
      return await api.invoke('flint_spark_manage', {
        request: { op: 'rollback', sparkId, version },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId, version });
    }
  }

  async getStorage(sparkId: string, key: string): Promise<unknown> {
    try {
      return await api.invoke('flint_spark_storage', {
        request: { op: 'get', sparkId, key },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_storage', error, { sparkId, key });
    }
  }

  async setStorage(sparkId: string, key: string, value: unknown): Promise<void> {
    try {
      await api.invoke('flint_spark_storage', {
        request: { op: 'set', sparkId, key, value },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_storage', error, { sparkId, key });
    }
  }

  async grantWorkspace(sparkId: string): Promise<void> {
    try {
      await api.invoke('flint_spark_manage', { request: { op: 'grantWorkspace', sparkId } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId });
    }
  }

  async grantPath(sparkId: string, path: string): Promise<void> {
    try {
      await api.invoke('flint_spark_manage', { request: { op: 'grantPath', sparkId, path } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId, path });
    }
  }

  async runtimeStatus(): Promise<RuntimeStatus> {
    try {
      return await api.invoke('flint_spark_manage', { request: { op: 'runtimeStatus' } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error);
    }
  }

  async workerCall(
    sparkId: string,
    method: string,
    params: Record<string, unknown>,
    workspacePath?: string,
  ): Promise<unknown> {
    try {
      return await api.invoke('flint_spark_worker', {
        request: { op: 'call', sparkId, method, params, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_worker', error, { sparkId, method, workspacePath });
    }
  }

  async hostCall(
    sparkId: string,
    method: string,
    params: Record<string, unknown>,
    workspacePath?: string,
  ): Promise<unknown> {
    try {
      return await api.invoke('flint_spark_worker', {
        request: { op: 'hostCall', sparkId, method, params, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_worker', error, { sparkId, method, workspacePath });
    }
  }

  async workerStop(sparkId: string): Promise<void> {
    try {
      await api.invoke('flint_spark_worker', { request: { op: 'stop', sparkId } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_worker', error, { sparkId });
    }
  }

  async workerListRunning(): Promise<string[]> {
    try {
      return await api.invoke('flint_spark_worker', { request: { op: 'listRunning' } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_worker', error);
    }
  }

  async installDeps(sparkId: string): Promise<InstallResult> {
    try {
      return await api.invoke('flint_spark_manage', {
        request: { op: 'installDeps', sparkId },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId });
    }
  }

  async recompile(sparkId: string, appearanceMode?: string, workspacePath?: string): Promise<RecompileResult> {
    try {
      return await api.invoke('flint_spark_manage', {
        request: { op: 'recompile', sparkId, appearanceMode: appearanceMode ?? undefined, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId, workspacePath });
    }
  }

  async importFromPath(path: string, workspacePath?: string): Promise<Spark> {
    try {
      return await api.invoke('flint_spark_manage', {
        request: { op: 'importFromPath', path, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { path, workspacePath });
    }
  }

  async syncFromFs(sparkId: string, appearanceMode?: string, workspacePath?: string): Promise<Spark> {
    try {
      return await api.invoke('flint_spark_manage', {
        request: { op: 'syncFromFs', sparkId, appearanceMode: appearanceMode ?? undefined, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId, workspacePath });
    }
  }

  // ─── Draft commands ─────────────────────────────────────────────────────────

  async createDraft(sparkId: string, appearanceMode?: string, workspacePath?: string): Promise<SparkDraft> {
    try {
      return await api.invoke('flint_spark_draft', {
        request: { op: 'create', sparkId, appearanceMode: appearanceMode ?? undefined, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_draft', error, { sparkId, workspacePath });
    }
  }

  async getDraft(sparkId: string, draftId: string): Promise<SparkDraft> {
    try {
      return await api.invoke('flint_spark_draft', {
        request: { op: 'get', sparkId, draftId },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_draft', error, { sparkId, draftId });
    }
  }

  async syncDraftFromFs(
    sparkId: string,
    draftId: string,
    appearanceMode?: string,
    workspacePath?: string,
  ): Promise<SparkDraft> {
    try {
      return await api.invoke('flint_spark_draft', {
        request: { op: 'syncFromFs', sparkId, draftId, appearanceMode: appearanceMode ?? undefined, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_draft', error, { sparkId, draftId, workspacePath });
    }
  }

  async setDraftPermissions(
    sparkId: string,
    draftId: string,
    permissions: SparkPermissions,
    appearanceMode?: string,
    workspacePath?: string,
  ): Promise<SparkDraft> {
    try {
      return await api.invoke('flint_spark_draft', {
        request: {
          op: 'setPermissions',
          sparkId,
          draftId,
          permissions,
          appearanceMode: appearanceMode ?? undefined,
          workspacePath,
        },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_draft', error, { sparkId, draftId, workspacePath });
    }
  }

  async permissionDiffForDraft(sparkId: string, draftId: string): Promise<SparkPermissionDiff> {
    try {
      return await api.invoke('flint_spark_draft', {
        request: { op: 'permissionDiff', sparkId, draftId },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_draft', error, { sparkId, draftId });
    }
  }

  async applyDraft(
    sparkId: string,
    draftId: string,
    appearanceMode?: string,
    workspacePath?: string,
  ): Promise<Spark> {
    try {
      return await api.invoke('flint_spark_draft', {
        request: { op: 'apply', sparkId, draftId, appearanceMode: appearanceMode ?? undefined, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_draft', error, { sparkId, draftId, workspacePath });
    }
  }

  async discardDraft(sparkId: string, draftId: string): Promise<void> {
    try {
      await api.invoke('flint_spark_draft', {
        request: { op: 'discard', sparkId, draftId },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_draft', error, { sparkId, draftId });
    }
  }

  async getDraftStorage(sparkId: string, draftId: string, key: string): Promise<unknown> {
    try {
      return await api.invoke('flint_spark_storage', {
        request: { op: 'draftGet', sparkId, draftId, key },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_storage', error, { sparkId, draftId, key });
    }
  }

  async setDraftStorage(sparkId: string, draftId: string, key: string, value: unknown): Promise<void> {
    try {
      await api.invoke('flint_spark_storage', {
        request: { op: 'draftSet', sparkId, draftId, key, value },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_storage', error, { sparkId, draftId, key });
    }
  }

  async draftWorkerCall(
    sparkId: string,
    draftId: string,
    method: string,
    params: Record<string, unknown>,
    workspacePath?: string,
  ): Promise<unknown> {
    try {
      return await api.invoke('flint_spark_worker', {
        request: { op: 'draftCall', sparkId, draftId, method, params, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_worker', error, { sparkId, draftId, method, workspacePath });
    }
  }

  async draftHostCall(
    sparkId: string,
    draftId: string,
    method: string,
    params: Record<string, unknown>,
    workspacePath?: string,
  ): Promise<unknown> {
    try {
      return await api.invoke('flint_spark_worker', {
        request: { op: 'draftHostCall', sparkId, draftId, method, params, workspacePath },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_worker', error, { sparkId, draftId, method, workspacePath });
    }
  }

  async draftWorkerStop(sparkId: string, draftId: string): Promise<void> {
    try {
      await api.invoke('flint_spark_worker', {
        request: { op: 'draftStop', sparkId, draftId },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_worker', error, { sparkId, draftId });
    }
  }

  async getCustomizationMetadata(sparkId: string): Promise<SparkCustomizationMetadata | null> {
    try {
      return await api.invoke('flint_spark_manage', {
        request: { op: 'customizationMetadata', sparkId },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId });
    }
  }

  async declineBuiltinUpdate(
    sparkId: string,
    builtinVersion: number,
    sourceHash: string,
  ): Promise<SparkCustomizationMetadata | null> {
    try {
      return await api.invoke('flint_spark_manage', {
        request: { op: 'declineBuiltinUpdate', sparkId, builtinVersion, sourceHash },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_manage', error, { sparkId, builtinVersion });
    }
  }

  // ─── AI commands ────────────────────────────────────────────────────────────

  async aiComplete(sparkId: string, prompt: string, options?: AiCompleteOptions): Promise<AiCompleteResult> {
    try {
      return await api.invoke('flint_spark_ai', {
        request: {
          op: 'complete',
          sparkId,
          prompt,
          systemPrompt: options?.systemPrompt,
          model: options?.model,
          maxTokens: options?.maxTokens,
          temperature: options?.temperature,
        },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_ai', error, { sparkId });
    }
  }

  async aiChat(
    sparkId: string,
    messages: AiChatMessage[],
    streamId: string,
    options?: AiChatOptions,
  ): Promise<AiChatStartedResult> {
    try {
      return await api.invoke('flint_spark_ai', {
        request: {
          op: 'chat',
          sparkId,
          messages,
          streamId,
          systemPrompt: options?.systemPrompt,
          model: options?.model,
          maxTokens: options?.maxTokens,
          temperature: options?.temperature,
        },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_ai', error, { sparkId, streamId });
    }
  }

  async aiCancel(sparkId: string, streamId: string): Promise<void> {
    try {
      await api.invoke('flint_spark_ai', {
        request: { op: 'cancel', sparkId, streamId },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_ai', error, { sparkId, streamId });
    }
  }

  async aiListModels(sparkId: string): Promise<AiModelInfo[]> {
    try {
      return await api.invoke('flint_spark_ai', {
        request: { op: 'listModels', sparkId },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_ai', error, { sparkId });
    }
  }

  // ─── Agent bridge commands ──────────────────────────────────────────────────

  async agentEnsureSession(
    appId: string,
    options: AgentEnsureSessionOptions,
  ): Promise<AgentEnsureSessionResult> {
    try {
      return await api.invoke('flint_spark_agent_ensure_session', {
        request: {
          appId,
          sessionId: options.sessionId,
          sessionName: options.sessionName,
          appDataWorkspace: options.appDataWorkspace,
          enableTools: options.enableTools,
          model: options.model,
        },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_agent_ensure_session', error, { appId });
    }
  }

  async agentRun(
    appId: string,
    prompt: string,
    workspacePath?: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunStartedResult> {
    try {
      return await api.invoke('flint_spark_agent_run', {
        request: {
          appId,
          prompt,
          runId: options?.runId,
          sessionName: options?.sessionName,
          displayText: options?.displayText,
          workspacePath,
          enableTools: options?.enableTools,
          sessionId: options?.sessionId,
          appDataWorkspace: options?.appDataWorkspace,
          model: options?.model,
          contextFiles: options?.contextFiles,
          imageContexts: options?.imageContexts,
        },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_agent_run', error, { appId });
    }
  }

  async agentCancel(appId: string, sessionId: string, turnId: string): Promise<void> {
    try {
      await api.invoke('flint_spark_agent_cancel', { request: { appId, sessionId, turnId } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_agent_cancel', error, { appId, sessionId, turnId });
    }
  }

  async agentTurnText(appId: string, sessionId: string, turnId: string): Promise<AgentTurnTextResult> {
    try {
      return await api.invoke('flint_spark_agent_turn_text', { request: { appId, sessionId, turnId } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_agent_turn_text', error, { appId, sessionId, turnId });
    }
  }

  async agentCancelStaleRuns(appId: string): Promise<AgentCancelStaleRunsResult> {
    try {
      return await api.invoke('flint_spark_agent_cancel_stale_runs', { request: { appId } });
    } catch (error) {
      throw createTauriCommandError('flint_spark_agent_cancel_stale_runs', error, { appId });
    }
  }

  async agentLoadSessionHistory(
    appId: string,
    sessionId: string,
    options?: { limit?: number },
  ): Promise<AgentLoadSessionHistoryResult> {
    try {
      return await api.invoke('flint_spark_agent_load_session_history', {
        request: {
          appId,
          sessionId,
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_agent_load_session_history', error, {
        appId,
        sessionId,
      });
    }
  }

  async renderSlidePage(
    sparkId: string,
    options: { html: string; format: string; width?: number; height?: number },
  ): Promise<string> {
    try {
      return await api.invoke('flint_spark_render_slide_page', {
        request: {
          html: options.html,
          format: options.format,
          width: options.width,
          height: options.height,
        },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_render_slide_page', error, { sparkId });
    }
  }

  async busCall<T = unknown>(
    sparkId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    try {
      return await api.invoke('flint_spark_bus_call', {
        request: { sparkId, method, params },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_bus_call', error, { sparkId, method });
    }
  }

  async listSchedules(sparkId: string): Promise<{ jobs: SparkScheduleJob[] }> {
    try {
      return await api.invoke('flint_spark_schedule_list', {
        request: { sparkId },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_schedule_list', error, { sparkId });
    }
  }

  async cancelSchedule(
    sparkId: string,
    jobId?: string,
    all?: boolean,
  ): Promise<{ cancelled: boolean | number; jobId?: string }> {
    try {
      return await api.invoke('flint_spark_schedule_cancel', {
        request: { sparkId, jobId, all },
      });
    } catch (error) {
      throw createTauriCommandError('flint_spark_schedule_cancel', error, { sparkId, jobId, all });
    }
  }

  // Convenience method aliases for smooth internal transitions
  listMiniApps = this.listSparks;
  getMiniApp = this.getSpark;
  createMiniApp = this.createSpark;
  updateMiniApp = this.updateSpark;
  renameMiniApp = this.renameSpark;
  setMiniAppIcon = this.setSparkIcon;
  deleteMiniApp = this.deleteSpark;
  getMiniAppVersions = this.getSparkVersions;
  rollbackMiniApp = this.rollbackSpark;
}

export const sparkAPI = new SparkAPI();
