/**
 * Domain contracts and DTOs for Flint's 3-tier Super-Agent architecture:
 * - L2 Chief-of-Staff (pinned global assistant, hot-swappable engine, proactive patrol, unified approval inbox)
 * - L1 Peer Persistent Assistants (isolated private memory, smooth 1v1 <-> Lead escalation)
 * - L0 Stateless Subagent Workers (heterogeneous engine pool, isolated worktrees, ephemeral handoff)
 *
 * Mirrors `src/crates/assembly/core/src/flint_super_agent/types.rs`.
 */

export const DEFAULT_CHIEF_ID = 'flint-chief';
export const DEFAULT_CHIEF_NAME = 'Chief';
export const DEFAULT_CHIEF_ENGINE = 'Standard';

export const SUPER_AGENT_EVENTS = {
  updated: 'flint://super-agent-updated',
  chiefAlert: 'flint://chief-alert',
} as const;

export type AgentTier = 'chief' | 'assistant' | 'worker';

export type SessionReusePolicy = 'auto' | 'reuse' | 'new';

export interface AssistantSessionSummary {
  sessionId: string;
  title: string;
  assistantId: string;
  workspaceId: string;
  agentType: string;
  modelName: string;
  status: string;
  turnCount: number;
  messageCount: number;
  lastActiveAt: number;
  lastTurnStatus?: string | null;
}

export interface ListAssistantSessionsRequest {
  assistantId: string;
  query?: string;
  limit?: number;
  includeArchived?: boolean;
}

export interface ListAssistantSessionsResponse {
  assistantId: string;
  workspaceId: string;
  sessions: AssistantSessionSummary[];
}

export type MissionKind = 'solo' | 'squad';

export type MissionStatus =
  | 'planned'
  | 'running'
  | 'needs_approval'
  | 'interrupted'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type WorkerRunStatus =
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'ready_for_approval'
  | 'interrupted'
  | 'merged'
  | 'completed'
  | 'failed'
  | 'stopped';

export type HandoffOutcome = 'succeeded' | 'failed' | 'rejected';

export type ApprovalKind =
  | 'merge_worktree'
  | 'accept_readonly'
  | 'decision'
  | 'escalation'
  | 'recovery'
  | 'chief_proposal';

export type ApprovalStatus =
  | 'pending'
  | 'applying'
  | 'needs_review'
  | 'approved'
  | 'rejected'
  | 'conflict_returned'
  | 'superseded';

export type ApprovalDecision = 'approve' | 'reject';

export type ProactiveAlertKind =
  | 'cross_assistant_conflict'
  | 'stalled_worker'
  | 'stalled_bg_job'
  | 'batch_ready_for_approval'
  | 'interrupted_recovery'
  | 'cross_domain_suggestion';

export type ProactiveAlertStatus = 'active' | 'snoozed' | 'dismissed' | 'applied';

export type DigestTrack = 'structured_event' | 'session_cooldown';

export type DigestCategory =
  | 'mission_outcome'
  | 'user_preference'
  | 'decision'
  | 'cross_lead_clue'
  | 'conflict';

export type TimelineEntryStatus = 'active' | 'superseded' | 'archived';

export type ActiveThreadStatus = 'active' | 'conflict' | 'blocked' | 'resolved';

export type VectorProviderKind = 'cloud_open_ai' | 'local_ollama' | 'local_open_ai_compat';

export interface ChiefConfig {
  chiefId: string;
  displayName: string;
  /** Hot-swappable runtime engine (e.g. `Standard`, `acp:antigravity`, `acp:claude-code`, `acp:codex`, `acp:omp`). */
  engine: string;
  modelId?: string | null;
  proactiveEnabled: boolean;
  patrolCooldownSecs: number;
  stallThresholdSecs: number;
  maxConcurrentWriteWorkers: number;
  maxRetryRounds: number;
  updatedAt: string;
}

export interface ChiefConfigPatch {
  displayName?: string;
  engine?: string;
  modelId?: string;
  proactiveEnabled?: boolean;
  patrolCooldownSecs?: number;
  stallThresholdSecs?: number;
  maxConcurrentWriteWorkers?: number;
  maxRetryRounds?: number;
}

export interface SubagentTemplate {
  id: string;
  label: string;
  rolePrefix: string;
  engine: string;
  usesWorktree: boolean;
  readonly: boolean;
  description: string;
}

/** Optional dispatch overrides; an absent override inherits the host's choice. */
export interface ExecutionOptions {
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  presetId?: string;
}

/** Records from older hosts and persisted drafts may omit a field or return null. */
export type StoredExecutionOptions = { [K in keyof ExecutionOptions]: ExecutionOptions[K] | null };

/** Copy just the four overrides, never an entire record or its identity/permissions. */
export function pickExecutionOptions(record?: StoredExecutionOptions | null): ExecutionOptions {
  return {
    reasoningEffort: record?.reasoningEffort?.trim() || undefined,
    serviceTier: record?.serviceTier?.trim() || undefined,
    fastMode: record?.fastMode ?? undefined,
    presetId: record?.presetId?.trim() || undefined,
  };
}

export interface WorkerMandate extends StoredExecutionOptions {
  goal: string;
  allowedPaths: string[];
  forbiddenPaths: string[];
  doneMeans: string;
  isolateWorktree: boolean;
  readonly: boolean;
  modelId?: string | null;
  targetSessionId?: string | null;
  sessionPolicy?: SessionReusePolicy | null;
}

export type MissionArtifactKind = 'web' | 'diff' | 'markdown' | 'code' | 'image' | 'pdf' | 'report';

/** Wave 1 §1.1 — post-hoc write-scope audit. */
export type WriteScopeViolationKind = 'out_of_allowed_scope' | 'hit_forbidden_path';

export interface WriteScopeViolation {
  path: string;
  kind: WriteScopeViolationKind;
  rule?: string | null;
}

export interface WriteScopeAudit {
  passed: boolean;
  changedPaths: string[];
  violations: WriteScopeViolation[];
  baselineHead?: string | null;
}

/** Wave 1 §1.2 — orchestration-layer verify gate. */
export interface MissionVerifySpec {
  checkCommands: string[];
  /** Default 2, clamped 1..=5. */
  maxRepairRounds?: number;
  /** Default true: daemon executes commands via non-blocking bg_jobs. */
  runViaBgJob?: boolean;
}

export interface MissionVerifyEvidence {
  command: string;
  exitCode?: number | null;
  jobId?: string | null;
  outputTail?: string | null;
  passed: boolean;
  round: number;
  verifiedAt: string;
}

export interface MissionArtifact {
  id: string;
  kind: MissionArtifactKind;
  title: string;
  path?: string | null;
  url?: string | null;
  summary?: string | null;
  createdAt: string;
}

export interface MissionRecord {
  id: string;
  leadAssistantId: string;
  delegatedByChief: boolean;
  workflowId?: string | null;
  dependsOnMissionIds?: string[];
  artifacts?: MissionArtifact[];
  itemId?: string | null;
  workspacePath?: string | null;
  title: string;
  summary: string;
  kind: MissionKind;
  status: MissionStatus;
  retryCount: number;
  maxRetries: number;
  createdAt: string;
  updatedAt: string;
  // Wave 1 additions (frozen contract §1.4):
  verifySpec?: MissionVerifySpec | null;
  verifyRoundsUsed?: number;
  lastVerifyEvidence?: MissionVerifyEvidence | null;
  reviewOfMissionId?: string | null;
  onRejectMissionId?: string | null;
  sendBackLimit?: number;
  sendBackCount?: number;
  workflowRound?: number;
  maxRounds?: number;
  lastSendBackReason?: string | null;
  discardReason?: string | null;
  redoneFromMissionId?: string | null;
  scopeAudit?: WriteScopeAudit | null;
}

export interface DelegationProgress {
  /** One-based model round for both daemon kernel and ACP. */
  roundIndex?: number;
  inputTokens?: number;
  cachedTokens?: number;
  contextTokens?: number;
  lastToolName?: string;
  phase?: 'model' | 'thinking' | 'responding' | 'tool' | 'planning' | 'unknown';
  /** How many `wake_on_complete` continuation rounds the bound session has
   * gone through (0 for delegations without background jobs). */
  wakeCount?: number;
}

/** Wire view of one host-managed background job bound to a delegation session
 * (Lane 1 contract in `src/crates/flint/super-agent/src/types.rs`). Every field
 * degrades gracefully when an older host omits it. */
export interface DelegationActiveJobView {
  jobId: string;
  title: string;
  /** Host job status such as `running`, `completed`, `failed`, `cancelled`. */
  status: string;
  cwd?: string;
  /** Single-line tail already clamped to 240 chars by the host. */
  lastOutputLine?: string;
  /** RFC3339 timestamp of the last observed output line. */
  lastOutputAt?: string;
  startedAt: string;
  /** Seconds since the last observed output (host clock). */
  silentSecs?: number;
  /** True once `silentSecs` reached the host's stall threshold. */
  stalled?: boolean;
}

export interface DelegationRecord extends StoredExecutionOptions {
  progress?: DelegationProgress | null;
  /** Host-injected projection of the delegation session's active background
   * jobs. Runtime-only: absent on older hosts and never persisted. */
  activeJobs?: DelegationActiveJobView[];
  delegationId: string;
  missionId: string;
  targetAssistantId: string;
  targetWorkspaceId?: string | null;
  projectWorkspaceId?: string | null;
  sessionId?: string | null;
  turnId?: string | null;
  engine?: string | null;
  reusedSession?: boolean;
  status: 'queued' | 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted' | 'cancelled';
  title: string;
  summary: string;
  lastReport?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerHandoff {
  workerId: string;
  missionId: string;
  leadAssistantId: string;
  engine: string;
  outcome?: HandoffOutcome;
  summary: string;
  filesChanged: string[];
  diffStats?: string | null;
  pitfalls: string[];
  suggestCrossAssistant?: string | null;
}

export interface WorkerRunRecord {
  id: string;
  missionId: string;
  leadAssistantId: string;
  itemId?: string | null;
  templateId: string;
  roleName: string;
  title: string;
  engine: string;
  layer: number;
  status: WorkerRunStatus;
  usesWorktree: boolean;
  worktreeId?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  claimKey?: string | null;
  dependsOn: string[];
  retryRound: number;
  mandate: WorkerMandate;
  handoff?: WorkerHandoff | null;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string | null;
  supersededBy?: string | null;
}

export interface MergeReview {
  sourceOid: string;
  targetRef: string;
}

export interface ApprovalItem {
  id: string;
  itemId?: string | null;
  missionId: string;
  workerId?: string | null;
  leadAssistantId: string;
  kind: ApprovalKind;
  title: string;
  summary: string;
  diffStats?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
  options: string[];
  status: ApprovalStatus;
  mergeReview?: MergeReview | null;
  gitResult?: string | null;
  claimCleanup?: string | null;
  decisionNote?: string | null;
  createdAt: string;
  resolvedAt?: string | null;
}

export interface ApprovalResolutionItem {
  approvalId: string;
  status: ApprovalStatus;
  message: string;
  conflictingFiles: string[];
  rebaseWorkerId?: string | null;
}

export interface BatchApprovalResult {
  results: ApprovalResolutionItem[];
  approvedCount: number;
  rejectedCount: number;
  conflictCount: number;
  failedCount: number;
}

export interface ProactiveAlert {
  id: string;
  kind: ProactiveAlertKind;
  dedupKey: string;
  severity: string;
  title: string;
  summary: string;
  relatedAssistantIds: string[];
  relatedItemIds: string[];
  requiresUserApproval: boolean;
  draftAction?: Record<string, unknown> | null;
  status: ProactiveAlertStatus;
  createdAt: string;
  cooldownUntil: string;
}

export interface GlobalTimelineEntry {
  id: string;
  assistantId: string;
  track: DigestTrack;
  category: DigestCategory;
  title: string;
  summary: string;
  tags: string[];
  itemId?: string | null;
  status: TimelineEntryStatus;
  supersededBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantProfileCard {
  assistantId: string;
  displayName: string;
  engine: string;
  modelId?: string | null;
  personaSummary?: string;
  specialties: string[];
  activeFocus?: string[];
  preferredWorkerEngines: string[];
  totalCompleted: number;
  totalFailed: number;
  totalRejected: number;
  recentPitfalls: string[];
  notes: string;
  lastActiveAt?: string | null;
  updatedAt: string;
}

export interface ActiveThreadEntry {
  id: string;
  title: string;
  assistantIds: string[];
  itemIds: string[];
  status: ActiveThreadStatus;
  conflictNote?: string | null;
  updatedAt: string;
}

export interface VectorModelConfig {
  enabled: boolean;
  providerKind: VectorProviderKind;
  endpoint: string;
  model: string;
  dimensions?: number | null;
  hasApiKey: boolean;
  apiKeyMasked?: string | null;
}

export interface VectorModelConfigWrite {
  enabled: boolean;
  providerKind: VectorProviderKind;
  endpoint: string;
  model: string;
  dimensions?: number | null;
  apiKey?: string | null;
}

export interface ChiefMemoryHit {
  entry: GlobalTimelineEntry;
  score: number;
  matchedBy: string;
}

export interface ChiefMemorySearchResponse {
  query: string;
  hits: ChiefMemoryHit[];
  vectorEnabled: boolean;
  embeddingModel?: string | null;
  degraded?: string | null;
}

export interface DispatchMissionRequest extends ExecutionOptions {
  callerTier?: AgentTier;
  leadAssistantId: string;
  title: string;
  summary?: string;
  kind?: MissionKind;
  workflowId?: string;
  dependsOnMissionIds?: string[];
  artifacts?: MissionArtifact[];
  itemId?: string;
  workspacePath?: string;
  projectWorkspaceId?: string;
  templateIds: string[];
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  doneMeans?: string;
  modelId?: string;
  targetSessionId?: string;
  sessionPolicy?: SessionReusePolicy;
  // Wave 1 additions (frozen contract §1.4):
  verifySpec?: MissionVerifySpec | null;
  reviewOfMissionId?: string | null;
  onRejectMissionId?: string | null;
  sendBackLimit?: number;
  maxRounds?: number;
  discardReason?: string | null;
  redoneFromMissionId?: string | null;
}

/** Optimistic compare-and-set; an already-claimed turn cannot be reconfigured. */
export interface UpdateQueuedExecutionRequest {
  delegationId: string;
  expected: ExecutionOptions;
  execution: ExecutionOptions;
}

export interface DispatchMissionResult {
  mission: MissionRecord;
  workers: WorkerRunRecord[];
  delegation?: DelegationRecord;
}

export interface ReinforceSquadRequest {
  missionId: string;
  templateId: string;
  title?: string;
  doneMeans?: string;
}

export interface ResolveApprovalsRequest {
  approvalIds: string[];
  decision: ApprovalDecision;
  note?: string;
}

export interface ResumeWorkerRequest {
  workerId: string;
  overrideEngine?: string;
}

export interface CooldownSignal {
  category: DigestCategory;
  title: string;
  summary: string;
  tags?: string[];
  supersedesEntryId?: string;
}

export interface DistillCooldownRequest {
  assistantId: string;
  sessionId: string;
  watermarkSeq: number;
  signals: CooldownSignal[];
}

export interface DistillCooldownResult {
  skippedNoop: boolean;
  writtenEntries: GlobalTimelineEntry[];
  supersededCount: number;
}

export interface UpdateAssistantProfileRequest {
  assistantId: string;
  displayName?: string;
  engine?: string;
  modelId?: string;
  specialties?: string[];
  activeFocus?: string[];
  preferredWorkerEngines?: string[];
  notes?: string;
}

export interface ChiefMemorySearchRequest {
  query: string;
  includeSuperseded?: boolean;
  limit?: number;
}

export interface DismissAlertRequest {
  alertId: string;
  snoozeSecs?: number;
}

export interface GlobalPoolStats {
  activeWriteWorkers: number;
  maxConcurrentWriteWorkers: number;
  activeReadonlyWorkers: number;
  activeLeadAssistants: number;
  interruptedWorkers: number;
  pendingApprovals: number;
  activeAlerts: number;
}

export type WorkflowDraftStatus = 'draft' | 'frozen' | 'launched' | 'discarded';

export interface WorkflowDraftStep extends StoredExecutionOptions {
  id: string;
  title: string;
  summary: string;
  leadAssistantId: string;
  dependsOnStepIds: string[];
  doneMeans?: string | null;
  readonly?: boolean;
  workspacePath?: string | null;
  modelId?: string | null;
  targetSessionId?: string | null;
  sessionPolicy?: SessionReusePolicy | null;
  // Wave 1 additions (frozen contract §1.3):
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  verifySpec?: MissionVerifySpec | null;
  reviewOfStepId?: string | null;
  onRejectStepId?: string | null;
  sendBackLimit?: number;
}

export interface WorkflowDraftRecord {
  id: string;
  title: string;
  summary: string;
  source: 'chief' | 'user' | string;
  status: WorkflowDraftStatus;
  workspacePath?: string | null;
  projectWorkspaceId?: string | null;
  steps: WorkflowDraftStep[];
  launchedWorkflowId?: string | null;
  createdAt: string;
  updatedAt: string;
  // Wave 1 additions (frozen contract §1.3):
  maxRounds?: number;
  frozenAt?: string | null;
  planHash?: string | null;
}

export interface UpsertWorkflowDraftRequest {
  id?: string;
  title: string;
  summary?: string;
  source?: 'chief' | 'user' | string;
  workspacePath?: string;
  projectWorkspaceId?: string;
  steps: WorkflowDraftStep[];
  /** Wave 1: workflow-wide round cap (default 4, clamped 1..=12). */
  maxRounds?: number;
}

export interface FreezeWorkflowDraftRequest {
  draftId: string;
  freeze: boolean;
}

export interface RedoMissionRequest {
  missionId: string;
  discardReason: string;
  overrideModelId?: string | null;
  overrideReasoningEffort?: string | null;
  resetVerifyRounds?: boolean;
}

export interface SendBackMissionRequest {
  missionId: string;
  reason: string;
}

export interface SendBackMissionResult {
  bouncedToMissionId: string;
  sendBackCount: number;
  workflowRound: number;
  circuitBroken: boolean;
  message: string;
}

export interface LaunchWorkflowDraftResult {
  draft: WorkflowDraftRecord;
  workflowId: string;
  missions: MissionRecord[];
}

export interface SuperAgentOverview {
  /** Absent on hosts that return the full ledger. */
  historyTotals?: { missions: number; workers: number; delegations: number; recentTerminalWindow?: number };
  supportsQueuedExecutionEdits?: boolean;
  chiefConfig: ChiefConfig;
  templates: SubagentTemplate[];
  poolStats: GlobalPoolStats;
  profiles: AssistantProfileCard[];
  missions: MissionRecord[];
  delegations?: DelegationRecord[];
  workflowDrafts?: WorkflowDraftRecord[];
  workers: WorkerRunRecord[];
  pendingApprovals: ApprovalItem[];
  activeAlerts: ProactiveAlert[];
  activeThreads: ActiveThreadEntry[];
  recentTimeline: GlobalTimelineEntry[];
  vectorConfig: VectorModelConfig;
}

export const BUILTIN_SUBAGENT_TEMPLATES: SubagentTemplate[] = [
  {
    id: 'coder',
    label: 'Code Implementation',
    rolePrefix: 'coder',
    engine: 'acp:antigravity',
    usesWorktree: true,
    readonly: false,
    description: 'Isolated worktree coding and bug fixes',
  },
  {
    id: 'frontend',
    label: 'UI & Interaction',
    rolePrefix: 'ui-dev',
    engine: 'acp:codex',
    usesWorktree: true,
    readonly: false,
    description: 'Isolated worktree frontend and interaction work',
  },
  {
    id: 'verifier',
    label: 'Independent Verification',
    rolePrefix: 'qa-verifier',
    engine: 'acp:claude-code',
    usesWorktree: true,
    readonly: false,
    description: 'Independent tests, regressions, and verification',
  },
  {
    id: 'researcher',
    label: 'Read-only Research',
    rolePrefix: 'researcher',
    engine: 'readonly',
    usesWorktree: false,
    readonly: true,
    description: 'Zero-worktree research, code audit, and notes',
  },
];

export const ENGINE_OPTIONS = [
  'Standard',
  'acp:freehand',
  'acp:antigravity',
  'acp:claude-code',
  'acp:codex',
  'acp:omp',
  'acp:opencode',
] as const;

export function normalizeHarnessToSuperAgentEngine(harnessType: string | null | undefined): string {
  const raw = (harnessType ?? '').trim();
  if (!raw || raw === 'builtin' || raw === 'Standard') return 'Standard';
  if (raw.startsWith('acp:')) return raw;
  return `acp:${raw}`;
}

export function superAgentEngineToHarnessId(engine: string | null | undefined): string {
  const raw = (engine ?? '').trim();
  if (!raw || raw === 'Standard' || raw === 'builtin') return 'builtin';
  if (raw.startsWith('acp:')) return raw.slice(4);
  return raw;
}
