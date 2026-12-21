/**
 * Collab Room API — TransportAdapter RPC client for Flint Collab Room (`collab_*`).
 */

import { getTransportAdapter } from '../adapters';
import { api } from './ApiClient';
import type {
  CollabAgentStatusEvent,
  CollabArtifactDiffResponse,
  CollabAutopilotControlParams,
  CollabCancelMentionParams,
  CollabCheckoutArtifactWorktreeParams,
  CollabConnectRoomParams,
  CollabCreateInviteParams,
  CollabCreateRoomParams,
  CollabDeleteDotEndpointParams,
  CollabDeleteRoomParams,
  CollabDotProgressEvent,
  CollabDotPromptTemplatesParams,
  CollabGetArtifactDiffParams,
  CollabGetRoomParams,
  CollabHandoffDispatchParams,
  CollabItemOpParams,
  CollabJoinRoomParams,
  CollabMountAgentParams,
  CollabPublishArtifactParams,
  CollabRemoveMemberParams,
  CollabRenameRoomParams,
  CollabResetThreadHopsParams,
  CollabRoomConnectionSnapshot,
  CollabRoomDetailResponse,
  CollabRoomSummary,
  CollabSendMessageParams,
  CollabTimelineItem,
  CollabUnmountAgentParams,
  CollabUpdateAgentTierParams,
  CollabUpdatePlaybookParams,
  CollabUpsertDotEndpointParams,
  CollabWorktreeStatusParams,
  CreateInviteOutput,
  DeleteDotEndpointOutput,
  DotBridgeControlParams,
  DotBridgeStatus,
  DotEndpointView,
  DotPromptTemplate,
  DotThreadHopsRecord,
  PeerPresence,
  RoomArtifactView,
  RoomAutopilotStateView,
  RoomHandoffView,
  RoomItemView,
  RoomWorktreeView,
} from '@/features/collab-room/types';

export const COLLAB_ROOM_UPDATED_EVENT = 'collab://room-updated';
export const COLLAB_MESSAGE_EVENT = 'collab://message';
export const COLLAB_PRESENCE_EVENT = 'collab://presence';
export const COLLAB_CONNECTION_EVENT = 'collab://connection';
export const COLLAB_DOT_BRIDGE_UPDATED_EVENT = 'collab://dot-bridge-updated';
export const COLLAB_DOT_PROGRESS_EVENT = 'collab://dot-progress';
export const COLLAB_AGENT_STATUS_EVENT = 'collab://agent-status';

export interface CollabRoomApiClient {
  listRooms(): Promise<CollabRoomSummary[]>;
  getRoom(params: CollabGetRoomParams): Promise<CollabRoomDetailResponse>;
  createRoom(params: CollabCreateRoomParams): Promise<CollabRoomSummary>;
  createInvite(params: CollabCreateInviteParams): Promise<CreateInviteOutput>;
  joinRoom(params: CollabJoinRoomParams): Promise<CollabRoomSummary>;
  leaveRoom(roomId: string): Promise<CollabRoomSummary>;
  sendMessage(params: CollabSendMessageParams): Promise<CollabTimelineItem>;
  mountAgent(params: CollabMountAgentParams): Promise<CollabRoomSummary>;
  unmountAgent?(params: CollabUnmountAgentParams): Promise<CollabRoomSummary>;
  updateAgentTier(params: CollabUpdateAgentTierParams): Promise<CollabRoomSummary>;
  renameRoom?(params: CollabRenameRoomParams): Promise<CollabRoomSummary>;
  deleteRoom?(params: CollabDeleteRoomParams): Promise<{ deleted: boolean; roomId: string }>;
  cancelMention?(params: CollabCancelMentionParams): Promise<{ cancelled: number | boolean }>;
  connectRoom(params: CollabConnectRoomParams): Promise<CollabRoomConnectionSnapshot>;
  removeMember(params: CollabRemoveMemberParams): Promise<CollabRoomSummary>;
  getDotBridgeStatus(): Promise<DotBridgeStatus>;
  controlDotBridge(params: DotBridgeControlParams): Promise<DotBridgeStatus>;
  listDotEndpoints(): Promise<DotEndpointView[]>;
  upsertDotEndpoint(params: CollabUpsertDotEndpointParams): Promise<DotEndpointView>;
  deleteDotEndpoint(params: CollabDeleteDotEndpointParams): Promise<DeleteDotEndpointOutput>;
  resetThreadHops(params: CollabResetThreadHopsParams): Promise<DotThreadHopsRecord>;
  getDotPromptTemplates(params?: CollabDotPromptTemplatesParams): Promise<DotPromptTemplate[]>;
  // ---- Phase 2: practical dev-room RPC surface (aligned with Rust daemon-rpc wire contract) ----
  updatePlaybook(params: CollabUpdatePlaybookParams): Promise<CollabRoomSummary>;
  itemOp(params: CollabItemOpParams): Promise<RoomItemView>;
  publishArtifact(params: CollabPublishArtifactParams): Promise<RoomArtifactView>;
  worktreeStatus(params: CollabWorktreeStatusParams): Promise<RoomWorktreeView[]>;
  getArtifactDiff(params: CollabGetArtifactDiffParams): Promise<CollabArtifactDiffResponse>;
  checkoutArtifactWorktree(
    params: CollabCheckoutArtifactWorktreeParams,
  ): Promise<RoomWorktreeView>;
  handoffDispatch(params: CollabHandoffDispatchParams): Promise<RoomHandoffView>;
  autopilotControl(params: CollabAutopilotControlParams): Promise<RoomAutopilotStateView>;
  onRoomUpdated(cb: (payload: { roomId: string }) => void): () => void;
  onMessage(cb: (item: CollabTimelineItem) => void): () => void;
  onPresence(cb: (payload: { roomId: string; onlinePeers: PeerPresence[] }) => void): () => void;
  onConnection(cb: (snapshot: CollabRoomConnectionSnapshot) => void): () => void;
  onDotBridgeUpdated(cb: (payload: Record<string, unknown>) => void): () => void;
  onDotProgress(cb: (payload: CollabDotProgressEvent) => void): () => void;
  onAgentStatus?(cb: (payload: CollabAgentStatusEvent) => void): () => void;
}

class TransportCollabRoomApi implements CollabRoomApiClient {
  private invoke<T>(command: string, request?: Record<string, unknown>): Promise<T> {
    const adapter = getTransportAdapter();
    return adapter.request<T>(command, request ? { request } : {});
  }

  listRooms(): Promise<CollabRoomSummary[]> {
    return this.invoke<CollabRoomSummary[]>('collab_list_rooms');
  }

  getRoom(params: CollabGetRoomParams): Promise<CollabRoomDetailResponse> {
    return this.invoke<CollabRoomDetailResponse>('collab_get_room', { ...params });
  }

  createRoom(params: CollabCreateRoomParams): Promise<CollabRoomSummary> {
    return this.invoke<CollabRoomSummary>('collab_create_room', { ...params });
  }

  createInvite(params: CollabCreateInviteParams): Promise<CreateInviteOutput> {
    return this.invoke<CreateInviteOutput>('collab_create_invite', { ...params });
  }

  joinRoom(params: CollabJoinRoomParams): Promise<CollabRoomSummary> {
    return this.invoke<CollabRoomSummary>('collab_join_room', { ...params });
  }

  leaveRoom(roomId: string): Promise<CollabRoomSummary> {
    return this.invoke<CollabRoomSummary>('collab_leave_room', { roomId });
  }

  sendMessage(params: CollabSendMessageParams): Promise<CollabTimelineItem> {
    return this.invoke<CollabTimelineItem>('collab_send_message', { ...params });
  }

  mountAgent(params: CollabMountAgentParams): Promise<CollabRoomSummary> {
    return this.invoke<CollabRoomSummary>('collab_mount_agent', { ...params });
  }

  unmountAgent(params: CollabUnmountAgentParams): Promise<CollabRoomSummary> {
    return this.invoke<CollabRoomSummary>('collab_unmount_agent', { ...params });
  }

  updateAgentTier(params: CollabUpdateAgentTierParams): Promise<CollabRoomSummary> {
    return this.invoke<CollabRoomSummary>('collab_update_agent_tier', { ...params });
  }

  renameRoom(params: CollabRenameRoomParams): Promise<CollabRoomSummary> {
    return this.invoke<CollabRoomSummary>('collab_rename_room', { ...params });
  }

  deleteRoom(params: CollabDeleteRoomParams): Promise<{ deleted: boolean; roomId: string }> {
    return this.invoke<{ deleted: boolean; roomId: string }>('collab_delete_room', { ...params });
  }

  cancelMention(params: CollabCancelMentionParams): Promise<{ cancelled: number | boolean }> {
    return this.invoke<{ cancelled: number | boolean }>('collab_cancel_mention', { ...params });
  }

  connectRoom(params: CollabConnectRoomParams): Promise<CollabRoomConnectionSnapshot> {
    return this.invoke<CollabRoomConnectionSnapshot>('collab_connect_room', { ...params });
  }

  removeMember(params: CollabRemoveMemberParams): Promise<CollabRoomSummary> {
    return this.invoke<CollabRoomSummary>('collab_remove_member', { ...params });
  }

  getDotBridgeStatus(): Promise<DotBridgeStatus> {
    return this.invoke<DotBridgeStatus>('collab_dot_bridge_status');
  }

  controlDotBridge(params: DotBridgeControlParams): Promise<DotBridgeStatus> {
    return this.invoke<DotBridgeStatus>('collab_dot_bridge_control', { ...params });
  }

  listDotEndpoints(): Promise<DotEndpointView[]> {
    return this.invoke<DotEndpointView[]>('collab_list_dot_endpoints');
  }

  upsertDotEndpoint(params: CollabUpsertDotEndpointParams): Promise<DotEndpointView> {
    return this.invoke<DotEndpointView>('collab_upsert_dot_endpoint', { ...params });
  }

  deleteDotEndpoint(params: CollabDeleteDotEndpointParams): Promise<DeleteDotEndpointOutput> {
    return this.invoke<DeleteDotEndpointOutput>('collab_delete_dot_endpoint', { ...params });
  }

  resetThreadHops(params: CollabResetThreadHopsParams): Promise<DotThreadHopsRecord> {
    return this.invoke<DotThreadHopsRecord>('collab_reset_thread_hops', { ...params });
  }

  getDotPromptTemplates(params?: CollabDotPromptTemplatesParams): Promise<DotPromptTemplate[]> {
    return this.invoke<DotPromptTemplate[]>(
      'collab_get_dot_prompt_templates',
      params ? { ...params } : undefined,
    );
  }

  // ---- Phase 2: practical dev-room RPC surface (aligned with Rust daemon-rpc wire contract) ----

  updatePlaybook(params: CollabUpdatePlaybookParams): Promise<CollabRoomSummary> {
    return this.invoke<CollabRoomSummary>('collab_update_playbook', { ...params });
  }

  itemOp(params: CollabItemOpParams): Promise<RoomItemView> {
    return this.invoke<RoomItemView>('collab_item_op', { ...params });
  }

  publishArtifact(params: CollabPublishArtifactParams): Promise<RoomArtifactView> {
    return this.invoke<RoomArtifactView>('collab_publish_artifact', { ...params });
  }

  worktreeStatus(params: CollabWorktreeStatusParams): Promise<RoomWorktreeView[]> {
    return this.invoke<RoomWorktreeView[]>('collab_worktree_status', { ...params });
  }

  getArtifactDiff(params: CollabGetArtifactDiffParams): Promise<CollabArtifactDiffResponse> {
    return this.invoke<CollabArtifactDiffResponse>('collab_get_artifact_diff', { ...params });
  }

  checkoutArtifactWorktree(
    params: CollabCheckoutArtifactWorktreeParams,
  ): Promise<RoomWorktreeView> {
    return this.invoke<RoomWorktreeView>('collab_checkout_artifact_worktree', { ...params });
  }

  handoffDispatch(params: CollabHandoffDispatchParams): Promise<RoomHandoffView> {
    return this.invoke<RoomHandoffView>('collab_handoff_dispatch', { ...params });
  }

  autopilotControl(params: CollabAutopilotControlParams): Promise<RoomAutopilotStateView> {
    return this.invoke<RoomAutopilotStateView>('collab_autopilot_control', { ...params });
  }

  onRoomUpdated(cb: (payload: { roomId: string }) => void): () => void {
    return api.listen<{ roomId: string }>(COLLAB_ROOM_UPDATED_EVENT, cb);
  }

  onMessage(cb: (item: CollabTimelineItem) => void): () => void {
    return api.listen<CollabTimelineItem>(COLLAB_MESSAGE_EVENT, cb);
  }

  onPresence(cb: (payload: { roomId: string; onlinePeers: PeerPresence[] }) => void): () => void {
    return api.listen<{ roomId: string; onlinePeers: PeerPresence[] }>(COLLAB_PRESENCE_EVENT, cb);
  }

  onConnection(cb: (snapshot: CollabRoomConnectionSnapshot) => void): () => void {
    return api.listen<CollabRoomConnectionSnapshot>(COLLAB_CONNECTION_EVENT, cb);
  }

  onDotBridgeUpdated(cb: (payload: Record<string, unknown>) => void): () => void {
    return api.listen<Record<string, unknown>>(COLLAB_DOT_BRIDGE_UPDATED_EVENT, cb);
  }

  onDotProgress(cb: (payload: CollabDotProgressEvent) => void): () => void {
    return api.listen<CollabDotProgressEvent>(COLLAB_DOT_PROGRESS_EVENT, cb);
  }

  onAgentStatus(cb: (payload: CollabAgentStatusEvent) => void): () => void {
    return api.listen<CollabAgentStatusEvent>(COLLAB_AGENT_STATUS_EVENT, cb);
  }
}

export const collabRoomApi: CollabRoomApiClient = new TransportCollabRoomApi();
