// ============================================================================
// Wire Transport, Pairing & Handshake Types (Flint Mobile v1)
// ============================================================================

export type RelayRole = 'host' | 'client';

export type MobileConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'pairing'
  | 'connected_lan'
  | 'connected_relay';

export interface MobileEndpoints {
  lan: string[];
  relay?: string | null;
}

export interface PairingQrPayload {
  v: 1;
  hostId: string;
  hostName: string;
  hostX25519: string;
  pairToken: string;
  exp: number;
  endpoints: MobileEndpoints;
}

export interface PairedHostRecord {
  hostId: string;
  hostName: string;
  hostX25519: string;
  endpoints: MobileEndpoints;
  pairedAt?: number;
}

export interface EncryptedEnvelope {
  t: 'enc';
  /** Base64url-encoded 12-byte AES-GCM nonce */
  n: string;
  /** Base64url-encoded ciphertext || 16-byte authentication tag */
  c: string;
}

// --- Relay control frames ---

export interface RelayChallengeFrame {
  t: 'relay_challenge';
  challenge: string;
}

export interface RelayAuthFrame {
  t: 'relay_auth';
  sig: string;
}

export interface RelayReadyFrame {
  t: 'relay_ready';
  peerOnline: boolean;
}

export interface RelayPeerStatusFrame {
  t: 'relay_peer_status';
  peerId: string;
  online: boolean;
}

export type RelayErrorCode =
  | 'auth_failed'
  | 'host_offline'
  | 'client_offline'
  | 'invalid_frame'
  | 'frame_too_large'
  | 'bad_request'
  | 'rate_limited'
  | 'internal_error'
  | (string & {});

export interface RelayErrorFrame {
  t: 'relay_error';
  code: RelayErrorCode;
  message: string;
}

export interface RelayForwardToHostFrame {
  t: 'relay_fwd';
  from: string;
  frame: unknown;
}

export interface RelayForwardToClientFrame {
  t: 'relay_fwd';
  to: string;
  frame: unknown;
}

export type RelayControlFrame =
  | RelayChallengeFrame
  | RelayAuthFrame
  | RelayReadyFrame
  | RelayPeerStatusFrame
  | RelayErrorFrame;

// --- Inner pre-encryption handshake frames ---

export interface PairInitFrame {
  t: 'pair_init';
  hostId: string;
  clientId: string;
  clientName: string;
  clientX25519: string;
  pairToken: string;
  ts: number;
  sig: string;
}

export interface PairOkFrame {
  t: 'pair_ok';
  hostId: string;
  hostName: string;
  hostX25519: string;
  sessionSalt: string;
  ts: number;
  sig: string;
}

export interface AuthHelloFrame {
  t: 'auth_hello';
  hostId: string;
  clientId: string;
  clientEphemeralX25519: string;
  clientNonce: string;
  ts: number;
  sig: string;
}

export interface AuthOkFrame {
  t: 'auth_ok';
  hostId: string;
  hostName: string;
  hostEphemeralX25519: string;
  clientNonce: string;
  sessionSalt: string;
  ts: number;
  sig: string;
}

export type AuthErrorCode =
  | 'invalid_token'
  | 'expired_token'
  | 'untrusted_device'
  | 'invalid_signature'
  | 'clock_skew'
  | (string & {});

export interface AuthErrorFrame {
  t: 'auth_error';
  code: AuthErrorCode;
  message: string;
}

export interface PingFrame {
  t: 'ping';
  ts?: number;
}

export interface PongFrame {
  t: 'pong';
  ts?: number;
}

export type MobileWireFrame =
  | EncryptedEnvelope
  | RelayControlFrame
  | PairInitFrame
  | PairOkFrame
  | AuthHelloFrame
  | AuthOkFrame
  | AuthErrorFrame
  | PingFrame
  | PongFrame;

// ============================================================================
// Encrypted JSON-RPC 2.0 Application Protocol (`mobile/v1`)
// ============================================================================

export type JsonRpcId = string | number;

export interface JsonRpcRequest<M extends string = string, P = unknown> {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: M;
  params?: P;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse<R = unknown> {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: R;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse<R = unknown> =
  | JsonRpcSuccessResponse<R>
  | JsonRpcErrorResponse;

export interface JsonRpcEventNotification {
  jsonrpc: '2.0';
  method: 'mobile.event';
  params: AnyMobileEventEnvelope;
}

// ============================================================================
// Domain Models & 14 MVP RPC Methods
// ============================================================================

// 1. mobile.host.status
export type MobileHostStatusParams = Record<string, never>;

export interface MobileHostStatusResult {
  hostId: string;
  hostName: string;
  daemonVersion: string;
  activeAssistants: number;
  pendingApprovals: number;
  runningJobs: number;
  epoch: number;
  latestSeq: number;
}

// 2. mobile.events.sync
export interface MobileEventsSyncParams {
  afterSeq: number;
  epoch: number;
  limit?: number;
}

export interface MobileEventsSyncResult {
  epoch: number;
  latestSeq: number;
  truncated: boolean;
  events: AnyMobileEventEnvelope[];
}

// 3. mobile.assistants.list
export type MobileAssistantsListParams = Record<string, never>;

export interface MobileAssistantSummary {
  assistantId: string;
  name: string;
  avatar?: string;
  emoji?: string;
  role?: string;
  status?: 'idle' | 'running' | 'waiting' | 'error' | (string & {});
  model?: string;
  workspacePath?: string;
  activeSessionId?: string | null;
  unreadCount?: number;
  pendingApprovals?: number;
  updatedAt?: number;
}

export interface MobileAssistantsListResult {
  assistants: MobileAssistantSummary[];
}

// 4. mobile.sessions.list
export interface MobileSessionsListParams {
  assistantId: string;
  limit?: number;
}

export interface MobileSessionSummary {
  sessionId: string;
  assistantId: string;
  title: string;
  status?: 'idle' | 'running' | 'waiting' | 'error' | (string & {});
  lastMessagePreview?: string;
  turnCount?: number;
  createdAt?: number;
  updatedAt: number;
  archived?: boolean;
}

export interface MobileSessionsListResult {
  sessions: MobileSessionSummary[];
}

// 5. mobile.session.history
export interface MobileSessionHistoryParams {
  assistantId: string;
  sessionId: string;
  beforeTurnId?: string;
  limit?: number;
}

export interface MobileChatToolCall {
  id: string;
  name: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | (string & {});
  summary?: string;
  input?: unknown;
  output?: unknown;
}

export interface MobileChatTurn {
  turnId: string;
  role: 'user' | 'assistant' | 'system' | (string & {});
  content: string;
  thinking?: string;
  state?: 'queued' | 'streaming' | 'completed' | 'aborted' | 'failed' | (string & {});
  toolCalls?: MobileChatToolCall[];
  createdAt: number;
  updatedAt?: number;
  error?: string;
}

export interface MobileSessionHistoryResult {
  sessionId: string;
  turns: MobileChatTurn[];
  hasMore: boolean;
}

// 6. mobile.chat.send
export interface MobileChatSendParams {
  assistantId: string;
  sessionId?: string;
  content: string;
  mode?: string;
}

export interface MobileChatSendResult {
  sessionId: string;
  turnId: string;
  queued: boolean;
}

// 7. mobile.chat.abort
export interface MobileChatAbortParams {
  assistantId: string;
  sessionId: string;
}

export interface MobileChatAbortResult {
  aborted: boolean;
}

// 8. mobile.session.subscribe
export interface MobileSessionSubscribeParams {
  assistantId: string;
  sessionId: string | null;
}

export interface MobileSessionSubscribeResult {
  subscribed: boolean;
  latestSeq: number;
  epoch: number;
}

// 9. mobile.approvals.list
export interface MobileApprovalsListParams {
  includeResolved?: boolean;
}

export type MobileApprovalDecision = 'allow_once' | 'allow_session' | 'deny';

export interface MobileApprovalItem {
  approvalId: string;
  assistantId?: string;
  sessionId?: string;
  missionId?: string;
  workerId?: string;
  kind?: string;
  title: string;
  description?: string;
  toolName?: string;
  command?: string;
  riskLevel?: 'low' | 'medium' | 'high' | (string & {});
  status: 'pending' | 'resolved' | 'expired' | (string & {});
  decision?: MobileApprovalDecision;
  note?: string;
  createdAt: number;
  resolvedAt?: number;
  metadata?: Record<string, unknown>;
}

export interface MobileApprovalsListResult {
  pending: MobileApprovalItem[];
  recentResolved?: MobileApprovalItem[];
}

// 10. mobile.approvals.resolve
export interface MobileApprovalsResolveParams {
  approvalId: string;
  decision: MobileApprovalDecision;
  note?: string;
}

export interface MobileApprovalsResolveResult {
  ok: boolean;
  approvalId: string;
}

// 11. mobile.cockpit.overview
export type MobileCockpitOverviewParams = Record<string, never>;

export interface MobileCockpitMission {
  missionId: string;
  title: string;
  status: string;
  leadAssistantId?: string;
  kind?: 'solo' | 'squad' | (string & {});
  summary?: string;
  updatedAt?: number;
}

export interface MobileJobSummary {
  id: string;
  kind: MobileJobKind;
  title: string;
  status: string;
  sessionId?: string;
  missionId?: string;
  templateId?: string;
  branch?: string;
  command?: string;
  exitCode?: number | null;
  startedAt?: number;
  updatedAt: number;
}

export type MobileBgJobSummary = MobileJobSummary;
export type MobileWorkerSummary = MobileJobSummary;

export interface MobileAlertItem {
  alertId: string;
  kind: string;
  severity?: 'info' | 'warning' | 'error' | (string & {});
  title: string;
  message: string;
  createdAt: number;
  dismissed?: boolean;
}

export interface MobileCockpitOverviewResult {
  missions: MobileCockpitMission[];
  assistants: MobileAssistantSummary[];
  bgJobs: MobileBgJobSummary[];
  workers: MobileWorkerSummary[];
  alerts: MobileAlertItem[];
  updatedAt: number;
}

// 12. mobile.job.detail
export type MobileJobKind = 'bg_job' | 'worker';

export interface MobileJobDetailParams {
  kind: MobileJobKind;
  id: string;
  tailLines?: number;
}

export interface MobileJobDetailResult {
  id: string;
  kind: MobileJobKind;
  title: string;
  status: string;
  exitCode?: number | null;
  logTail: string[];
  updatedAt: number;
}

// 13. mobile.job.action
export type MobileJobActionType = 'cancel' | 'stop' | 'dismiss' | 'send';

export interface MobileJobActionParams {
  kind: MobileJobKind;
  id: string;
  action: MobileJobActionType;
  message?: string;
}

export interface MobileJobActionResult {
  ok: boolean;
}

// 14. mobile.alert.dismiss
export interface MobileAlertDismissParams {
  alertId?: string;
  dismissAll?: boolean;
  runPatrol?: boolean;
}

export interface MobileAlertDismissResult {
  ok: boolean;
}

// --- RPC Method Map ---

export interface MobileRpcMethodMap {
  'mobile.host.status': {
    params: MobileHostStatusParams | undefined;
    result: MobileHostStatusResult;
  };
  'mobile.events.sync': {
    params: MobileEventsSyncParams;
    result: MobileEventsSyncResult;
  };
  'mobile.assistants.list': {
    params: MobileAssistantsListParams | undefined;
    result: MobileAssistantsListResult;
  };
  'mobile.sessions.list': {
    params: MobileSessionsListParams;
    result: MobileSessionsListResult;
  };
  'mobile.session.history': {
    params: MobileSessionHistoryParams;
    result: MobileSessionHistoryResult;
  };
  'mobile.chat.send': {
    params: MobileChatSendParams;
    result: MobileChatSendResult;
  };
  'mobile.chat.abort': {
    params: MobileChatAbortParams;
    result: MobileChatAbortResult;
  };
  'mobile.session.subscribe': {
    params: MobileSessionSubscribeParams;
    result: MobileSessionSubscribeResult;
  };
  'mobile.approvals.list': {
    params: MobileApprovalsListParams | undefined;
    result: MobileApprovalsListResult;
  };
  'mobile.approvals.resolve': {
    params: MobileApprovalsResolveParams;
    result: MobileApprovalsResolveResult;
  };
  'mobile.cockpit.overview': {
    params: MobileCockpitOverviewParams | undefined;
    result: MobileCockpitOverviewResult;
  };
  'mobile.job.detail': {
    params: MobileJobDetailParams;
    result: MobileJobDetailResult;
  };
  'mobile.job.action': {
    params: MobileJobActionParams;
    result: MobileJobActionResult;
  };
  'mobile.alert.dismiss': {
    params: MobileAlertDismissParams;
    result: MobileAlertDismissResult;
  };
}

export type MobileRpcMethod = keyof MobileRpcMethodMap;

// ============================================================================
// 5 MVP Events (`mobile/v1`)
// ============================================================================

export interface MobileChatDeltaPayload {
  assistantId: string;
  sessionId: string;
  turnId: string;
  channel?: 'text' | 'thinking' | 'tool' | (string & {});
  delta: string;
  toolCall?: MobileChatToolCall;
  done?: boolean;
}

export interface MobileChatTurnStatePayload {
  assistantId: string;
  sessionId: string;
  turnId: string;
  state: 'queued' | 'running' | 'streaming' | 'completed' | 'aborted' | 'failed' | (string & {});
  error?: string;
  updatedAt?: number;
}

export interface MobileApprovalChangedPayload {
  action: 'created' | 'resolved' | 'expired' | 'updated' | (string & {});
  approval: MobileApprovalItem;
  pendingCount?: number;
}

export interface MobileCockpitUpdatedPayload {
  reason?: string;
  activeMissions?: number;
  runningJobs?: number;
  pendingApprovals?: number;
  alertsCount?: number;
  overview?: Partial<MobileCockpitOverviewResult>;
  updatedAt: number;
}

export interface MobileHostHeartbeatPayload {
  hostId: string;
  epoch: number;
  latestSeq: number;
  ts: number;
  activeAssistants?: number;
  pendingApprovals?: number;
  runningJobs?: number;
}

export interface MobileEventPayloadMap {
  'mobile.chat.delta': MobileChatDeltaPayload;
  'mobile.chat.turn_state': MobileChatTurnStatePayload;
  'mobile.approval.changed': MobileApprovalChangedPayload;
  'mobile.cockpit.updated': MobileCockpitUpdatedPayload;
  'mobile.host.heartbeat': MobileHostHeartbeatPayload;
}

export type MobileEventType = keyof MobileEventPayloadMap;

export interface MobileEventEnvelope<E extends MobileEventType = MobileEventType> {
  seq: number;
  epoch: number;
  event: E;
  payload: MobileEventPayloadMap[E];
}

export type AnyMobileEventEnvelope =
  | MobileEventEnvelope<'mobile.chat.delta'>
  | MobileEventEnvelope<'mobile.chat.turn_state'>
  | MobileEventEnvelope<'mobile.approval.changed'>
  | MobileEventEnvelope<'mobile.cockpit.updated'>
  | MobileEventEnvelope<'mobile.host.heartbeat'>;
