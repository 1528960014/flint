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
}

export interface CollabUpdateAgentTierParams {
  roomId: string;
  roomAgentId: string;
  accessTier: RoomAccessTier;
  offlineAccessTier?: RoomAccessTier;
  allowProjectMemoryRead?: boolean;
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
