export type RoomAccessTier =
  | 'observe'
  | 'read_only'
  | 'sandbox_write'
  | 'privileged_with_approval';

export type MemberRole = 'owner' | 'admin' | 'member';
export type AgentStatus = 'idle' | 'busy' | 'offline' | 'paused';
export type SenderRole = 'human' | 'agent' | 'system';
export type RoomLifecycleStatus = 'pending_join' | 'active' | 'left';
export type DotRolePreset = 'builder' | 'reviewer' | 'general';
export type DotBridgeControlAction = 'start' | 'stop' | 'restart' | 'configure';
export type DotSubscriptionLiveness =
  | 'missing'
  | 'active'
  | 'expiring_soon'
  | 'expired'
  | 'unsubscribed'
  | 'error';

/** Phase 2 engines a mounted agent can run on (`collab_mount_agent.engineType`). */
export type CollabAgentEngine = 'standard' | 'acp' | 'dot_webhook';

/** Phase 2 shared item board status (`collab_item_op` status values). */
export type RoomItemStatus = 'planned' | 'in_progress' | 'review' | 'done';

/** Phase 2 Autopilot runtime states projected by the backend. */
export type RoomAutopilotStatus =
  | 'idle'
  | 'running'
  | 'paused_for_human'
  | 'completed'
  | 'stopped';

/** Phase 2 handoff lifecycle states (`handoff.dispatch` + `handoff.ack` merges). */
export type RoomHandoffStatus =
  | 'dispatched'
  | 'claimed'
  | 'completed'
  | 'rejected'
  | 'yielded';

export interface RoomPlaybook {
  /** Relative POSIX paths inside the shared repo agents should read first. */
  repoGuidePaths: string[];
  /** Shared room rules markdown injected into every agent invocation. */
  sharedRulesMarkdown: string;
}

export interface MountedAgentInfo {
  roomAgentId: string;
  principalId: string;
  assistantId: string;
  displayName: string;
  engineType: string;
  roleTags: string[];
  accessTier: RoomAccessTier;
  offlineAccessTier: RoomAccessTier;
  status: AgentStatus;
  priority: number;
  allowProjectMemoryRead: boolean;
  rolePreset?: DotRolePreset | string | null;
  endpointSlug?: string | null;
  /** Phase 2: ACP engine binding (present when `engineType === 'acp'`). */
  acpClientId?: string | null;
  /** Phase 2: free-form node capability tags, e.g. `macos-arm64`, `gpu05-gate`. */
  capabilities?: string[];
  /** Phase 2: self-owned trusted mode bypasses sandbox isolation prompts. */
  selfOwnedTrusted?: boolean;
}

export interface MentionTarget {
  roomAgentId: string;
  principalId?: string;
  displayName?: string;
}

export interface GitBranchRef {
  principalId: string;
  branch: string;
  lastCommitSha?: string;
}

export interface GitCollabMetadata {
  remoteName?: string;
  remoteUrlHint?: string;
  branchPrefix: string;
  defaultBranch?: string;
  branches: GitBranchRef[];
}

export interface CollabRoomSummary {
  roomId: string;
  name: string;
  description: string;
  projectSlug?: string | null;
  currentEpoch: number;
  status: RoomLifecycleStatus;
  relayUrls: string[];
  gitCollab?: GitCollabMetadata | null;
  memberCount: number;
  localDeviceId: string;
  createdAt: number;
  updatedAt: number;
  /** Phase 2 room playbook (backward compatible: absent on older hosts). */
  playbook?: RoomPlaybook | null;
}

export interface MemberRecord {
  deviceId: string;
  principalId: string;
  x25519Pub: string;
  displayName: string;
  role: MemberRole;
  active: boolean;
  joinedEpoch: number;
  removedEpoch?: number | null;
  mountedAgents: MountedAgentInfo[];
}

export interface TopicSummary {
  threadId: string;
  messageCount: number;
  latestHlc: string;
  latestEventId: string;
}

export interface ChatMessageData {
  threadId?: string | null;
  bodyMarkdown: string;
  mentions?: MentionTarget[];
  replyToEventId?: string | null;
  senderRole?: SenderRole;
  senderAgentId?: string | null;
  senderDisplayName?: string | null;
}

export interface RoomEventPayload {
  schemaVersion: number;
  kind: string;
  data: Record<string, unknown>;
}

export interface CollabTimelineItem {
  eventId: string;
  roomId: string;
  epoch: number;
  senderDeviceId: string;
  senderSeq: number;
  hlc: string;
  kind: string;
  threadId?: string | null;
  schemaVersion: number;
  payload: RoomEventPayload;
  degraded: boolean;
  receivedAt: number;
}

export interface PresencePayload {
  displayName: string;
  hostKind: string;
  capabilities: string[];
  mountedAgents: MountedAgentInfo[];
}

export interface PeerPresence {
  deviceId: string;
  online: boolean;
  payload?: PresencePayload | null;
}

export interface CollabRoomConnectionSnapshot {
  roomId: string;
  connected: boolean;
  relayUrl?: string | null;
  onlinePeers: PeerPresence[];
  lastError?: string | null;
}

export interface CollabRoomDetailResponse {
  summary: CollabRoomSummary;
  members: MemberRecord[];
  topics: TopicSummary[];
  timeline: CollabTimelineItem[];
  syncVector: { cursors: Record<string, number> };
  connection: CollabRoomConnectionSnapshot;
  /** Phase 2 shared item board projection (optional, default empty on old hosts). */
  items?: RoomItemView[];
  /** Phase 2 artifact delivery-card projection (optional, default empty). */
  artifacts?: RoomArtifactView[];
  /** Phase 2 handoff chain projection (optional, default empty). */
  handoffs?: RoomHandoffView[];
  /** Phase 2 Autopilot runtime projection (optional, null when never started). */
  autopilot?: RoomAutopilotStateView | null;
}

// ---------------------------------------------------------------------------
// Phase 2 projection views (frozen RPC contract, all camelCase)
// ---------------------------------------------------------------------------

export interface RoomItemNote {
  author: string;
  body: string;
  createdAt: number;
}

export interface RoomItemView {
  itemId: string;
  title: string;
  status: RoomItemStatus;
  assignee?: string | null;
  notes: RoomItemNote[];
  createdAt: number;
  updatedAt: number;
  lastEventId: string;
}

export interface RoomArtifactView {
  eventId: string;
  threadId?: string | null;
  senderDeviceId: string;
  senderAgentId?: string | null;
  branch?: string | null;
  commitSha?: string | null;
  gitRemoteRef?: string | null;
  diffStats?: string | null;
  summary: string;
  /** Relative POSIX file paths touched (never OS absolute paths). */
  relativePaths: string[];
  createdAt: number;
}

export interface RoomWorktreeView {
  roomId: string;
  worktreeId: string;
  worktreePath: string;
  branch: string;
  headSha?: string | null;
  dirty: boolean;
  aheadCount?: number | null;
  repoRoot: string;
}

export interface RoomHandoffView {
  handoffId: string;
  autopilotRunId: string;
  hopIndex: number;
  fromDeviceId: string;
  targetAgentId: string;
  objective: string;
  expectedAction: string;
  doneCriteria: string[];
  artifactRefs?: string[];
  summary: string;
  status: RoomHandoffStatus;
  ackNote?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoomAutopilotStateView {
  autopilotRunId: string;
  status: RoomAutopilotStatus;
  goal?: string | null;
  maxHandoffHops: number;
  currentHop: number;
  stagnationCount: number;
  pauseReason?: string | null;
  updatedAt: number;
}

export interface CollabArtifactDiffResponse {
  diffText: string;
  diffStats?: string | null;
  files: string[];
  truncated?: boolean;
}

export interface CreateInviteOutput {
  roomId: string;
  inviteUri: string;
  expiresAt: number;
}

export interface CollabGetRoomParams {
  roomId: string;
  threadId?: string;
  limit?: number;
}

export interface CollabCreateRoomParams {
  name: string;
  description?: string;
  projectSlug?: string;
  relayUrls?: string[];
  ownerDisplayName?: string;
}

export interface CollabCreateInviteParams {
  roomId: string;
  ttlSecs?: number;
  shareHistory?: boolean;
  relayUrls?: string[];
}

export interface CollabJoinRoomParams {
  inviteUri: string;
  displayName: string;
}

export interface CollabSendMessageParams {
  roomId: string;
  threadId?: string;
  bodyMarkdown: string;
  mentions?: MentionTarget[];
  replyToEventId?: string;
  senderDisplayName?: string;
}

export interface CollabMountAgentParams {
  roomId: string;
  assistantId: string;
  workspaceId?: string;
  displayName: string;
  engineType?: string;
  roleTags?: string[];
  accessTier?: RoomAccessTier;
  offlineAccessTier?: RoomAccessTier;
  allowProjectMemoryRead?: boolean;
  rolePreset?: DotRolePreset;
  endpointSlug?: string;
  /** Phase 2: ACP client binding when `engineType` is `acp`. */
  acpClientId?: string;
  /** Phase 2: node capability tags advertised to the room roster. */
  capabilities?: string[];
  /** Phase 2: self-owned trusted mode (skips isolation sandbox prompts). */
  selfOwnedTrusted?: boolean;
}

export interface CollabUpdateAgentTierParams {
  roomId: string;
  roomAgentId: string;
  accessTier: RoomAccessTier;
  offlineAccessTier?: RoomAccessTier;
  allowProjectMemoryRead?: boolean;
  /** Phase 2: toggle self-owned trusted mode. */
  selfOwnedTrusted?: boolean;
  /** Phase 2: replace the node capability tag list. */
  capabilities?: string[];
}

export interface CollabConnectRoomParams {
  roomId: string;
  relayUrl?: string;
}

export interface CollabRemoveMemberParams {
  roomId: string;
  targetDeviceId: string;
}

export interface CollabUnmountAgentParams {
  roomId: string;
  roomAgentId: string;
}

export interface CollabRenameRoomParams {
  roomId: string;
  name: string;
  description?: string;
}

export interface CollabDeleteRoomParams {
  roomId: string;
}

export interface CollabCancelMentionParams {
  roomId: string;
  roomAgentId?: string;
}

export type CollabAgentStatusPhase =
  | 'thinking'
  | 'streaming'
  | 'tool'
  | 'idle'
  | 'cancelled'
  | 'error';

export interface CollabAgentStatusEvent {
  roomId: string;
  roomAgentId: string;
  displayName?: string;
  threadKey?: string;
  eventId?: string;
  status: CollabAgentStatusPhase;
  delta?: string;
  toolName?: string;
  error?: string;
}

export interface CollabLiveAgentActivity {
  roomAgentId: string;
  displayName: string;
  status: CollabAgentStatusPhase;
  streamText: string;
  toolName?: string;
  error?: string;
  updatedAt: number;
}

export interface DotBridgeStatus {
  running: boolean;
  bindHost: string;
  bindPort: number;
  configuredPort: number;
  autoStart: boolean;
  publicBaseUrl?: string | null;
  localBaseUrl: string;
  endpointsCount: number;
  activeSubscriptionsCount: number;
  expiringSoonCount: number;
  expiredSubscriptionsCount: number;
  lastError?: string | null;
}

export interface DotBridgeControlParams {
  action: DotBridgeControlAction;
  port?: number;
  autoStart?: boolean;
  publicBaseUrl?: string;
}

export interface DotSubscriptionView {
  endpointSlug: string;
  eventType: string;
  callbackUrl: string;
  subscriptionId: string;
  refreshBefore?: number | null;
  status: string;
  liveness: DotSubscriptionLiveness;
  secondsUntilRefresh?: number | null;
  lastError?: string | null;
  updatedAt: number;
}

export interface DotEndpointView {
  endpointSlug: string;
  displayName: string;
  rolePreset: DotRolePreset | string;
  workspaceHint: string;
  branchHint: string;
  maxHops: number;
  bearerToken: string;
  signingSecret: string;
  enabled: boolean;
  updatedAt: number;
  localMcpUrl: string;
  publicMcpUrl?: string | null;
  subscription?: DotSubscriptionView | null;
}

export interface CollabUpsertDotEndpointParams {
  endpointSlug: string;
  displayName: string;
  rolePreset?: DotRolePreset;
  workspaceHint?: string;
  branchHint?: string;
  maxHops?: number;
  bearerToken?: string;
  signingSecret?: string;
  rotateTokens?: boolean;
  enabled?: boolean;
}

export interface CollabDeleteDotEndpointParams {
  endpointSlug: string;
}

export interface DeleteDotEndpointOutput {
  deleted: boolean;
  endpointSlug: string;
}

export interface CollabResetThreadHopsParams {
  roomId: string;
  threadKey?: string;
}

export interface DotThreadHopsRecord {
  roomId: string;
  threadKey: string;
  hopCount: number;
  lastHumanEventId?: string | null;
  lastCountedEventId?: string | null;
  tripped: boolean;
  updatedAt: number;
}

export interface CollabDotPromptTemplatesParams {
  rolePreset?: DotRolePreset;
  endpointSlug?: string;
  displayName?: string;
  workspaceHint?: string;
  branchHint?: string;
}

export interface DotPromptTemplate {
  rolePreset: DotRolePreset | string;
  title: string;
  summary: string;
  recommendedSubagents: string[];
  instructionsMarkdown: string;
}

export interface CollabDotProgressEvent {
  taskId: string;
  endpointSlug: string;
  roomId: string;
  threadKey: string;
  status: string;
  summary?: string;
  eventId?: string;
  circuitTripped?: boolean;
}

// ---------------------------------------------------------------------------
// Phase 2 RPC params (frozen contract, all camelCase)
// ---------------------------------------------------------------------------

export interface CollabUpdatePlaybookParams {
  roomId: string;
  repoGuidePaths: string[];
  sharedRulesMarkdown: string;
}

export type CollabItemOpAction = 'add' | 'assign' | 'status' | 'comment' | 'close';

export interface CollabItemOpParams {
  roomId: string;
  action: CollabItemOpAction;
  itemId?: string;
  title?: string;
  status?: RoomItemStatus;
  assignee?: string;
  note?: string;
}

export interface CollabPublishArtifactParams {
  roomId: string;
  workspaceId?: string;
  threadId?: string;
  summary: string;
  autoCommit?: boolean;
  pushBranch?: boolean;
}

export interface CollabWorktreeStatusParams {
  roomId: string;
  workspaceId?: string;
}

export interface CollabGetArtifactDiffParams {
  roomId: string;
  workspaceId: string;
  commitSha?: string;
  branch?: string;
  baseRef?: string;
}

export interface CollabCheckoutArtifactWorktreeParams {
  roomId: string;
  workspaceId: string;
  branch?: string;
  commitSha?: string;
  label?: string;
}

export interface CollabHandoffDispatchParams {
  roomId: string;
  autopilotRunId?: string;
  targetAgentId: string;
  objective: string;
  expectedAction?: string;
  doneCriteria?: string[];
  artifactRefs?: string[];
  summary?: string;
}

export type CollabAutopilotControlAction = 'start' | 'pause' | 'resume' | 'stop';

export interface CollabAutopilotControlParams {
  roomId: string;
  action: CollabAutopilotControlAction;
  autopilotRunId?: string;
  maxHandoffHops?: number;
  goal?: string;
}
