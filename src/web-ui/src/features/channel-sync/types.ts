/**
 * Shared vocabulary for unified channel sync.
 *
 * The wire contract is owned by the M12 host:
 *   flint_channel_sync_list_targets
 *   flint_channel_sync_fetch_models
 *   flint_channel_sync_test_connection
 *   flint_channel_sync_preview
 *   flint_channel_sync_apply
 *
 * Pure generators and validators in `channelSyncAdapters.ts` must remain
 * platform-agnostic so the same plan is reproducible on the host.
 */

export const CHANNEL_PROTOCOLS = [
  'openai-compatible',
  'anthropic-compatible',
  'deepseek',
  'gemini',
] as const;

export type ChannelProtocol = (typeof CHANNEL_PROTOCOLS)[number];

export const SYNC_TARGET_IDS = ['flint', 'omp', 'codex', 'opencode', 'claude-code'] as const;

export type SyncTargetId = (typeof SYNC_TARGET_IDS)[number];

export type SyncTargetFormat = 'yaml' | 'toml' | 'json' | 'flint-config';

export type SyncTargetStrategy = 'file-merge' | 'flint-config';

export interface ChannelDraft {
  /** Stable provider id used in generated configs. Derived from the name when empty. */
  id: string;
  name: string;
  protocol: ChannelProtocol;
  baseUrl: string;
  apiKey: string;
}

export interface RemoteModelInfo {
  id: string;
  displayName?: string;
  ownedBy?: string;
  contextWindow?: number;
}

export interface SyncTargetDefinition {
  id: SyncTargetId;
  /** Absolute path is returned by the host; the fallback uses `~` notation. */
  filePath: string | null;
  format: SyncTargetFormat;
  strategy: SyncTargetStrategy;
  /** Human-facing note code resolved by the panel. */
  note?: 'flint-managed' | 'claude-isolated' | 'codex-env-key';
}

export interface SyncTargetSnapshot {
  targetId: SyncTargetId;
  /** Current file content. `null` means the file does not exist yet. */
  existingContent: string | null;
}

export type SyncTargetAvailability =
  | 'ready'
  | 'missing-parent'
  | 'unreadable'
  | 'unsupported'
  | 'host-unavailable';

export interface SyncTargetStatus {
  id: SyncTargetId;
  filePath: string | null;
  format: SyncTargetFormat;
  available: boolean;
  availability: SyncTargetAvailability;
  detail?: string;
}

export interface SyncTargetPlan {
  targetId: SyncTargetId;
  filePath: string | null;
  format: SyncTargetFormat;
  strategy: SyncTargetStrategy;
  changed: boolean;
  before: string;
  after: string;
  diff: string;
  warnings: ConfigWarningCode[];
  /** Machine-readable summary, localized by the panel. */
  addedModels: number;
  replacedProvider: boolean;
}

export interface SyncPlan {
  channelId: string;
  protocol: ChannelProtocol;
  models: RemoteModelInfo[];
  targets: SyncTargetPlan[];
  errors: SyncTargetPlanError[];
}

export interface SyncTargetPlanError {
  targetId: SyncTargetId;
  code: ConfigPatchErrorCode;
  message: string;
}

export interface ChannelDraftErrors {
  name?: boolean;
  protocol?: boolean;
  baseUrl?: boolean;
  apiKey?: boolean;
  models?: boolean;
  targets?: boolean;
}

export type ConfigPatchErrorCode =
  | 'yaml_parse_failed'
  | 'json_parse_failed'
  | 'toml_parse_failed'
  | 'invalid_channel'
  | 'unsupported_protocol'
  | 'invalid_target';

export type ConfigWarningCode =
  | 'protocol_needs_openai_bridge'
  | 'codex_env_key_required'
  | 'claude_profile_uses_config_dir';

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  status?: number;
  errorCode?: string;
  message?: string;
}

export interface PreviewTargetResult {
  targetId: SyncTargetId;
  filePath: string | null;
  format: SyncTargetFormat;
  changed: boolean;
  backupPath?: string;
  redactedBefore: string;
  redactedAfter: string;
  warnings?: ConfigWarningCode[];
}

export interface ApplyTargetResult {
  targetId: SyncTargetId;
  filePath: string | null;
  backupPath?: string;
}

export interface ApplyPartialFailure {
  targetId: SyncTargetId;
  errorCode: ConfigPatchErrorCode | string;
  message: string;
}

export type ChannelSyncUnavailableReason = 'backend_pending' | 'desktop_only';

export type ChannelSyncResult<T> =
  | { status: 'ok'; data: T }
  | { status: ChannelSyncUnavailableReason; message: string; fallback?: T }
  | { status: 'error'; code?: string; message: string };
