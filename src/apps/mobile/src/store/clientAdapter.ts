import {
  FlintMobileClient,
  type AnyMobileEventEnvelope,
  type DeviceIdentity,
  type MobileAlertDismissParams,
  type MobileAlertDismissResult,
  type MobileApprovalsListParams,
  type MobileApprovalsListResult,
  type MobileApprovalsResolveParams,
  type MobileApprovalsResolveResult,
  type MobileAssistantsListResult,
  type MobileChatAbortParams,
  type MobileChatAbortResult,
  type MobileChatSendParams,
  type MobileChatSendResult,
  type MobileCockpitOverviewResult,
  type MobileConnectionState,
  type MobileEventsSyncParams,
  type MobileEventsSyncResult,
  type MobileHostStatusResult,
  type MobileJobActionParams,
  type MobileJobActionResult,
  type MobileJobDetailParams,
  type MobileJobDetailResult,
  type MobileSessionHistoryParams,
  type MobileSessionHistoryResult,
  type MobileSessionSubscribeParams,
  type MobileSessionSubscribeResult,
  type MobileSessionsListParams,
  type MobileSessionsListResult,
  type PairedHostRecord,
  type RelayPeerStatusFrame,
  type TransportRoute,
} from '@flint/mobile-sdk';

export interface MobileClientLike {
  getState(): MobileConnectionState;
  getActiveRoute(): TransportRoute | null;
  pair(qrUri: string, clientName: string): Promise<PairedHostRecord>;
  connect(pairedHost: PairedHostRecord): Promise<TransportRoute>;
  disconnect(): void;

  onStateChange(listener: (state: MobileConnectionState) => void): () => void;
  onEvent(listener: (envelope: AnyMobileEventEnvelope) => void): () => void;
  onEventsTruncated(
    listener: (info: { epoch: number; latestSeq: number }) => void,
  ): () => void;
  onPeerStatus(listener: (status: RelayPeerStatusFrame) => void): () => void;
  onError(listener: (error: Error) => void): () => void;

  // All 14 mobile/v1 RPC methods
  getHostStatus(): Promise<MobileHostStatusResult>;
  syncEvents(params: MobileEventsSyncParams): Promise<MobileEventsSyncResult>;
  listAssistants(): Promise<MobileAssistantsListResult>;
  listSessions(params: MobileSessionsListParams): Promise<MobileSessionsListResult>;
  getSessionHistory(params: MobileSessionHistoryParams): Promise<MobileSessionHistoryResult>;
  sendChat(params: MobileChatSendParams): Promise<MobileChatSendResult>;
  abortChat(params: MobileChatAbortParams): Promise<MobileChatAbortResult>;
  subscribeSession(params: MobileSessionSubscribeParams): Promise<MobileSessionSubscribeResult>;
  listApprovals(params?: MobileApprovalsListParams): Promise<MobileApprovalsListResult>;
  resolveApproval(params: MobileApprovalsResolveParams): Promise<MobileApprovalsResolveResult>;
  getCockpitOverview(): Promise<MobileCockpitOverviewResult>;
  getJobDetail(params: MobileJobDetailParams): Promise<MobileJobDetailResult>;
  jobAction(params: MobileJobActionParams): Promise<MobileJobActionResult>;
  dismissAlert(params: MobileAlertDismissParams): Promise<MobileAlertDismissResult>;
}

export type MobileClientFactory = (identity: DeviceIdentity) => MobileClientLike;

export function createDefaultMobileClient(identity: DeviceIdentity): MobileClientLike {
  return new FlintMobileClient({
    identity,
    lanProbeTimeoutMs: 800,
    relayConnectTimeoutMs: 5000,
    handshakeTimeoutMs: 5000,
    requestTimeoutMs: 30000,
    autoReconnect: true,
    initialBackoffMs: 500,
    maxBackoffMs: 5000,
    autoSyncOnReconnect: true,
  });
}
