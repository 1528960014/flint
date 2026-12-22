import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Input,
  Portal,
  Select,
  StatusPill,
  type SelectOption,
  type SelectValue,
} from '@openbitfun/ui';
import {
  AlertTriangle,
  Bot,
  Cloud,
  Copy,
  GitBranch,
  Info,
  Lock,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  Sparkles,
  Trash2,
  Unlink,
  UserMinus,
  UserPlus,
  Users,
  X,
  Zap,
} from 'lucide-react';
import { SceneChromeContribution } from '@/app/components/SceneTopBar/SceneChrome';
import { useSceneChromeContext } from '@/app/components/SceneTopBar/sceneChromeContext';
import { useWorkbenchSnapStore } from '@/app/workbench/snap/workbenchSnapStore';
import { useOptionalWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { WorkspaceKind } from '@/shared/types/global-state';
import {
  collabRoomApi as defaultCollabRoomApi,
  type CollabRoomApiClient,
} from '@/infrastructure/api/service-api/CollabRoomAPI';
import type {
  CollabArtifactDiffResponse,
  CollabDotPromptTemplatesParams,
  CollabLiveAgentActivity,
  CollabRoomDetailResponse,
  CollabRoomSummary,
  CollabTimelineItem,
  CollabUpsertDotEndpointParams,
  DotBridgeControlParams,
  DotBridgeStatus,
  DotEndpointView,
  DotPromptTemplate,
  DotRolePreset,
  MentionTarget,
  MountedAgentInfo,
  RoomAccessTier,
  RoomAutopilotStateView,
  RoomItemStatus,
  RoomItemView,
  RoomWorktreeView,
} from './types';
import {
  avatarInitial,
  buildReplyPreview,
  extractError,
  formatRelativeActiveTime,
  resolveImplicitMentions,
  type CollabTranslate,
} from './collabRoomFormat';
import {
  buildDotMountParams,
  detectTrippedBreakerInTimeline,
  dotThreadPartitionKey,
  findMountedDotAgent,
  getMentionableAgents,
  isDotWebhookAgent,
  normalizeDotThreadKey,
  resolveDotSubscriptionState,
  resolveMountedDotRole,
  translateDotRolePreset,
  type DotSubscriptionUiState,
} from './collabDotHelpers';
import { CollabMessageList } from './CollabMessageList';
import { CollabComposer } from './CollabComposer';
import { CollabDotInspectorSection } from './CollabDotInspectorSection';
import {
  CollabAgentBadges,
} from './CollabAgentBadges';
import {
  CollabMountAgentPanel,
  type MountFormStateV2,
} from './CollabMountAgentPanel';
import { CollabAutopilotBar } from './CollabAutopilotBar';
import { CollabItemsBoard } from './CollabItemsBoard';
import { CollabPlaybookSection } from './CollabPlaybookSection';
import {
  isPhase2TimelineKind,
  normalizeWorktreeList,
  parseCapabilityTags,
} from './collabPhase2Helpers';
import { ACPClientAPI } from '@/infrastructure/api/service-api/ACPClientAPI';
import './CollabRoomWorkspace.scss';

export interface CollabRoomWorkspaceProps {
  api?: CollabRoomApiClient;
}

interface MountFormState extends MountFormStateV2 {}

const DEFAULT_MOUNT_FORM: MountFormState = {
  source: 'picker',
  assistantId: 'assistant-default',
  displayName: '',
  tier: 'read_only',
  offlineTier: 'observe',
  workspaceId: '',
  engineType: 'standard',
  acpClientId: '',
  capabilitiesInput: '',
  selfOwnedTrusted: false,
  allowProjectMemoryRead: false,
};

/** Sentinel option value that switches the mount form back to the raw-id input. */
const MOUNT_ASSISTANT_MANUAL = '__manual__';
const COPY_FEEDBACK_RESET_MS = 1600;
const COLLAB_DRAFTS_STORAGE_KEY = 'flint.collabRoom.drafts.v1';
const COLLAB_DEFAULT_RESPONDER_STORAGE_KEY = 'flint.collabRoom.defaultResponder.v1';
const TIMELINE_WINDOW_LIMIT = 200;

function loadStoredStringMap(storageKey: string): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage?.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.length > 0) result[k] = v;
    }
    return result;
  } catch {
    return {};
  }
}

function persistStoredStringMap(storageKey: string, map: Record<string, string>): void {
  if (typeof window === 'undefined') return;
  try {
    const nonEmpty: Record<string, string> = {};
    for (const [k, v] of Object.entries(map)) {
      if (v.length > 0) nonEmpty[k] = v;
    }
    window.localStorage?.setItem(storageKey, JSON.stringify(nonEmpty));
  } catch {
    // Storage quota or private browsing mode: ignore safely.
  }
}

function loadStoredDrafts(): Record<string, string> {
  return loadStoredStringMap(COLLAB_DRAFTS_STORAGE_KEY);
}

function persistStoredDrafts(drafts: Record<string, string>): void {
  persistStoredStringMap(COLLAB_DRAFTS_STORAGE_KEY, drafts);
}

function itemMatchesTopic(item: CollabTimelineItem, topic: string | null): boolean {
  if (topic === null) return true;
  const itemThread = item.threadId && item.threadId.trim().length > 0 ? item.threadId.trim() : 'main';
  return itemThread === topic;
}

function mergeTimelineItemIntoDetail(
  detail: CollabRoomDetailResponse,
  item: CollabTimelineItem,
  activeTopic: string | null,
): CollabRoomDetailResponse {
  if (!item || !item.payload || typeof item.payload !== 'object' || !item.kind) {
    return detail;
  }
  if (!itemMatchesTopic(item, activeTopic)) {
    return detail;
  }
  const existingIdx = detail.timeline.findIndex(existing => existing.eventId === item.eventId);
  const nextTimeline =
    existingIdx >= 0
      ? detail.timeline.map((existing, idx) => (idx === existingIdx ? item : existing))
      : [...detail.timeline, item].slice(-TIMELINE_WINDOW_LIMIT);

  let nextTopics = detail.topics;
  if (existingIdx < 0 && item.threadId && item.threadId.trim().length > 0) {
    const tid = item.threadId.trim();
    const tIdx = detail.topics.findIndex(tp => tp.threadId === tid);
    if (tIdx >= 0) {
      nextTopics = detail.topics.map((tp, idx) =>
        idx === tIdx
          ? {
              ...tp,
              messageCount: tp.messageCount + 1,
              latestEventId: item.eventId,
              latestHlc: item.hlc,
            }
          : tp,
      );
    } else {
      nextTopics = [
        ...detail.topics,
        {
          threadId: tid,
          messageCount: 1,
          latestEventId: item.eventId,
          latestHlc: item.hlc,
        },
      ];
    }
  }

  return {
    ...detail,
    summary: {
      ...detail.summary,
      updatedAt: Math.max(detail.summary.updatedAt, item.receivedAt),
    },
    topics: nextTopics,
    timeline: nextTimeline,
  };
}

function tierOptions(t: (key: string) => string): SelectOption[] {
  return [
    { value: 'observe', label: t('collabRoom.tiers.observe') },
    { value: 'read_only', label: t('collabRoom.tiers.readOnly') },
    { value: 'sandbox_write', label: t('collabRoom.badges.tierSandbox') },
    { value: 'privileged_with_approval', label: t('collabRoom.badges.tierPrivileged') },
  ];
}

interface LocalAssistantChoice {
  assistantId: string;
  displayName: string;
}

/** Phase 2: local project-repo choice for the mount/bar workspace pickers. */
interface LocalWorkspaceChoice {
  workspaceId: string;
  displayName: string;
}

/** Read-only ACP client registry entry (engineType `acp` mount source). */
interface AcpClientChoice {
  clientId: string;
  displayName: string;
  status: string;
}

export const CollabRoomWorkspace: React.FC<CollabRoomWorkspaceProps> = ({
  api = defaultCollabRoomApi,
}) => {
  const { t } = useTranslation('common');
  // Child lane components take a plain (key, options) translator; the cast is
  // the seam between i18next's overloaded TFunction and that narrow surface.
  const tr = useMemo(() => t as unknown as CollabTranslate, [t]);
  const roomTierOptions = useMemo(() => tierOptions(t), [t]);

  // Real local assistant list for the mount picker. useOptionalWorkspaceContext
  // returns null outside the app shell (standalone tests), which degrades the
  // picker to the raw assistant-id input without changing the submit contract.
  const workspaceCtx = useOptionalWorkspaceContext();
  const localAssistants = useMemo<LocalAssistantChoice[]>(() => {
    const list = workspaceCtx?.allAssistantWorkspacesList ?? [];
    return list
      .filter(w => w.workspaceKind === WorkspaceKind.Assistant)
      .map(w => ({
        assistantId: (w.assistantId || w.id).trim(),
        displayName: (w.identity?.name || w.name || w.assistantId || w.id).trim(),
      }))
      .filter(a => a.assistantId.length > 0);
  }, [workspaceCtx]);

  // Phase 2: local project repos (normal workspaces) bindable to room agents
  // for worktree isolation, artifact publishing, and diff inspection.
  const localWorkspaces = useMemo<LocalWorkspaceChoice[]>(() => {
    const list = workspaceCtx?.normalWorkspacesList ?? [];
    return list
      .filter(w => w.workspaceKind !== WorkspaceKind.Assistant)
      .map(w => ({
        workspaceId: w.id,
        displayName: w.name || w.rootPath,
      }))
      .filter(w => w.workspaceId.length > 0);
  }, [workspaceCtx]);

  // Scene chrome hosting: in the main shell the room identity, presence pill,
  // and inspector toggle hoist into the shared SceneTopBar
  // (SceneChromeContribution); standalone/snap rendering keeps a local topbar.
  const sceneChrome = useSceneChromeContext();
  const snapActive = useWorkbenchSnapStore(s => s.active);
  const hostedInShellTopBar = Boolean(sceneChrome && !snapActive);

  const [rooms, setRooms] = useState<CollabRoomSummary[]>([]);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [detailsByRoom, setDetailsByRoom] = useState<Record<string, CollabRoomDetailResponse>>({});
  const [globalErrorText, setGlobalErrorText] = useState<string>('');
  const [errorByRoom, setErrorByRoom] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState<boolean>(true);

  // Collapsible right inspector drawer: closed by default so the 768px reading
  // rail stays centered; the topbar button opens it on demand.
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(false);
  const [mountFormOpen, setMountFormOpen] = useState<boolean>(false);
  const [copiedRoomId, setCopiedRoomId] = useState<boolean>(false);
  const [roomSearchQuery, setRoomSearchQuery] = useState<string>('');
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  // Live agent streaming & Dot progress partitioned per room.
  const [liveActivityByRoom, setLiveActivityByRoom] = useState<
    Record<string, Record<string, CollabLiveAgentActivity>>
  >({});
  const [dotProgressByRoom, setDotProgressByRoom] = useState<Record<string, string | null>>({});

  // Host-local Dot Webhook bridge status & configured endpoints.
  const [dotBridgeStatus, setDotBridgeStatus] = useState<DotBridgeStatus | null>(null);
  const [dotEndpoints, setDotEndpoints] = useState<DotEndpointView[]>([]);
  const [dotBridgeBusy, setDotBridgeBusy] = useState<boolean>(false);
  // Partitioned per `(roomId, threadKey)` circuit-breaker state (P1-R11).
  const [trippedByThreadKey, setTrippedByThreadKey] = useState<Record<string, boolean>>({});
  const [resettingHopsByKey, setResettingHopsByKey] = useState<Record<string, boolean>>({});

  // Per-room partitioned UI state preventing cross-room draft/invite/mention/form/sending leakage (P1-R11).
  const [composerDraftsByRoom, setComposerDraftsByRoom] = useState<Record<string, string>>(
    () => loadStoredDrafts(),
  );
  const [defaultResponderByRoom, setDefaultResponderByRoom] = useState<Record<string, string>>(
    () => loadStoredStringMap(COLLAB_DEFAULT_RESPONDER_STORAGE_KEY),
  );
  const [mentionsByRoom, setMentionsByRoom] = useState<Record<string, MentionTarget[]>>({});
  const [invitesByRoom, setInvitesByRoom] = useState<Record<string, string>>({});
  const [copiedInviteByRoom, setCopiedInviteByRoom] = useState<Record<string, boolean>>({});
  const [selectedTopicByRoom, setSelectedTopicByRoom] = useState<Record<string, string | null>>({});
  const [mountFormByRoom, setMountFormByRoom] = useState<Record<string, MountFormState>>({});
  const [sendingByRoom, setSendingByRoom] = useState<Record<string, boolean>>({});
  const [replyToByRoom, setReplyToByRoom] = useState<Record<string, string | null>>({});

  // ---- Phase 2 practical dev-room state (per-room partitioned) ----
  const [centerTabByRoom, setCenterTabByRoom] = useState<
    Record<string, 'timeline' | 'items'>
  >({});
  const [worktreesByRoom, setWorktreesByRoom] = useState<Record<string, RoomWorktreeView[]>>({});
  const [selectedWorkspaceByRoom, setSelectedWorkspaceByRoom] = useState<Record<string, string>>({});
  const [autopilotBusyByRoom, setAutopilotBusyByRoom] = useState<Record<string, boolean>>({});
  const [playbookSavingByRoom, setPlaybookSavingByRoom] = useState<Record<string, boolean>>({});
  const [checkoutBusyByRoom, setCheckoutBusyByRoom] = useState<Record<string, boolean>>({});
  // Read-only ACP client registry for the `acp` engine mount source.
  const [acpClients, setAcpClients] = useState<AcpClientChoice[]>([]);

  // Busy guards & room management inline controls
  const [creatingRoom, setCreatingRoom] = useState<boolean>(false);
  const [joiningRoom, setJoiningRoom] = useState<boolean>(false);
  const [mountingAgent, setMountingAgent] = useState<boolean>(false);
  const [generatingInvite, setGeneratingInvite] = useState<boolean>(false);
  const [reconnecting, setReconnecting] = useState<boolean>(false);
  const [renamingRoom, setRenamingRoom] = useState<boolean>(false);
  const [renameDraft, setRenameDraft] = useState<string>('');
  const [roomActionBusy, setRoomActionBusy] = useState<boolean>(false);
  const [confirmRoomDanger, setConfirmRoomDanger] = useState<'leave' | 'delete' | null>(null);
  const [confirmRemoveDeviceId, setConfirmRemoveDeviceId] = useState<string | null>(null);
  const [modalErrorText, setModalErrorText] = useState<string>('');

  // Per-room request generation & draft version guards so Room A async work NEVER invalidates Room B (P1-R11).
  const selectedRoomIdRef = useRef<string | null>(null);
  const detailReqGenByRoomRef = useRef<Record<string, number>>({});
  const inviteReqGenByRoomRef = useRef<Record<string, number>>({});
  const draftVersionByRoomRef = useRef<Record<string, number>>({});
  const selectedTopicByRoomRef = useRef<Record<string, string | null>>({});
  const detailsByRoomRef = useRef<Record<string, CollabRoomDetailResponse>>({});
  const copyRoomIdTimerRef = useRef<number | null>(null);
  const copyInviteTimersRef = useRef<Record<string, number>>({});
  selectedRoomIdRef.current = selectedRoomId;
  selectedTopicByRoomRef.current = selectedTopicByRoom;
  detailsByRoomRef.current = detailsByRoom;

  // Global create/join room modal state
  const [mode, setMode] = useState<'none' | 'create' | 'join'>('none');
  const [newRoomName, setNewRoomName] = useState('');
  const [newRelayUrl, setNewRelayUrl] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [joinInviteUri, setJoinInviteUri] = useState('');
  const [joinDisplayName, setJoinDisplayName] = useState('');
  const modalSurfaceRef = useRef<HTMLDivElement>(null);

  const activeDetail = selectedRoomId ? (detailsByRoom[selectedRoomId] ?? null) : null;
  const activeDetailMatchesSelection =
    Boolean(selectedRoomId) && activeDetail?.summary.roomId === selectedRoomId;
  const errorText = (selectedRoomId ? errorByRoom[selectedRoomId] : '') || globalErrorText;
  const composerText = selectedRoomId ? (composerDraftsByRoom[selectedRoomId] ?? '') : '';
  const selectedMentions = selectedRoomId ? (mentionsByRoom[selectedRoomId] ?? []) : [];
  const generatedInvite = selectedRoomId ? (invitesByRoom[selectedRoomId] ?? '') : '';
  const copiedInvite = selectedRoomId ? Boolean(copiedInviteByRoom[selectedRoomId]) : false;
  const selectedTopic = selectedRoomId ? (selectedTopicByRoom[selectedRoomId] ?? null) : null;
  const sending = selectedRoomId ? Boolean(sendingByRoom[selectedRoomId]) : false;
  const replyTargetEventId = selectedRoomId ? (replyToByRoom[selectedRoomId] ?? null) : null;
  const mountForm = selectedRoomId
    ? (mountFormByRoom[selectedRoomId] ?? DEFAULT_MOUNT_FORM)
    : DEFAULT_MOUNT_FORM;

  const updateMountForm = (patch: Partial<MountFormState>) => {
    if (!selectedRoomId) return;
    const targetRoomId = selectedRoomId;
    setMountFormByRoom(prev => ({
      ...prev,
      [targetRoomId]: { ...(prev[targetRoomId] ?? DEFAULT_MOUNT_FORM), ...patch },
    }));
  };

  const loadRoomDetail = useCallback(
    async (roomId: string, threadId?: string | null) => {
      const reqGen = (detailReqGenByRoomRef.current[roomId] ?? 0) + 1;
      detailReqGenByRoomRef.current[roomId] = reqGen;
      try {
        const nextDetail = await api.getRoom({
          roomId,
          threadId: threadId ?? undefined,
          limit: 200,
        });
        // Drop stale response ONLY against this specific room's generation counter (P1-R11).
        if (detailReqGenByRoomRef.current[roomId] !== reqGen || nextDetail.summary.roomId !== roomId) {
          return;
        }
        setDetailsByRoom(prev => ({ ...prev, [roomId]: nextDetail }));
        setErrorByRoom(prev => (prev[roomId] ? { ...prev, [roomId]: '' } : prev));
      } catch (err) {
        if (detailReqGenByRoomRef.current[roomId] !== reqGen) {
          return;
        }
        const msg = extractError(err) || t('collabRoom.errors.loadDetailFailed');
        setErrorByRoom(prev => ({ ...prev, [roomId]: msg }));
      }
    },
    [api, t],
  );

  const loadRooms = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.listRooms();
      setRooms(list);
      setGlobalErrorText('');
      setSelectedRoomId(prev => {
        if (prev && list.some(r => r.roomId === prev)) return prev;
        return list[0]?.roomId ?? null;
      });
    } catch (err) {
      setGlobalErrorText(extractError(err) || t('collabRoom.errors.loadRoomsFailed'));
    } finally {
      setLoading(false);
    }
  }, [api, t]);

  const loadDotBridge = useCallback(async () => {
    try {
      const [status, endpoints] = await Promise.all([
        api.getDotBridgeStatus(),
        api.listDotEndpoints(),
      ]);
      setDotBridgeStatus(status);
      setDotEndpoints(endpoints);
    } catch {
      // Non-fatal: rooms stay usable even if Dot bridge storage is unavailable.
    }
  }, [api]);

  useEffect(() => {
    void loadRooms();
    void loadDotBridge();
  }, [loadRooms, loadDotBridge]);

  // Phase 2: read-only ACP client registry for the `acp` engine mount source.
  // Non-fatal: the engine select degrades to manual client-id entry on failure.
  useEffect(() => {
    let cancelled = false;
    void ACPClientAPI.getClients()
      .then(clients => {
        if (cancelled) return;
        setAcpClients(
          clients
            .filter(c => c.enabled)
            .map(c => ({
              clientId: c.id,
              displayName: c.name || c.id,
              status: c.status,
            })),
        );
      })
      .catch(() => {
        if (!cancelled) setAcpClients([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const interval = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => {
      window.clearInterval(interval);
      if (copyRoomIdTimerRef.current !== null) window.clearTimeout(copyRoomIdTimerRef.current);
      for (const timer of Object.values(copyInviteTimersRef.current)) {
        window.clearTimeout(timer);
      }
      copyInviteTimersRef.current = {};
    };
  }, []);

  // Reset per-room transient inspector confirm/rename states when switching rooms.
  useEffect(() => {
    setRenamingRoom(false);
    setConfirmRoomDanger(null);
    setConfirmRemoveDeviceId(null);
  }, [selectedRoomId]);

  useEffect(() => {
    if (!selectedRoomId) {
      return;
    }
    const topic = selectedTopicByRoomRef.current[selectedRoomId] ?? null;
    void loadRoomDetail(selectedRoomId, topic);
  }, [selectedRoomId, selectedTopic, loadRoomDetail]);

  useEffect(() => {
    const unsubRoom = api.onRoomUpdated(({ roomId }) => {
      void loadRooms();
      if (roomId === selectedRoomIdRef.current) {
        const topic = selectedTopicByRoomRef.current[roomId] ?? null;
        void loadRoomDetail(roomId, topic);
      }
    });
    const unsubMsg = api.onMessage(item => {
      // Incrementally patch cached room timeline instead of firing redundant
      // 200-message full reloads on every message arrival.
      const cached = detailsByRoomRef.current[item.roomId];
      if (cached) {
        const activeTopic = selectedTopicByRoomRef.current[item.roomId] ?? null;
        setDetailsByRoom(prev => {
          const current = prev[item.roomId];
          if (!current) return prev;
          return {
            ...prev,
            [item.roomId]: mergeTimelineItemIntoDetail(current, item, activeTopic),
          };
        });
      } else if (item.roomId === selectedRoomIdRef.current) {
        const topic = selectedTopicByRoomRef.current[item.roomId] ?? null;
        void loadRoomDetail(item.roomId, topic);
      }
      setRooms(prev =>
        prev.map(r =>
          r.roomId === item.roomId ? { ...r, updatedAt: Math.max(r.updatedAt, item.receivedAt) } : r,
        ),
      );
      // If an agent message just landed, clear its live streaming preview card.
      const data = item.payload?.data as Record<string, unknown> | undefined;
      const senderAgentId = typeof data?.senderAgentId === 'string' ? data.senderAgentId : null;
      if (senderAgentId) {
        setLiveActivityByRoom(prev => {
          const roomMap = prev[item.roomId];
          if (!roomMap || !roomMap[senderAgentId]) return prev;
          const nextRoomMap = { ...roomMap };
          delete nextRoomMap[senderAgentId];
          return { ...prev, [item.roomId]: nextRoomMap };
        });
      }
    });
    const unsubPresence = api.onPresence(({ roomId, onlinePeers }) => {
      setDetailsByRoom(prev => {
        const existing = prev[roomId];
        if (!existing) return prev;
        return {
          ...prev,
          [roomId]: { ...existing, connection: { ...existing.connection, onlinePeers } },
        };
      });
    });
    const unsubConn = api.onConnection(snapshot => {
      setDetailsByRoom(prev => {
        const existing = prev[snapshot.roomId];
        if (!existing) return prev;
        return {
          ...prev,
          [snapshot.roomId]: { ...existing, connection: snapshot },
        };
      });
    });
    const unsubDotBridge = api.onDotBridgeUpdated(() => {
      void loadDotBridge();
    });
    const unsubDotProgress = api.onDotProgress(evt => {
      const key = dotThreadPartitionKey(evt.roomId, evt.threadKey);
      if (evt.circuitTripped || evt.status === 'tripped') {
        setTrippedByThreadKey(prev => (prev[key] ? prev : { ...prev, [key]: true }));
      }
      const isTerminal =
        evt.status === 'completed' ||
        evt.status === 'done' ||
        evt.status === 'failed' ||
        evt.status === 'tripped' ||
        evt.status === 'idle';
      setDotProgressByRoom(prev => ({
        ...prev,
        [evt.roomId]: isTerminal ? null : (evt.summary || `${evt.endpointSlug}: ${evt.status}`),
      }));
      if (isTerminal && evt.roomId === selectedRoomIdRef.current) {
        const topic = selectedTopicByRoomRef.current[evt.roomId] ?? null;
        void loadRoomDetail(evt.roomId, topic);
      }
    });
    const unsubAgentStatus = api.onAgentStatus?.(evt => {
      setLiveActivityByRoom(prev => {
        const roomMap = prev[evt.roomId] ?? {};
        if (evt.status === 'idle' || evt.status === 'cancelled') {
          if (!roomMap[evt.roomAgentId]) return prev;
          const nextRoomMap = { ...roomMap };
          delete nextRoomMap[evt.roomAgentId];
          return { ...prev, [evt.roomId]: nextRoomMap };
        }
        const existing = roomMap[evt.roomAgentId];
        const fallbackAgent = detailsByRoomRef.current[evt.roomId]?.members
          .flatMap(m => m.mountedAgents)
          .find(a => a.roomAgentId === evt.roomAgentId);
        const displayName =
          evt.displayName || existing?.displayName || fallbackAgent?.displayName || evt.roomAgentId;
        const nextActivity: CollabLiveAgentActivity = {
          roomAgentId: evt.roomAgentId,
          displayName,
          status: evt.status,
          streamText:
            evt.status === 'thinking'
              ? ''
              : evt.status === 'streaming'
                ? (existing?.streamText ?? '') + (evt.delta ?? '')
                : (existing?.streamText ?? ''),
          toolName: evt.status === 'tool' ? evt.toolName : existing?.toolName,
          error: evt.status === 'error' ? (evt.error || t('collabRoom.errors.sendMessageFailed')) : undefined,
          updatedAt: Date.now(),
        };
        return {
          ...prev,
          [evt.roomId]: {
            ...roomMap,
            [evt.roomAgentId]: nextActivity,
          },
        };
      });
    });
    return () => {
      unsubRoom();
      unsubMsg();
      unsubPresence();
      unsubConn();
      unsubDotBridge();
      unsubDotProgress();
      unsubAgentStatus?.();
    };
  }, [api, loadRooms, loadRoomDetail, loadDotBridge, t]);

  const onlineDeviceIds = useMemo(() => {
    const ids = new Set<string>();
    if (activeDetail?.summary.localDeviceId) {
      ids.add(activeDetail.summary.localDeviceId);
    }
    for (const peer of activeDetail?.connection.onlinePeers ?? []) {
      if (peer.online) ids.add(peer.deviceId);
    }
    return ids;
  }, [activeDetail]);

  const allMountedAgents = useMemo<MountedAgentInfo[]>(() => {
    if (!activeDetail) return [];
    return activeDetail.members.filter(m => m.active).flatMap(m => m.mountedAgents);
  }, [activeDetail]);

  const mentionableAgents = useMemo<MountedAgentInfo[]>(
    () => getMentionableAgents(allMountedAgents),
    [allMountedAgents],
  );

  // Mounted agents paired with whether their owning device is this local one:
  // only local rows expose the tier control in the inspector.
  const mountedAgentRows = useMemo(() => {
    if (!activeDetail) return [];
    return activeDetail.members
      .filter(m => m.active)
      .flatMap(m =>
        m.mountedAgents.map(agent => ({
          agent,
          isLocal: m.deviceId === activeDetail.summary.localDeviceId,
        })),
      );
  }, [activeDetail]);

  const localMountedAgents = useMemo<MountedAgentInfo[]>(
    () => mountedAgentRows.filter(row => row.isLocal).map(row => row.agent),
    [mountedAgentRows],
  );

  const dotHealthByAgentId = useMemo<Record<string, DotSubscriptionUiState>>(() => {
    const result: Record<string, DotSubscriptionUiState> = {};
    for (const agent of allMountedAgents) {
      if (!isDotWebhookAgent(agent)) continue;
      if (!dotBridgeStatus) continue;
      if (!dotBridgeStatus.running) {
        result[agent.roomAgentId] = 'disconnected';
        continue;
      }
      const slug = (agent.endpointSlug ?? agent.assistantId).trim().toLowerCase();
      const matched = dotEndpoints.find(ep => ep.endpointSlug.trim().toLowerCase() === slug);
      result[agent.roomAgentId] = resolveDotSubscriptionState(matched?.subscription);
    }
    return result;
  }, [allMountedAgents, dotBridgeStatus, dotEndpoints]);

  const activeDotAgents = useMemo(
    () => mentionableAgents.filter(agent => isDotWebhookAgent(agent)),
    [mentionableAgents],
  );

  const dotBridgeNeedsAttention = useMemo(() => {
    if (activeDotAgents.length === 0 || !dotBridgeStatus) return null;
    if (!dotBridgeStatus.running) return 'bridge_stopped' as const;
    const hasDisconnected = activeDotAgents.some(
      agent => dotHealthByAgentId[agent.roomAgentId] === 'disconnected',
    );
    return hasDisconnected ? ('subscription_disconnected' as const) : null;
  }, [activeDotAgents, dotBridgeStatus, dotHealthByAgentId]);

  const activeDefaultResponderId = selectedRoomId ? (defaultResponderByRoom[selectedRoomId] ?? '') : '';
  const activeDefaultResponder = useMemo(
    () =>
      activeDefaultResponderId
        ? (mentionableAgents.find(a => a.roomAgentId === activeDefaultResponderId) ?? null)
        : null,
    [activeDefaultResponderId, mentionableAgents],
  );

  const handleToggleDefaultResponder = (agent: MountedAgentInfo) => {
    if (!selectedRoomId) return;
    const targetRoomId = selectedRoomId;
    setDefaultResponderByRoom(prev => {
      const nextId = prev[targetRoomId] === agent.roomAgentId ? '' : agent.roomAgentId;
      const next = { ...prev, [targetRoomId]: nextId };
      persistStoredStringMap(COLLAB_DEFAULT_RESPONDER_STORAGE_KEY, next);
      return next;
    });
  };

  const handleClearDefaultResponder = () => {
    if (!selectedRoomId) return;
    const targetRoomId = selectedRoomId;
    setDefaultResponderByRoom(prev => {
      if (!prev[targetRoomId]) return prev;
      const next = { ...prev, [targetRoomId]: '' };
      persistStoredStringMap(COLLAB_DEFAULT_RESPONDER_STORAGE_KEY, next);
      return next;
    });
  };

  const chatMessages = useMemo(() => {
    if (!activeDetail) return [];
    // Phase 2: artifact/handoff/system events ride the same timeline as chat
    // messages and render as dedicated cards inside the message list.
    return activeDetail.timeline.filter(
      item => item.kind === 'chat.message' || isPhase2TimelineKind(item.kind) || item.degraded,
    );
  }, [activeDetail]);

  const currentThreadPartitionKey = selectedRoomId
    ? dotThreadPartitionKey(selectedRoomId, selectedTopic)
    : null;
  const timelineIndicatesTrip = useMemo(
    () => detectTrippedBreakerInTimeline(chatMessages),
    [chatMessages],
  );
  const currentThreadTripped = Boolean(
    currentThreadPartitionKey &&
      (trippedByThreadKey[currentThreadPartitionKey] === true ||
        (trippedByThreadKey[currentThreadPartitionKey] !== false && timelineIndicatesTrip)),
  );
  const resettingCurrentHops = Boolean(
    currentThreadPartitionKey && resettingHopsByKey[currentThreadPartitionKey],
  );

  // Reply preview for the composer banner, resolved against the visible timeline.
  const replyTarget = useMemo(() => {
    if (!replyTargetEventId || !activeDetail || !activeDetailMatchesSelection) return null;
    return buildReplyPreview(
      { bodyMarkdown: '', replyToEventId: replyTargetEventId },
      eventId => chatMessages.find(item => item.eventId === eventId),
      activeDetail.members,
      activeDetail.summary.localDeviceId,
      tr,
    );
  }, [replyTargetEventId, activeDetail, activeDetailMatchesSelection, chatMessages, tr]);

  const activeLiveActivities = useMemo<CollabLiveAgentActivity[]>(() => {
    if (!selectedRoomId) return [];
    const roomMap = liveActivityByRoom[selectedRoomId];
    return roomMap ? Object.values(roomMap) : [];
  }, [selectedRoomId, liveActivityByRoom]);

  const activeDotProgressNote = selectedRoomId ? (dotProgressByRoom[selectedRoomId] ?? null) : null;

  const isAnyAgentBusy = useMemo(
    () =>
      activeLiveActivities.some(
        a => a.status === 'thinking' || a.status === 'streaming' || a.status === 'tool',
      ) || allMountedAgents.some(a => a.status === 'busy'),
    [activeLiveActivities, allMountedAgents],
  );

  const localMemberRecord = useMemo(
    () =>
      activeDetail?.members.find(m => m.deviceId === activeDetail.summary.localDeviceId) ?? null,
    [activeDetail],
  );
  const canManageRoomMembers =
    localMemberRecord?.role === 'owner' || localMemberRecord?.role === 'admin';

  const filteredRooms = useMemo(() => {
    const q = roomSearchQuery.trim().toLowerCase();
    if (!q) return rooms;
    return rooms.filter(
      r => r.name.toLowerCase().includes(q) || r.roomId.toLowerCase().includes(q),
    );
  }, [rooms, roomSearchQuery]);

  const handleDismissError = () => {
    if (selectedRoomId) {
      setErrorByRoom(prev => (prev[selectedRoomId] ? { ...prev, [selectedRoomId]: '' } : prev));
    }
    setGlobalErrorText('');
  };

  const handleDismissActivityError = (roomAgentId: string) => {
    if (!selectedRoomId) return;
    const targetRoomId = selectedRoomId;
    setLiveActivityByRoom(prev => {
      const roomMap = prev[targetRoomId];
      if (!roomMap || !roomMap[roomAgentId]) return prev;
      const nextRoomMap = { ...roomMap };
      delete nextRoomMap[roomAgentId];
      return { ...prev, [targetRoomId]: nextRoomMap };
    });
  };

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRoomName.trim() || creatingRoom) return;
    setCreatingRoom(true);
    setModalErrorText('');
    try {
      const created = await api.createRoom({
        name: newRoomName.trim(),
        relayUrls: newRelayUrl.trim() ? [newRelayUrl.trim()] : [],
        ownerDisplayName: ownerName.trim() || undefined,
      });
      setNewRoomName('');
      setNewRelayUrl('');
      setMode('none');
      setRooms(prev => [created, ...prev.filter(r => r.roomId !== created.roomId)]);
      selectedRoomIdRef.current = created.roomId;
      setSelectedRoomId(created.roomId);
      await loadRoomDetail(created.roomId, null);
    } catch (err) {
      const msg = extractError(err) || t('collabRoom.errors.createRoomFailed');
      setModalErrorText(msg);
      setGlobalErrorText(msg);
    } finally {
      setCreatingRoom(false);
    }
  };

  const handleJoinRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!joinInviteUri.trim() || joiningRoom) return;
    setJoiningRoom(true);
    setModalErrorText('');
    try {
      const joined = await api.joinRoom({
        inviteUri: joinInviteUri.trim(),
        displayName: joinDisplayName.trim() || t('collabRoom.defaultMemberName'),
      });
      setJoinInviteUri('');
      setJoinDisplayName('');
      setMode('none');
      setRooms(prev => [joined, ...prev.filter(r => r.roomId !== joined.roomId)]);
      selectedRoomIdRef.current = joined.roomId;
      setSelectedRoomId(joined.roomId);
      await loadRoomDetail(joined.roomId, null);
    } catch (err) {
      const msg = extractError(err) || t('collabRoom.errors.joinRoomFailed');
      setModalErrorText(msg);
      setGlobalErrorText(msg);
    } finally {
      setJoiningRoom(false);
    }
  };

  const scheduleInviteCopyReset = (targetRoomId: string) => {
    const existing = copyInviteTimersRef.current[targetRoomId];
    if (existing !== undefined) window.clearTimeout(existing);
    copyInviteTimersRef.current[targetRoomId] = window.setTimeout(() => {
      setCopiedInviteByRoom(prev => (prev[targetRoomId] ? { ...prev, [targetRoomId]: false } : prev));
      delete copyInviteTimersRef.current[targetRoomId];
    }, COPY_FEEDBACK_RESET_MS);
  };

  const handleGenerateInvite = async () => {
    if (!selectedRoomId || !activeDetailMatchesSelection || generatingInvite) return;
    const targetRoomId = selectedRoomId;
    const reqGen = (inviteReqGenByRoomRef.current[targetRoomId] ?? 0) + 1;
    inviteReqGenByRoomRef.current[targetRoomId] = reqGen;
    setGeneratingInvite(true);
    try {
      const out = await api.createInvite({
        roomId: targetRoomId,
        ttlSecs: 24 * 3600,
        shareHistory: true,
      });
      // Store under targetRoomId ONLY if request is still latest for that specific room (P1-R11).
      if (inviteReqGenByRoomRef.current[targetRoomId] !== reqGen || out.roomId !== targetRoomId) {
        return;
      }
      setInvitesByRoom(prev => ({ ...prev, [targetRoomId]: out.inviteUri }));
      setErrorByRoom(prev => (prev[targetRoomId] ? { ...prev, [targetRoomId]: '' } : prev));
      // One-shot flow: generating an invite also copies it, so the code never
      // dies inside the drawer. The explicit copy button remains as a retry.
      try {
        await navigator.clipboard?.writeText(out.inviteUri);
        if (inviteReqGenByRoomRef.current[targetRoomId] === reqGen) {
          setCopiedInviteByRoom(prev => ({ ...prev, [targetRoomId]: true }));
          scheduleInviteCopyReset(targetRoomId);
        }
      } catch {
        // Clipboard unavailable: keep the explicit copy button as the fallback.
      }
    } catch (err) {
      if (inviteReqGenByRoomRef.current[targetRoomId] === reqGen) {
        setErrorByRoom(prev => ({
          ...prev,
          [targetRoomId]: extractError(err) || t('collabRoom.errors.createInviteFailed'),
        }));
      }
    } finally {
      setGeneratingInvite(false);
    }
  };

  const handleCopyInvite = async () => {
    if (!selectedRoomId || !generatedInvite) return;
    const targetRoomId = selectedRoomId;
    try {
      await navigator.clipboard?.writeText(generatedInvite);
      setCopiedInviteByRoom(prev => ({ ...prev, [targetRoomId]: true }));
      scheduleInviteCopyReset(targetRoomId);
    } catch {
      setCopiedInviteByRoom(prev => ({ ...prev, [targetRoomId]: false }));
    }
  };

  const handleCopyRoomId = async () => {
    if (!activeDetail) return;
    try {
      await navigator.clipboard?.writeText(activeDetail.summary.roomId);
      setCopiedRoomId(true);
      if (copyRoomIdTimerRef.current !== null) window.clearTimeout(copyRoomIdTimerRef.current);
      copyRoomIdTimerRef.current = window.setTimeout(() => {
        setCopiedRoomId(false);
        copyRoomIdTimerRef.current = null;
      }, COPY_FEEDBACK_RESET_MS);
    } catch {
      setCopiedRoomId(false);
    }
  };

  const handleMountAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRoomId || !activeDetailMatchesSelection || !mountForm.assistantId.trim() || mountingAgent) {
      return;
    }
    const targetRoomId = selectedRoomId;
    const formSnapshot = { ...mountForm };
    setMountingAgent(true);
    try {
      await api.mountAgent({
        roomId: targetRoomId,
        assistantId: formSnapshot.assistantId.trim(),
        displayName: formSnapshot.displayName.trim() || formSnapshot.assistantId.trim(),
        accessTier: formSnapshot.tier,
        offlineAccessTier: formSnapshot.offlineTier,
        allowProjectMemoryRead: formSnapshot.allowProjectMemoryRead,
        workspaceId: formSnapshot.workspaceId || undefined,
        engineType: formSnapshot.engineType,
        acpClientId: formSnapshot.acpClientId.trim() || undefined,
        capabilities: parseCapabilityTags(formSnapshot.capabilitiesInput),
        selfOwnedTrusted: formSnapshot.selfOwnedTrusted,
      });
      // Clear ONLY targetRoomId's displayName without affecting another room's mount form (P1-R11).
      setMountFormByRoom(prev => ({
        ...prev,
        [targetRoomId]: { ...(prev[targetRoomId] ?? DEFAULT_MOUNT_FORM), displayName: '' },
      }));
      setMountFormOpen(false);
      if (selectedRoomIdRef.current === targetRoomId) {
        await loadRoomDetail(targetRoomId, selectedTopicByRoomRef.current[targetRoomId] ?? null);
      }
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.mountAgentFailed'),
      }));
    } finally {
      setMountingAgent(false);
    }
  };

  const handleUnmountAgent = async (agent: MountedAgentInfo) => {
    if (!selectedRoomId || !activeDetailMatchesSelection || !api.unmountAgent) return;
    const targetRoomId = selectedRoomId;
    try {
      await api.unmountAgent({
        roomId: targetRoomId,
        roomAgentId: agent.roomAgentId,
      });
      setMentionsByRoom(prev => ({
        ...prev,
        [targetRoomId]: (prev[targetRoomId] ?? []).filter(m => m.roomAgentId !== agent.roomAgentId),
      }));
      if (selectedRoomIdRef.current === targetRoomId) {
        await loadRoomDetail(targetRoomId, selectedTopicByRoomRef.current[targetRoomId] ?? null);
      }
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.unmountAgentFailed'),
      }));
    }
  };

  const handleCancelAgent = async (roomAgentId?: string) => {
    if (!selectedRoomId || !api.cancelMention) return;
    const targetRoomId = selectedRoomId;
    try {
      await api.cancelMention({ roomId: targetRoomId, roomAgentId });
      setLiveActivityByRoom(prev => {
        if (!roomAgentId) {
          return { ...prev, [targetRoomId]: {} };
        }
        const roomMap = prev[targetRoomId];
        if (!roomMap || !roomMap[roomAgentId]) return prev;
        const nextRoomMap = { ...roomMap };
        delete nextRoomMap[roomAgentId];
        return { ...prev, [targetRoomId]: nextRoomMap };
      });
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.cancelMentionFailed'),
      }));
    }
  };

  const handleRenameRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRoomId || !activeDetailMatchesSelection || !api.renameRoom || roomActionBusy) return;
    const nextName = renameDraft.trim();
    if (!nextName) return;
    const targetRoomId = selectedRoomId;
    setRoomActionBusy(true);
    try {
      const updated = await api.renameRoom({ roomId: targetRoomId, name: nextName });
      setRooms(prev => prev.map(r => (r.roomId === targetRoomId ? updated : r)));
      setDetailsByRoom(prev => {
        const current = prev[targetRoomId];
        if (!current) return prev;
        return { ...prev, [targetRoomId]: { ...current, summary: updated } };
      });
      setRenamingRoom(false);
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.renameRoomFailed'),
      }));
    } finally {
      setRoomActionBusy(false);
    }
  };

  const handleLeaveRoom = async () => {
    if (!selectedRoomId || !activeDetailMatchesSelection || roomActionBusy) return;
    const targetRoomId = selectedRoomId;
    setRoomActionBusy(true);
    setConfirmRoomDanger(null);
    try {
      await api.leaveRoom(targetRoomId);
      setRooms(prev => prev.filter(r => r.roomId !== targetRoomId));
      setDetailsByRoom(prev => {
        const next = { ...prev };
        delete next[targetRoomId];
        return next;
      });
      setSelectedRoomId(prev => {
        if (prev !== targetRoomId) return prev;
        const remaining = rooms.filter(r => r.roomId !== targetRoomId);
        return remaining[0]?.roomId ?? null;
      });
      setInspectorOpen(false);
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.leaveRoomFailed'),
      }));
    } finally {
      setRoomActionBusy(false);
    }
  };

  const handleDeleteRoom = async () => {
    if (!selectedRoomId || !activeDetailMatchesSelection || !api.deleteRoom || roomActionBusy) return;
    const targetRoomId = selectedRoomId;
    setRoomActionBusy(true);
    setConfirmRoomDanger(null);
    try {
      await api.deleteRoom({ roomId: targetRoomId });
      setRooms(prev => prev.filter(r => r.roomId !== targetRoomId));
      setDetailsByRoom(prev => {
        const next = { ...prev };
        delete next[targetRoomId];
        return next;
      });
      setSelectedRoomId(prev => {
        if (prev !== targetRoomId) return prev;
        const remaining = rooms.filter(r => r.roomId !== targetRoomId);
        return remaining[0]?.roomId ?? null;
      });
      setInspectorOpen(false);
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.deleteRoomFailed'),
      }));
    } finally {
      setRoomActionBusy(false);
    }
  };

  const handleRemoveMember = async (targetDeviceId: string) => {
    if (!selectedRoomId || !activeDetailMatchesSelection || roomActionBusy) return;
    const targetRoomId = selectedRoomId;
    setRoomActionBusy(true);
    setConfirmRemoveDeviceId(null);
    try {
      await api.removeMember({ roomId: targetRoomId, targetDeviceId });
      if (selectedRoomIdRef.current === targetRoomId) {
        await loadRoomDetail(targetRoomId, selectedTopicByRoomRef.current[targetRoomId] ?? null);
      }
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.removeMemberFailed'),
      }));
    } finally {
      setRoomActionBusy(false);
    }
  };

  const handleAssistantPickerChange = (value: SelectValue) => {
    const next = String(value);
    if (next === MOUNT_ASSISTANT_MANUAL) {
      updateMountForm({ source: 'manual' });
      return;
    }
    const picked = localAssistants.find(a => a.assistantId === next);
    updateMountForm({ source: 'picker', assistantId: next, displayName: picked?.displayName ?? '' });
  };

  const handleTierChange = async (
    agent: MountedAgentInfo,
    nextOnlineTier: RoomAccessTier,
  ) => {
    if (!selectedRoomId || !activeDetailMatchesSelection) return;
    const targetRoomId = selectedRoomId;
    try {
      await api.updateAgentTier({
        roomId: targetRoomId,
        roomAgentId: agent.roomAgentId,
        accessTier: nextOnlineTier,
        // Preserve independent offline tier instead of silently mirroring online tier (P1-13).
        offlineAccessTier: agent.offlineAccessTier,
      });
      if (selectedRoomIdRef.current === targetRoomId) {
        await loadRoomDetail(targetRoomId, selectedTopicByRoomRef.current[targetRoomId] ?? null);
      }
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.updateTierFailed'),
      }));
    }
  };

  const toggleMention = (agent: MountedAgentInfo) => {
    if (!selectedRoomId) return;
    const targetRoomId = selectedRoomId;
    draftVersionByRoomRef.current[targetRoomId] =
      (draftVersionByRoomRef.current[targetRoomId] ?? 0) + 1;
    setMentionsByRoom(prev => {
      const current = prev[targetRoomId] ?? [];
      const exists = current.some(m => m.roomAgentId === agent.roomAgentId);
      const next = exists
        ? current.filter(m => m.roomAgentId !== agent.roomAgentId)
        : [
            ...current,
            {
              roomAgentId: agent.roomAgentId,
              principalId: agent.principalId,
              displayName: agent.displayName,
            },
          ];
      return { ...prev, [targetRoomId]: next };
    });
  };

  const handleComposerChange = (value: string) => {
    if (!selectedRoomId) return;
    const targetRoomId = selectedRoomId;
    draftVersionByRoomRef.current[targetRoomId] =
      (draftVersionByRoomRef.current[targetRoomId] ?? 0) + 1;
    setComposerDraftsByRoom(prev => {
      const next = { ...prev, [targetRoomId]: value };
      persistStoredDrafts(next);
      return next;
    });
  };

  /** Sync a target picked from the @ popup: add-only variant of toggleMention. */
  const addMention = (agent: MountedAgentInfo) => {
    if (!selectedRoomId) return;
    const targetRoomId = selectedRoomId;
    draftVersionByRoomRef.current[targetRoomId] =
      (draftVersionByRoomRef.current[targetRoomId] ?? 0) + 1;
    setMentionsByRoom(prev => {
      const current = prev[targetRoomId] ?? [];
      if (current.some(m => m.roomAgentId === agent.roomAgentId)) return prev;
      return {
        ...prev,
        [targetRoomId]: [
          ...current,
          {
            roomAgentId: agent.roomAgentId,
            principalId: agent.principalId,
            displayName: agent.displayName,
          },
        ],
      };
    });
  };

  const setReplyTarget = (eventId: string | null) => {
    if (!selectedRoomId) return;
    const targetRoomId = selectedRoomId;
    draftVersionByRoomRef.current[targetRoomId] =
      (draftVersionByRoomRef.current[targetRoomId] ?? 0) + 1;
    setReplyToByRoom(prev => ({ ...prev, [targetRoomId]: eventId }));
  };

  const handleReplyToItem = (item: CollabTimelineItem) => {
    setReplyTarget(item.eventId);
  };

  const handleCancelReply = () => {
    setReplyTarget(null);
  };

  const handleTopicSelect = (threadId: string | null) => {
    if (!selectedRoomId) return;
    const targetRoomId = selectedRoomId;
    setSelectedTopicByRoom(prev => ({ ...prev, [targetRoomId]: threadId }));
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRoomId || !activeDetailMatchesSelection || !composerText.trim() || sending) {
      return;
    }
    const targetRoomId = selectedRoomId;
    const targetTopic = selectedTopicByRoomRef.current[targetRoomId] ?? null;
    const textToSend = composerText.trim();
    const explicitMentions = mentionsByRoom[targetRoomId] ?? [];
    const mentionsToSend = resolveImplicitMentions(
      textToSend,
      mentionableAgents,
      explicitMentions,
      activeDefaultResponder?.roomAgentId ?? null,
    );
    const replyToEventId = replyToByRoom[targetRoomId] ?? null;
    const sentDraftVersion = draftVersionByRoomRef.current[targetRoomId] ?? 0;

    setSendingByRoom(prev => ({ ...prev, [targetRoomId]: true }));
    try {
      const sentItem = await api.sendMessage({
        roomId: targetRoomId,
        threadId: targetTopic ?? undefined,
        bodyMarkdown: textToSend,
        mentions: mentionsToSend,
        replyToEventId: replyToEventId ?? undefined,
      });
      // Only clear draft, mentions & reply target if user has NOT edited the
      // composer while send was in-flight (P1-R11).
      if ((draftVersionByRoomRef.current[targetRoomId] ?? 0) === sentDraftVersion) {
        setComposerDraftsByRoom(prev => {
          const next = { ...prev, [targetRoomId]: '' };
          persistStoredDrafts(next);
          return next;
        });
        setMentionsByRoom(prev => ({ ...prev, [targetRoomId]: [] }));
        setReplyToByRoom(prev => ({ ...prev, [targetRoomId]: null }));
      }
      // Human messages automatically reset the backend hop counter for this thread.
      const sentKey = dotThreadPartitionKey(targetRoomId, targetTopic);
      setTrippedByThreadKey(prev => ({ ...prev, [sentKey]: false }));
      // Incrementally merge the returned message into local timeline immediately
      // without triggering a redundant 200-message full room refetch.
      if (sentItem && sentItem.eventId && detailsByRoomRef.current[targetRoomId]) {
        setDetailsByRoom(prev => {
          const current = prev[targetRoomId];
          if (!current) return prev;
          return {
            ...prev,
            [targetRoomId]: mergeTimelineItemIntoDetail(current, sentItem, targetTopic),
          };
        });
        setRooms(prev =>
          prev.map(r =>
            r.roomId === targetRoomId
              ? { ...r, updatedAt: Math.max(r.updatedAt, sentItem.receivedAt) }
              : r,
          ),
        );
      } else if (selectedRoomIdRef.current === targetRoomId) {
        await loadRoomDetail(targetRoomId, targetTopic);
      }
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.sendMessageFailed'),
      }));
    } finally {
      setSendingByRoom(prev => ({ ...prev, [targetRoomId]: false }));
    }
  };

  const handleReconnect = async () => {
    if (!selectedRoomId || !activeDetailMatchesSelection || reconnecting) return;
    const targetRoomId = selectedRoomId;
    setReconnecting(true);
    try {
      await api.connectRoom({ roomId: targetRoomId });
      if (selectedRoomIdRef.current === targetRoomId) {
        await loadRoomDetail(targetRoomId, selectedTopicByRoomRef.current[targetRoomId] ?? null);
      }
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.connectFailed'),
      }));
    } finally {
      setReconnecting(false);
    }
  };

  // ---- Dot Webhook Bridge handlers ----
  const handleControlDotBridge = async (params: DotBridgeControlParams) => {
    setDotBridgeBusy(true);
    try {
      const nextStatus = await api.controlDotBridge(params);
      setDotBridgeStatus(nextStatus);
      const endpoints = await api.listDotEndpoints();
      setDotEndpoints(endpoints);
      if (selectedRoomId) {
        setErrorByRoom(prev => (prev[selectedRoomId] ? { ...prev, [selectedRoomId]: '' } : prev));
      }
    } catch (err) {
      const msg = extractError(err) || t('collabRoom.dot.errors.bridgeControlFailed');
      if (selectedRoomId) {
        setErrorByRoom(prev => ({ ...prev, [selectedRoomId]: msg }));
      } else {
        setGlobalErrorText(msg);
      }
    } finally {
      setDotBridgeBusy(false);
    }
  };

  const handleUpsertDotEndpoint = async (
    params: CollabUpsertDotEndpointParams,
  ): Promise<DotEndpointView | null> => {
    const targetRoomId = selectedRoomId;
    try {
      const saved = await api.upsertDotEndpoint(params);
      await loadDotBridge();
      // If this Dot is already mounted in the currently selected room, keep room metadata in sync.
      if (targetRoomId && activeDetailMatchesSelection) {
        const existingMounted = findMountedDotAgent(localMountedAgents, saved.endpointSlug);
        if (existingMounted && existingMounted.accessTier !== 'observe') {
          await api.mountAgent(
            buildDotMountParams(
              targetRoomId,
              saved,
              undefined,
              existingMounted.accessTier === 'read_only' ? 'read_only' : 'observe',
              existingMounted.offlineAccessTier === 'read_only' ? 'read_only' : 'observe',
            ),
          );
          if (selectedRoomIdRef.current === targetRoomId) {
            await loadRoomDetail(targetRoomId, selectedTopicByRoomRef.current[targetRoomId] ?? null);
          }
        }
      }
      return saved;
    } catch (err) {
      const msg = extractError(err) || t('collabRoom.dot.errors.saveEndpointFailed');
      if (targetRoomId) {
        setErrorByRoom(prev => ({ ...prev, [targetRoomId]: msg }));
      } else {
        setGlobalErrorText(msg);
      }
      return null;
    }
  };

  const handleDeleteDotEndpoint = async (endpointSlug: string) => {
    const targetRoomId = selectedRoomId;
    try {
      await api.deleteDotEndpoint({ endpointSlug });
      await loadDotBridge();
      // If the deleted endpoint was actively mounted in this room, demote to observe so it leaves @ mentions.
      if (targetRoomId && activeDetailMatchesSelection) {
        const existingMounted = findMountedDotAgent(localMountedAgents, endpointSlug);
        if (existingMounted && existingMounted.accessTier !== 'observe') {
          await api.updateAgentTier({
            roomId: targetRoomId,
            roomAgentId: existingMounted.roomAgentId,
            accessTier: 'observe',
            offlineAccessTier: 'observe',
          });
          setMentionsByRoom(prev => ({
            ...prev,
            [targetRoomId]: (prev[targetRoomId] ?? []).filter(
              m => m.roomAgentId !== existingMounted.roomAgentId,
            ),
          }));
          if (selectedRoomIdRef.current === targetRoomId) {
            await loadRoomDetail(targetRoomId, selectedTopicByRoomRef.current[targetRoomId] ?? null);
          }
        }
      }
    } catch (err) {
      const msg = extractError(err) || t('collabRoom.dot.errors.deleteEndpointFailed');
      if (targetRoomId) {
        setErrorByRoom(prev => ({ ...prev, [targetRoomId]: msg }));
      } else {
        setGlobalErrorText(msg);
      }
    }
  };

  const handleSwitchDotRolePreset = async (
    endpoint: DotEndpointView,
    nextRole: DotRolePreset,
  ) => {
    const targetRoomId = selectedRoomId;
    try {
      const updated = await api.upsertDotEndpoint({
        endpointSlug: endpoint.endpointSlug,
        displayName: endpoint.displayName,
        rolePreset: nextRole,
        workspaceHint: endpoint.workspaceHint,
        branchHint: endpoint.branchHint,
        maxHops: endpoint.maxHops,
        enabled: endpoint.enabled,
      });
      await loadDotBridge();
      if (targetRoomId && activeDetailMatchesSelection) {
        const existingMounted = findMountedDotAgent(localMountedAgents, endpoint.endpointSlug);
        if (existingMounted && existingMounted.accessTier !== 'observe') {
          await api.mountAgent(
            buildDotMountParams(
              targetRoomId,
              updated,
              nextRole,
              'read_only',
              existingMounted.offlineAccessTier === 'read_only' ? 'read_only' : 'observe',
            ),
          );
          if (selectedRoomIdRef.current === targetRoomId) {
            await loadRoomDetail(targetRoomId, selectedTopicByRoomRef.current[targetRoomId] ?? null);
          }
        }
      }
    } catch (err) {
      const msg = extractError(err) || t('collabRoom.dot.errors.switchRoleFailed');
      if (targetRoomId) {
        setErrorByRoom(prev => ({ ...prev, [targetRoomId]: msg }));
      } else {
        setGlobalErrorText(msg);
      }
    }
  };

  const handleToggleMountDotEndpoint = async (
    endpoint: DotEndpointView,
    currentlyMounted: boolean,
  ) => {
    if (!selectedRoomId || !activeDetailMatchesSelection) return;
    const targetRoomId = selectedRoomId;
    try {
      const existingMounted = findMountedDotAgent(localMountedAgents, endpoint.endpointSlug);
      if (currentlyMounted && existingMounted) {
        await api.updateAgentTier({
          roomId: targetRoomId,
          roomAgentId: existingMounted.roomAgentId,
          accessTier: 'observe',
          offlineAccessTier: 'observe',
        });
        setMentionsByRoom(prev => ({
          ...prev,
          [targetRoomId]: (prev[targetRoomId] ?? []).filter(
            m => m.roomAgentId !== existingMounted.roomAgentId,
          ),
        }));
      } else {
        await api.mountAgent(buildDotMountParams(targetRoomId, endpoint));
      }
      if (selectedRoomIdRef.current === targetRoomId) {
        await loadRoomDetail(targetRoomId, selectedTopicByRoomRef.current[targetRoomId] ?? null);
      }
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.dot.errors.toggleMountFailed'),
      }));
    }
  };

  const handleResetThreadHops = async () => {
    if (!selectedRoomId || !activeDetailMatchesSelection) return;
    const targetRoomId = selectedRoomId;
    const targetTopic = selectedTopicByRoomRef.current[targetRoomId] ?? null;
    const threadKey = normalizeDotThreadKey(targetTopic);
    const partKey = dotThreadPartitionKey(targetRoomId, targetTopic);
    setResettingHopsByKey(prev => ({ ...prev, [partKey]: true }));
    try {
      await api.resetThreadHops({ roomId: targetRoomId, threadKey });
      setTrippedByThreadKey(prev => ({ ...prev, [partKey]: false }));
      setErrorByRoom(prev => (prev[targetRoomId] ? { ...prev, [targetRoomId]: '' } : prev));
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.dot.errors.resetHopsFailed'),
      }));
    } finally {
      setResettingHopsByKey(prev => ({ ...prev, [partKey]: false }));
    }
  };

  const handleFetchDotPromptTemplates = useCallback(
    (params: CollabDotPromptTemplatesParams): Promise<DotPromptTemplate[]> =>
      api.getDotPromptTemplates(params),
    [api],
  );

  // ---- Phase 2: practical dev-room handlers ----
  const activeCenterTab = selectedRoomId ? (centerTabByRoom[selectedRoomId] ?? 'timeline') : 'timeline';
  const activeWorktrees = selectedRoomId ? (worktreesByRoom[selectedRoomId] ?? []) : [];
  const activeWorktree = activeWorktrees[0] ?? null;
  const selectedWorkspaceId = selectedRoomId ? (selectedWorkspaceByRoom[selectedRoomId] ?? '') : '';
  const autopilotBusy = selectedRoomId ? Boolean(autopilotBusyByRoom[selectedRoomId]) : false;
  const playbookSaving = selectedRoomId ? Boolean(playbookSavingByRoom[selectedRoomId]) : false;
  const checkoutBusy = selectedRoomId ? Boolean(checkoutBusyByRoom[selectedRoomId]) : false;
  const activeAutopilot: RoomAutopilotStateView | null =
    activeDetail?.autopilot ?? null;
  const activeItems: RoomItemView[] = activeDetail?.items ?? [];
  const activePlaybook = activeDetail?.summary.playbook ?? null;

  const loadWorktreeStatus = useCallback(
    async (roomId: string, workspaceId?: string) => {
      if (!api.worktreeStatus) {
        setWorktreesByRoom(prev => ({ ...prev, [roomId]: [] }));
        return;
      }
      try {
        const raw = await api.worktreeStatus({ roomId, workspaceId: workspaceId || undefined });
        const list = normalizeWorktreeList(raw);
        setWorktreesByRoom(prev => ({ ...prev, [roomId]: list }));
      } catch {
        setWorktreesByRoom(prev => ({ ...prev, [roomId]: [] }));
      }
    },
    [api],
  );

  useEffect(() => {
    if (!selectedRoomId) return;
    void loadWorktreeStatus(selectedRoomId, selectedWorkspaceByRoom[selectedRoomId]);
  }, [selectedRoomId, selectedWorkspaceId, loadWorktreeStatus]);

  const handleWorkspaceChange = (workspaceId: string) => {
    if (!selectedRoomId) return;
    setSelectedWorkspaceByRoom(prev => ({ ...prev, [selectedRoomId]: workspaceId }));
  };

  const handleAutopilotControl = async (action: 'start' | 'pause' | 'resume' | 'stop') => {
    if (!selectedRoomId || !activeDetailMatchesSelection || autopilotBusy) return;
    const targetRoomId = selectedRoomId;
    setAutopilotBusyByRoom(prev => ({ ...prev, [targetRoomId]: true }));
    try {
      const nextState = await api.autopilotControl({ roomId: targetRoomId, action });
      if (nextState && nextState.autopilotRunId) {
        setDetailsByRoom(prev => {
          const current = prev[targetRoomId];
          if (!current) return prev;
          return { ...prev, [targetRoomId]: { ...current, autopilot: nextState } };
        });
      }
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.autopilotFailed'),
      }));
    } finally {
      setAutopilotBusyByRoom(prev => ({ ...prev, [targetRoomId]: false }));
    }
  };

  const handlePublishArtifact = async (params: {
    summary: string;
    workspaceId?: string;
    autoCommit: boolean;
    pushBranch: boolean;
  }) => {
    if (!selectedRoomId) throw new Error(t('collabRoom.errors.publishFailed'));
    const targetRoomId = selectedRoomId;
    const targetTopic = selectedTopicByRoomRef.current[targetRoomId] ?? null;
    const artifact = await api.publishArtifact({
      roomId: targetRoomId,
      workspaceId: params.workspaceId || undefined,
      threadId: targetTopic ?? undefined,
      summary: params.summary,
      autoCommit: params.autoCommit,
      pushBranch: params.pushBranch,
    });
    if (artifact && artifact.eventId) {
      setDetailsByRoom(prev => {
        const current = prev[targetRoomId];
        if (!current) return prev;
        const existing = current.artifacts ?? [];
        const idx = existing.findIndex(entry => entry.eventId === artifact.eventId);
        const nextArtifacts =
          idx >= 0
            ? existing.map((entry, i) => (i === idx ? artifact : entry))
            : [...existing, artifact];
        return { ...prev, [targetRoomId]: { ...current, artifacts: nextArtifacts } };
      });
    }
    if (selectedRoomIdRef.current === targetRoomId) {
      await loadRoomDetail(targetRoomId, targetTopic);
    }
  };

  const handleGetArtifactDiff = useCallback(
    async (eventId: string): Promise<CollabArtifactDiffResponse | null> => {
      if (!selectedRoomId || !api.getArtifactDiff) return null;
      const roomId = selectedRoomId;
      const detail = detailsByRoomRef.current[roomId];
      const artifact = detail?.artifacts?.find(a => a.eventId === eventId);
      const workspaceId =
        selectedWorkspaceByRoom[roomId] || localWorkspaces[0]?.workspaceId || '';
      if (!workspaceId) return null;
      try {
        return await api.getArtifactDiff({
          roomId,
          workspaceId,
          commitSha: artifact?.commitSha ?? undefined,
          branch: artifact?.branch ?? undefined,
        });
      } catch {
        return null;
      }
    },
    [api, selectedRoomId, selectedWorkspaceByRoom, localWorkspaces],
  );

  const handleCheckoutArtifact = async (eventId: string) => {
    if (!selectedRoomId || !activeDetailMatchesSelection || !api.checkoutArtifactWorktree) return;
    const roomId = selectedRoomId;
    const detail = detailsByRoomRef.current[roomId];
    const artifact = detail?.artifacts?.find(a => a.eventId === eventId);
    const workspaceId = selectedWorkspaceByRoom[roomId] || localWorkspaces[0]?.workspaceId || '';
    if (!workspaceId) {
      setErrorByRoom(prev => ({
        ...prev,
        [roomId]: t('collabRoom.errors.checkoutNeedsWorkspace'),
      }));
      return;
    }
    setCheckoutBusyByRoom(prev => ({ ...prev, [roomId]: true }));
    try {
      const worktree = await api.checkoutArtifactWorktree({
        roomId,
        workspaceId,
        commitSha: artifact?.commitSha ?? undefined,
        branch: artifact?.branch ?? undefined,
        label: artifact?.summary?.slice(0, 60),
      });
      setWorktreesByRoom(prev => {
        const current = prev[roomId] ?? [];
        const rest = current.filter(entry => entry.worktreeId !== worktree.worktreeId);
        return { ...prev, [roomId]: [worktree, ...rest] };
      });
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [roomId]: extractError(err) || t('collabRoom.errors.checkoutFailed'),
      }));
    } finally {
      setCheckoutBusyByRoom(prev => ({ ...prev, [roomId]: false }));
    }
  };

  const handleItemOp = async (params: {
    action: 'add' | 'assign' | 'status' | 'comment' | 'close';
    itemId?: string;
    title?: string;
    status?: RoomItemStatus;
    assignee?: string;
    note?: string;
  }) => {
    if (!selectedRoomId) return;
    const targetRoomId = selectedRoomId;
    try {
      const savedItem = await api.itemOp({ roomId: targetRoomId, ...params });
      if (savedItem && savedItem.itemId) {
        setDetailsByRoom(prev => {
          const current = prev[targetRoomId];
          if (!current) return prev;
          const existing = current.items ?? [];
          const idx = existing.findIndex(entry => entry.itemId === savedItem.itemId);
          const nextItems =
            idx >= 0
              ? existing.map((entry, i) => (i === idx ? savedItem : entry))
              : [...existing, savedItem];
          return { ...prev, [targetRoomId]: { ...current, items: nextItems } };
        });
      } else if (selectedRoomIdRef.current === targetRoomId) {
        await loadRoomDetail(targetRoomId, selectedTopicByRoomRef.current[targetRoomId] ?? null);
      }
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.itemOpFailed'),
      }));
      throw err;
    }
  };

  const handleDispatchHandoffFromItem = async (item: RoomItemView) => {
    if (!selectedRoomId || !activeDetailMatchesSelection) return;
    const targetRoomId = selectedRoomId;
    const assigneeAgent =
      (item.assignee
        ? allMountedAgents.find(
            a => a.displayName === item.assignee || a.roomAgentId === item.assignee,
          )
        : undefined) ?? mentionableAgents[0];
    if (!assigneeAgent) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: t('collabRoom.errors.handoffNeedsAgent'),
      }));
      return;
    }
    setAutopilotBusyByRoom(prev => ({ ...prev, [targetRoomId]: true }));
    try {
      const handoff = await api.handoffDispatch({
        roomId: targetRoomId,
        targetAgentId: assigneeAgent.roomAgentId || assigneeAgent.displayName,
        objective: item.title,
        expectedAction: '',
        doneCriteria: [],
        summary: item.assignee
          ? t('collabRoom.items.handoffSummaryAssigned', { assignee: item.assignee })
          : t('collabRoom.items.handoffSummary'),
      });
      if (handoff && handoff.handoffId) {
        setDetailsByRoom(prev => {
          const current = prev[targetRoomId];
          if (!current) return prev;
          const existing = current.handoffs ?? [];
          const idx = existing.findIndex(entry => entry.handoffId === handoff.handoffId);
          const nextHandoffs =
            idx >= 0
              ? existing.map((entry, i) => (i === idx ? handoff : entry))
              : [...existing, handoff];
          return { ...prev, [targetRoomId]: { ...current, handoffs: nextHandoffs } };
        });
      }
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.handoffFailed'),
      }));
    } finally {
      setAutopilotBusyByRoom(prev => ({ ...prev, [targetRoomId]: false }));
    }
  };

  const handleUpdatePlaybook = async (repoGuidePaths: string[], sharedRulesMarkdown: string) => {
    if (!selectedRoomId || !activeDetailMatchesSelection) return;
    const targetRoomId = selectedRoomId;
    setPlaybookSavingByRoom(prev => ({ ...prev, [targetRoomId]: true }));
    try {
      const updated = await api.updatePlaybook({
        roomId: targetRoomId,
        repoGuidePaths,
        sharedRulesMarkdown,
      });
      setDetailsByRoom(prev => {
        const current = prev[targetRoomId];
        if (!current) return prev;
        return { ...prev, [targetRoomId]: { ...current, summary: updated } };
      });
    } catch (err) {
      setErrorByRoom(prev => ({
        ...prev,
        [targetRoomId]: extractError(err) || t('collabRoom.errors.playbookFailed'),
      }));
    } finally {
      setPlaybookSavingByRoom(prev => ({ ...prev, [targetRoomId]: false }));
    }
  };

  const handleTabChange = (tab: 'timeline' | 'items') => {
    if (!selectedRoomId) return;
    setCenterTabByRoom(prev => ({ ...prev, [selectedRoomId]: tab }));
  };

  // ---- Single-track topbar cluster (shared SceneTopBar in hosted mode) ----
  const hasConfiguredRelay = Boolean(
    activeDetail?.connection.relayUrl ||
      (activeDetail?.summary.relayUrls && activeDetail.summary.relayUrls.length > 0),
  );
  const connected = Boolean(activeDetail?.connection.connected);
  const onlineCount = onlineDeviceIds.size;
  const topbarCluster = (
    <div className="collab-room-chrome" data-testid="collab-room-chrome">
      {activeDetail ? (
        <>
          <span
            className="collab-room-chrome__identity"
            title={t('collabRoom.e2eeSubtitle', { epoch: activeDetail.summary.currentEpoch })}
          >
            <span className="collab-room-chrome__lock" aria-hidden="true">
              <Lock size={12} />
            </span>
            <span className="collab-room-chrome__room-name">{activeDetail.summary.name}</span>
          </span>
          <span className="collab-room-chrome__meta">
            <Users size={13} aria-hidden="true" />
            <span>{t('collabRoom.chrome.onlineCount', { count: onlineCount })}</span>
          </span>
          {!hasConfiguredRelay ? (
            <StatusPill tone="neutral" data-testid="collab-connection-local">
              {t('collabRoom.connection.localMode')}
            </StatusPill>
          ) : (
            <StatusPill tone={connected ? 'success' : 'warning'}>
              {connected
                ? t('collabRoom.connection.connected')
                : t('collabRoom.connection.disconnected')}
            </StatusPill>
          )}
          {hasConfiguredRelay && !connected && (
            <Button
              size="sm"
              variant="quiet"
              disabled={!activeDetailMatchesSelection || reconnecting}
              onClick={() => void handleReconnect()}
            >
              <RefreshCw size={12} aria-hidden="true" />
              <span>{t('collabRoom.actions.reconnect')}</span>
            </Button>
          )}
          <span className="collab-room-chrome__spacer" aria-hidden="true" />
          <Button
            size="sm"
            variant="quiet"
            disabled={!activeDetailMatchesSelection}
            onClick={() => {
              setInspectorOpen(true);
              void handleGenerateInvite();
            }}
            title={t('collabRoom.actions.generateInvite')}
          >
            <UserPlus size={13} aria-hidden="true" />
            <span>{t('collabRoom.chrome.invite')}</span>
          </Button>
          <Button
            size="sm"
            variant={inspectorOpen ? 'secondary' : 'quiet'}
            aria-pressed={inspectorOpen}
            data-testid="collab-inspector-toggle"
            onClick={() => setInspectorOpen(v => !v)}
            title={inspectorOpen
              ? t('collabRoom.chrome.closeInspector')
              : t('collabRoom.chrome.openInspector')}
          >
            <Info size={13} aria-hidden="true" />
            <span>{t('collabRoom.chrome.roomInfo')}</span>
          </Button>
        </>
      ) : (
        <span className="collab-room-chrome__meta">{t('collabRoom.title')}</span>
      )}
    </div>
  );

  // Mount form assistant picker: with a local assistant list the DS Select
  // fills assistantId + default displayName; a manual fallback keeps the raw
  // assistant-id input 100% compatible in list-less / test environments.
  // (Phase 2: the picker itself lives inside CollabMountAgentPanel.)

  return (
    <div
      className={`collab-room${inspectorOpen ? ' collab-room--inspector-open' : ''}`}
      data-testid="collab-room-workspace"
    >
      {hostedInShellTopBar ? (
        <SceneChromeContribution sceneId="collab-room">{topbarCluster}</SceneChromeContribution>
      ) : (
        /* Fallback local topbar when rendered outside the main shell (snap multi-pane / standalone tests) */
        <header className="collab-room__topbar" data-openbitfun-scene="collab-room" data-openbitfun-part="topbar">{topbarCluster}</header>
      )}

      {/* Left Pane: Rooms & Members */}
      <aside className="collab-room__pane collab-room__pane--left" data-openbitfun-scene="collab-room" data-openbitfun-part="sidebar">
        <div className="collab-room__section-head">
          <h2 className="collab-room__heading">{t('collabRoom.title')}</h2>
          <Button
            size="sm"
            variant="quiet"
            onClick={() => void loadRooms()}
            aria-label={t('collabRoom.actions.refresh')}
          >
            <RefreshCw size={14} />
          </Button>
        </div>

        <div className="collab-room__actions">
          <Button
            size="sm"
            variant="primary"
            className="collab-room__action-fill"
            onClick={() => {
              setModalErrorText('');
              setMode('create');
            }}
          >
            <Plus size={14} aria-hidden="true" />
            <span>{t('collabRoom.actions.createRoom')}</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="collab-room__action-fill"
            onClick={() => {
              setModalErrorText('');
              setMode('join');
            }}
          >
            <UserPlus size={14} aria-hidden="true" />
            <span>{t('collabRoom.actions.joinRoom')}</span>
          </Button>
        </div>

        {rooms.length > 3 && (
          <div className="collab-room__rail-search">
            <Input
              value={roomSearchQuery}
              onChange={e => setRoomSearchQuery(e.target.value)}
              placeholder={t('collabRoom.forms.searchRoomsPlaceholder')}
              aria-label={t('collabRoom.forms.searchRoomsPlaceholder')}
            />
          </div>
        )}

        <div className="collab-room__scroll collab-room__scroll--rail">
          {filteredRooms.length > 0 ? (
            <ul className="collab-room__room-list">
              {filteredRooms.map(room => {
                const isActive = room.roomId === selectedRoomId;
                return (
                  <li key={room.roomId}>
                    <button
                      type="button"
                      className={`collab-room__room-item${isActive ? ' collab-room__room-item--active' : ''}`}
                      aria-current={isActive ? 'true' : undefined}
                      onClick={() => {
                        selectedRoomIdRef.current = room.roomId;
                        setSelectedRoomId(room.roomId);
                      }}
                    >
                      <span
                        className={`collab-room__room-badge${isActive ? ' collab-room__room-badge--active' : ''}`}
                        aria-hidden="true"
                      >
                        {avatarInitial(room.name)}
                      </span>
                      <span className="collab-room__room-body">
                        <span className="collab-room__room-name">{room.name}</span>
                        <span className="collab-room__room-meta">
                          <Users size={11} aria-hidden="true" />
                          <span>{t('collabRoom.memberCount', { count: room.memberCount })}</span>
                          <span aria-hidden="true">·</span>
                          <span>{formatRelativeActiveTime(room.updatedAt, nowTick, tr)}</span>
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="collab-room__rail-empty">{t('collabRoom.roster.noRooms')}</p>
          )}

          {activeDetail && (
            <section className="collab-room__roster" aria-label={t('collabRoom.membersHeading')}>
              <div className="collab-room__roster-head">
                <span className="collab-room__roster-title">
                  <Users size={12} aria-hidden="true" />
                  <span>{t('collabRoom.membersHeading')}</span>
                </span>
                <button
                  type="button"
                  className="collab-room__action-btn"
                  data-testid="collab-roster-mount-quick"
                  title={t('collabRoom.inspector.expandMountForm')}
                  aria-label={t('collabRoom.inspector.expandMountForm')}
                  onClick={() => {
                    setInspectorOpen(true);
                    setMountFormOpen(true);
                  }}
                >
                  <Plus size={13} aria-hidden="true" />
                </button>
              </div>
              <div className="collab-room__roster-list">
                {activeDetail.members
                  .filter(m => m.active)
                  .map(member => {
                    const isOnline = onlineDeviceIds.has(member.deviceId);
                    const isLocal = member.deviceId === activeDetail.summary.localDeviceId;
                    return (
                      <div key={member.deviceId} className="collab-room__member-card">
                        <div className="collab-room__member-head">
                          <span className="collab-room__member-identity">
                            <span
                              className={`collab-room__avatar-dot${isOnline ? ' collab-room__avatar-dot--online' : ' collab-room__avatar-dot--offline'}`}
                              aria-hidden="true"
                            >
                              {avatarInitial(member.displayName)}
                            </span>
                            <strong className="collab-room__member-name">{member.displayName}</strong>
                            {isLocal && (
                              <span className="collab-room__self-chip">
                                {t('collabRoom.message.selfBadge')}
                              </span>
                            )}
                          </span>
                          <span className="collab-room__agent-controls">
                            <StatusPill tone={isOnline ? 'success' : 'neutral'}>
                              {isOnline
                                ? t('collabRoom.presence.online')
                                : t('collabRoom.presence.offline')}
                            </StatusPill>
                            {canManageRoomMembers && !isLocal && (
                              confirmRemoveDeviceId === member.deviceId ? (
                                <span className="collab-room__danger-inline">
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    disabled={roomActionBusy}
                                    data-testid={`collab-remove-member-confirm-${member.deviceId}`}
                                    onClick={() => void handleRemoveMember(member.deviceId)}
                                  >
                                    {t('collabRoom.actions.confirmRemoveMember')}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="quiet"
                                    disabled={roomActionBusy}
                                    onClick={() => setConfirmRemoveDeviceId(null)}
                                  >
                                    {t('collabRoom.actions.cancel')}
                                  </Button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  className="collab-room__action-btn"
                                  data-testid={`collab-remove-member-${member.deviceId}`}
                                  aria-label={t('collabRoom.actions.removeMember')}
                                  title={t('collabRoom.actions.removeMember')}
                                  onClick={() => setConfirmRemoveDeviceId(member.deviceId)}
                                >
                                  <UserMinus size={12} aria-hidden="true" />
                                </button>
                              )
                            )}
                          </span>
                        </div>
                        {member.mountedAgents.length > 0 && (
                          <div className="collab-room__member-agents">
                            {member.mountedAgents.map(agent => {
                              const isDot = isDotWebhookAgent(agent);
                              const canDefault = agent.accessTier !== 'observe';
                              const isDefault = activeDefaultResponder?.roomAgentId === agent.roomAgentId;
                              const dotHealth = isDot ? dotHealthByAgentId[agent.roomAgentId] : undefined;
                              return (
                                <div
                                  key={agent.roomAgentId}
                                  title={agent.roomAgentId}
                                  className={`collab-room__agent-row${isDot ? ' collab-room__agent-row--dot' : ' collab-room__agent-row--local'}${isDefault ? ' collab-room__agent-row--default' : ''}`}
                                >
                                  <div className="collab-room__agent-top">
                                    <span className="collab-room__agent-name">
                                      <span
                                        className={`collab-room__agent-glyph${isDot ? ' collab-room__agent-glyph--dot' : ' collab-room__agent-glyph--local'}`}
                                        aria-hidden="true"
                                      >
                                        {isDot ? <Cloud size={11} /> : <Bot size={11} />}
                                      </span>
                                      <span className="collab-room__agent-label">{agent.displayName}</span>
                                      {dotHealth && (
                                        <span
                                          className={`collab-room__health-dot is-${dotHealth}`}
                                          title={t(
                                            dotHealth === 'active'
                                              ? 'collabRoom.dot.subscription.active'
                                              : dotHealth === 'expiring_soon'
                                                ? 'collabRoom.dot.subscription.expiringSoon'
                                                : 'collabRoom.dot.subscription.disconnected',
                                          )}
                                        />
                                      )}
                                    </span>
                                    {canDefault && (
                                      <button
                                        type="button"
                                        className={`collab-room__default-toggle${isDefault ? ' is-active' : ''}`}
                                        data-testid={`collab-default-responder-${agent.roomAgentId}`}
                                        aria-pressed={isDefault}
                                        title={
                                          isDefault
                                            ? t('collabRoom.roster.unsetDefaultResponder')
                                            : t('collabRoom.roster.setDefaultResponder')
                                        }
                                        onClick={() => handleToggleDefaultResponder(agent)}
                                      >
                                        <Zap size={11} aria-hidden="true" />
                                      </button>
                                    )}
                                  </div>
                                  <div className="collab-room__agent-foot">
                                    {isDot && (
                                      <span className="collab-room__dot-role-chip">
                                        {translateDotRolePreset(resolveMountedDotRole(agent), tr)}
                                      </span>
                                    )}
                                    <CollabAgentBadges agent={agent} t={tr} compact hideTier={isLocal} />
                                    {isLocal && (
                                      <div className="collab-room__roster-tier-select">
                                        <Select
                                          size="sm"
                                          aria-label={t('collabRoom.tiers.selectAria', {
                                            name: agent.displayName,
                                          })}
                                          value={agent.accessTier}
                                          options={roomTierOptions}
                                          onValueChange={value =>
                                            void handleTierChange(agent, value as RoomAccessTier)
                                          }
                                        />
                                      </div>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            </section>
          )}
        </div>
      </aside>

      {/* Center Pane: Encrypted Chat Timeline, Topic Filter & @Agent Composer */}
      <main className="collab-room__pane collab-room__pane--center" data-openbitfun-scene="collab-room" data-openbitfun-part="timeline">
        {errorText && (
          <div className="collab-room__notice" role="alert">
            <span className="collab-room__notice-text">{errorText}</span>
            <button
              type="button"
              className="collab-room__action-btn"
              aria-label={t('collabRoom.actions.dismiss')}
              onClick={handleDismissError}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        )}

        {activeDetail ? (
          <>
            <div className="collab-room__stage-header">
              <div className="collab-room__stage-nav">
                <div className="collab-room__center-tabs" role="tablist" data-testid="collab-center-tabs">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeCenterTab === 'timeline'}
                    className={`collab-room__center-tab${activeCenterTab === 'timeline' ? ' collab-room__center-tab--active' : ''}`}
                    data-testid="collab-tab-timeline"
                    onClick={() => handleTabChange('timeline')}
                  >
                    {t('collabRoom.tabs.timeline')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeCenterTab === 'items'}
                    className={`collab-room__center-tab${activeCenterTab === 'items' ? ' collab-room__center-tab--active' : ''}`}
                    data-testid="collab-tab-items"
                    onClick={() => handleTabChange('items')}
                  >
                    {t('collabRoom.tabs.items')}
                    {activeItems.length > 0 && (
                      <span className="collab-room__center-tab-count">{activeItems.length}</span>
                    )}
                  </button>
                </div>

                {activeDetail.topics.length > 0 && activeCenterTab === 'timeline' && (
                  <div className="collab-room__topic-strip" data-testid="collab-topic-filter">
                    <span className="collab-room__topic-divider" aria-hidden="true" />
                    <button
                      type="button"
                      className={`collab-room__topic-pill${selectedTopic === null ? ' is-selected' : ''}`}
                      onClick={() => handleTopicSelect(null)}
                    >
                      {t('collabRoom.topics.all')}
                    </button>
                    {activeDetail.topics.map(topic => (
                      <button
                        key={topic.threadId}
                        type="button"
                        className={`collab-room__topic-pill${selectedTopic === topic.threadId ? ' is-selected' : ''}`}
                        onClick={() => handleTopicSelect(topic.threadId)}
                      >
                        <span>#{topic.threadId}</span>
                        <span className="collab-room__topic-count">{topic.messageCount}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <CollabAutopilotBar
                autopilot={activeAutopilot}
                worktree={activeWorktree}
                worktrees={activeWorktrees}
                workspaces={localWorkspaces}
                selectedWorkspaceId={selectedWorkspaceId}
                busy={autopilotBusy || !activeDetailMatchesSelection}
                t={tr}
                onWorkspaceChange={handleWorkspaceChange}
                onAutopilotControl={action => void handleAutopilotControl(action)}
                onPublishArtifact={handlePublishArtifact}
                onGuideBindWorkspace={() => {
                  setInspectorOpen(true);
                  setMountFormOpen(true);
                }}
              />
            </div>

            {dotBridgeNeedsAttention && (
              <div
                className="collab-room__dot-health-banner"
                role="status"
                data-testid="collab-dot-health-banner"
              >
                <span className="collab-room__dot-health-text">
                  <Cloud size={13} aria-hidden="true" />
                  <span>
                    {dotBridgeNeedsAttention === 'bridge_stopped'
                      ? t('collabRoom.dot.health.bridgeStoppedNotice')
                      : t('collabRoom.dot.health.subscriptionDisconnectedNotice')}
                  </span>
                </span>
                <span className="collab-room__dot-health-actions">
                  {dotBridgeNeedsAttention === 'bridge_stopped' && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={dotBridgeBusy}
                      data-testid="collab-dot-health-start"
                      onClick={() => void handleControlDotBridge({ action: 'start' })}
                    >
                      {t('collabRoom.dot.bridge.start')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="quiet"
                    onClick={() => setInspectorOpen(true)}
                  >
                    {t('collabRoom.dot.health.openSettings')}
                  </Button>
                </span>
              </div>
            )}

            {currentThreadTripped && (
              <div
                className="collab-room__hop-banner"
                role="status"
                data-testid="collab-hop-breaker-banner"
              >
                <span className="collab-room__hop-banner-text">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>{t('collabRoom.dot.hops.trippedNotice')}</span>
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!activeDetailMatchesSelection || resettingCurrentHops}
                  data-testid="collab-hop-breaker-reset"
                  onClick={() => void handleResetThreadHops()}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  <span>{t('collabRoom.dot.hops.resetAction')}</span>
                </Button>
              </div>
            )}

            {activeCenterTab === 'timeline' ? (
              <>
                <CollabMessageList
                  key={selectedRoomId ?? 'none'}
                  items={chatMessages}
                  members={activeDetail.members}
                  localDeviceId={activeDetail.summary.localDeviceId}
                  mountedAgents={allMountedAgents}
                  liveActivities={activeLiveActivities}
                  dotProgressNote={activeDotProgressNote}
                  roomName={activeDetail.summary.name}
                  t={tr}
                  onReply={handleReplyToItem}
                  onCancelAgent={api.cancelMention ? id => void handleCancelAgent(id) : undefined}
                  onDismissActivityError={handleDismissActivityError}
                  onGetArtifactDiff={handleGetArtifactDiff}
                  onCheckoutArtifact={eventId => void handleCheckoutArtifact(eventId)}
                  checkoutBusy={checkoutBusy}
                />

                <CollabComposer
                  key={`composer-${selectedRoomId ?? 'none'}`}
                  value={composerText}
                  mentions={selectedMentions}
                  mountedAgents={mentionableAgents}
                  sending={sending}
                  canSubmit={activeDetailMatchesSelection}
                  isAgentBusy={isAnyAgentBusy}
                  replyTarget={replyTarget}
                  defaultResponder={activeDefaultResponder}
                  dotHealthByAgentId={dotHealthByAgentId}
                  t={tr}
                  onChange={handleComposerChange}
                  onToggleMention={toggleMention}
                  onMentionPicked={addMention}
                  onClearDefaultResponder={handleClearDefaultResponder}
                  onCancelReply={handleCancelReply}
                  onStopAgents={api.cancelMention ? () => void handleCancelAgent() : undefined}
                  onSubmit={e => void handleSendMessage(e)}
                />
              </>
            ) : (
              <CollabItemsBoard
                items={activeItems}
                mountedAgents={allMountedAgents}
                t={tr}
                disabled={!activeDetailMatchesSelection || autopilotBusy}
                onItemOp={handleItemOp}
                onDispatchHandoff={item => void handleDispatchHandoffFromItem(item)}
              />
            )}
          </>
        ) : (
          <div className="collab-room__empty">
            {selectedRoomId && errorText ? (
              <div className="collab-room__retry-box" data-testid="collab-detail-retry">
                <span className="collab-room__subhead">{errorText}</span>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void loadRoomDetail(selectedRoomId, selectedTopic)}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>{t('collabRoom.actions.retry')}</span>
                </Button>
              </div>
            ) : loading || selectedRoomId ? (
              <span className="collab-room__loading-label">{t('app.loading')}</span>
            ) : (
              <section className="collab-room__welcome-card" data-testid="collab-welcome-card">
                <div className="collab-room__welcome-hero">
                  <span className="collab-room__welcome-icon" aria-hidden="true">
                    <Lock size={20} />
                  </span>
                  <h2 className="collab-room__welcome-title">
                    {t('collabRoom.welcome.title')}
                  </h2>
                  <p className="collab-room__welcome-subtitle">
                    {t('collabRoom.welcome.subtitle')}
                  </p>
                  <p className="collab-room__welcome-caption">
                    {t('collabRoom.emptySelection')}
                  </p>
                </div>
                <div className="collab-room__welcome-features">
                  <div className="collab-room__welcome-feature">
                    <span className="collab-room__welcome-feature-icon" aria-hidden="true">
                      <Lock size={14} />
                    </span>
                    <div className="collab-room__welcome-feature-copy">
                      <span className="collab-room__welcome-feature-title">
                        {t('collabRoom.welcome.featureE2eeTitle')}
                      </span>
                      <span className="collab-room__welcome-feature-desc">
                        {t('collabRoom.welcome.featureE2eeDesc')}
                      </span>
                    </div>
                  </div>
                  <div className="collab-room__welcome-feature">
                    <span className="collab-room__welcome-feature-icon" aria-hidden="true">
                      <Shield size={14} />
                    </span>
                    <div className="collab-room__welcome-feature-copy">
                      <span className="collab-room__welcome-feature-title">
                        {t('collabRoom.welcome.featureIsolationTitle')}
                      </span>
                      <span className="collab-room__welcome-feature-desc">
                        {t('collabRoom.welcome.featureIsolationDesc')}
                      </span>
                    </div>
                  </div>
                  <div className="collab-room__welcome-feature">
                    <span className="collab-room__welcome-feature-icon collab-room__welcome-feature-icon--dot" aria-hidden="true">
                      <Sparkles size={14} />
                    </span>
                    <div className="collab-room__welcome-feature-copy">
                      <span className="collab-room__welcome-feature-title">
                        {t('collabRoom.welcome.featureAgentsTitle')}
                      </span>
                      <span className="collab-room__welcome-feature-desc">
                        {t('collabRoom.welcome.featureAgentsDesc')}
                      </span>
                    </div>
                  </div>
                </div>
                <div className="collab-room__welcome-actions">
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid="collab-welcome-create"
                    onClick={() => setMode('create')}
                  >
                    <Plus size={14} aria-hidden="true" />
                    <span>{t('collabRoom.actions.createRoom')}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid="collab-welcome-join"
                    onClick={() => setMode('join')}
                  >
                    <UserPlus size={14} aria-hidden="true" />
                    <span>{t('collabRoom.actions.joinRoom')}</span>
                  </Button>
                </div>
              </section>
            )}
          </div>
        )}
      </main>

      {/* Right Pane: collapsible room inspector drawer (closed by default) */}
      {inspectorOpen && (
        <aside className="collab-room__pane collab-room__pane--right" data-openbitfun-scene="collab-room" data-openbitfun-part="inspector" data-testid="collab-inspector">
          <div className="collab-room__section-head">
            <h2 className="collab-room__heading">{t('collabRoom.chrome.inspectorTitle')}</h2>
            <Button
              size="sm"
              variant="quiet"
              onClick={() => setInspectorOpen(false)}
              aria-label={t('collabRoom.chrome.closeInspector')}
              data-testid="collab-inspector-close"
            >
              <X size={14} />
            </Button>
          </div>

          <div className="collab-room__scroll collab-room__scroll--inspector">
            {activeDetail ? (
              <>
                {/* Compact status card: connection + isolation badges; raw
                    relay/room/git identifiers collapse into a details block. */}
                <section className="collab-room__card">
                  <div className="collab-room__status-row">
                    {!hasConfiguredRelay ? (
                      <StatusPill tone="neutral">
                        {t('collabRoom.connection.localMode')}
                      </StatusPill>
                    ) : (
                      <>
                        <StatusPill tone={connected ? 'success' : 'warning'}>
                          {connected
                            ? t('collabRoom.connection.connected')
                            : t('collabRoom.connection.disconnected')}
                        </StatusPill>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!activeDetailMatchesSelection || reconnecting}
                          onClick={() => void handleReconnect()}
                        >
                          {t('collabRoom.actions.reconnect')}
                        </Button>
                      </>
                    )}
                  </div>
                  <div className="collab-room__badge-row">
                    <span
                      className="collab-room__badge"
                      title={t('collabRoom.status.roomIsolatedMemory')}
                    >
                      <Lock size={12} aria-hidden="true" />
                      {t('collabRoom.inspector.e2eeBadge')}
                    </span>
                    <span
                      className="collab-room__badge"
                      title={t('collabRoom.status.roomIsolatedMemory')}
                    >
                      <Shield size={12} aria-hidden="true" />
                      {t('collabRoom.inspector.isolatedBadge')}
                    </span>
                  </div>
                  {renamingRoom ? (
                    <form
                      className="collab-room__rename-form"
                      onSubmit={e => void handleRenameRoom(e)}
                    >
                      <Input
                        value={renameDraft}
                        onChange={e => setRenameDraft(e.target.value)}
                        placeholder={t('collabRoom.forms.roomNamePlaceholder')}
                        aria-label={t('collabRoom.forms.roomNameLabel')}
                      />
                      <Button
                        type="submit"
                        size="sm"
                        variant="primary"
                        disabled={roomActionBusy || !renameDraft.trim()}
                        data-testid="collab-rename-save"
                      >
                        {t('collabRoom.actions.saveRename')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="quiet"
                        disabled={roomActionBusy}
                        onClick={() => setRenamingRoom(false)}
                      >
                        {t('collabRoom.actions.cancel')}
                      </Button>
                    </form>
                  ) : (
                    <div className="collab-room__room-manage-row">
                      {api.renameRoom && (
                        <Button
                          size="sm"
                          variant="quiet"
                          disabled={!activeDetailMatchesSelection || roomActionBusy}
                          data-testid="collab-room-rename"
                          onClick={() => {
                            setRenameDraft(activeDetail.summary.name);
                            setRenamingRoom(true);
                          }}
                        >
                          <Pencil size={12} aria-hidden="true" />
                          <span>{t('collabRoom.actions.renameRoom')}</span>
                        </Button>
                      )}
                      {confirmRoomDanger === 'leave' ? (
                        <span className="collab-room__danger-inline">
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={roomActionBusy}
                            data-testid="collab-room-leave-confirm"
                            onClick={() => void handleLeaveRoom()}
                          >
                            {t('collabRoom.actions.confirmLeaveRoom')}
                          </Button>
                          <Button
                            size="sm"
                            variant="quiet"
                            disabled={roomActionBusy}
                            onClick={() => setConfirmRoomDanger(null)}
                          >
                            {t('collabRoom.actions.cancel')}
                          </Button>
                        </span>
                      ) : (
                        <Button
                          size="sm"
                          variant="quiet"
                          disabled={!activeDetailMatchesSelection || roomActionBusy}
                          data-testid="collab-room-leave"
                          onClick={() => setConfirmRoomDanger('leave')}
                        >
                          <LogOut size={12} aria-hidden="true" />
                          <span>{t('collabRoom.actions.leaveRoom')}</span>
                        </Button>
                      )}
                      {api.deleteRoom && (
                        confirmRoomDanger === 'delete' ? (
                          <span className="collab-room__danger-inline">
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={roomActionBusy}
                              data-testid="collab-room-delete-confirm"
                              onClick={() => void handleDeleteRoom()}
                            >
                              {t('collabRoom.actions.confirmDeleteRoom')}
                            </Button>
                            <Button
                              size="sm"
                              variant="quiet"
                              disabled={roomActionBusy}
                              onClick={() => setConfirmRoomDanger(null)}
                            >
                              {t('collabRoom.actions.cancel')}
                            </Button>
                          </span>
                        ) : (
                          <Button
                            size="sm"
                            variant="quiet"
                            disabled={!activeDetailMatchesSelection || roomActionBusy}
                            data-testid="collab-room-delete"
                            onClick={() => setConfirmRoomDanger('delete')}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                            <span>{t('collabRoom.actions.deleteRoom')}</span>
                          </Button>
                        )
                      )}
                    </div>
                  )}
                  <details className="collab-room__meta-details">
                    <summary>{t('collabRoom.inspector.detailsSummary')}</summary>
                    <div className="collab-room__meta-body">
                      <div className="collab-room__kv">
                        <span className="collab-room__kv-label">{t('collabRoom.status.roomId')}</span>
                        <span className="collab-room__kv-value">
                          {activeDetail.summary.roomId}
                          <button
                            type="button"
                            className="collab-room__copy-chip"
                            onClick={() => void handleCopyRoomId()}
                            title={activeDetail.summary.roomId}
                          >
                            <Copy size={11} aria-hidden="true" />
                            {copiedRoomId
                              ? t('collabRoom.inspector.copiedRoomId')
                              : t('collabRoom.inspector.copyRoomId')}
                          </button>
                        </span>
                      </div>
                      <div className="collab-room__kv">
                        <span className="collab-room__kv-label">{t('collabRoom.status.relay')}</span>
                        <span className="collab-room__kv-value">
                          {activeDetail.connection.relayUrl ||
                            activeDetail.summary.relayUrls[0] ||
                            t('collabRoom.status.localOnly')}
                        </span>
                      </div>
                      <div className="collab-room__kv">
                        <span className="collab-room__kv-label">
                          {t('collabRoom.epochLabel', { epoch: activeDetail.summary.currentEpoch })}
                        </span>
                        <span className="collab-room__kv-value">
                          {t('collabRoom.e2eeSubtitle', { epoch: activeDetail.summary.currentEpoch })}
                        </span>
                      </div>
                      {activeDetail.summary.gitCollab && (
                        <div className="collab-room__kv">
                          <span className="collab-room__kv-label">{t('collabRoom.status.gitPrefix')}</span>
                          <span className="collab-room__kv-value">
                            <GitBranch size={12} aria-hidden="true" /> {activeDetail.summary.gitCollab.branchPrefix}
                          </span>
                        </div>
                      )}
                    </div>
                  </details>
                </section>

                {/* Invite section: generate once, copied automatically, with
                    an explicit copy button as visible feedback / retry. */}
                <section className="collab-room__card">
                  <h3 className="collab-room__card-title">{t('collabRoom.inviteHeading')}</h3>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!activeDetailMatchesSelection || generatingInvite}
                    onClick={() => void handleGenerateInvite()}
                  >
                    {t('collabRoom.actions.generateInvite')}
                  </Button>
                  {generatedInvite && (
                    <div className="collab-room__invite-box">
                      <code className="collab-room__kv-value collab-room__invite-code" data-testid="collab-invite-uri">
                        {generatedInvite}
                      </code>
                      <Button size="sm" variant="quiet" onClick={() => void handleCopyInvite()}>
                        <Copy size={13} aria-hidden="true" />
                        <span>
                          {copiedInvite
                            ? t('collabRoom.actions.copied')
                            : t('collabRoom.actions.copyInvite')}
                        </span>
                      </Button>
                    </div>
                  )}
                </section>

                {/* Mounted agents: compact list with local tier controls; the
                    add-mount form collapses into an expandable block. */}
                <section className="collab-room__card">
                  <h3 className="collab-room__card-title">{t('collabRoom.mountHeading')}</h3>
                  {mountedAgentRows.length > 0 ? (
                    <ul className="collab-room__mounted-list">
                      {mountedAgentRows.map(({ agent, isLocal }) => {
                        const isDot = isDotWebhookAgent(agent);
                        return (
                          <li
                            key={agent.roomAgentId}
                            className={`collab-room__agent-row${isDot ? ' collab-room__agent-row--dot' : ' collab-room__agent-row--local'}`}
                          >
                            <div className="collab-room__agent-info">
                              <span className="collab-room__agent-name">
                                <span
                                  className={`collab-room__agent-glyph${isDot ? ' collab-room__agent-glyph--dot' : ' collab-room__agent-glyph--local'}`}
                                  aria-hidden="true"
                                >
                                  {isDot ? <Cloud size={11} /> : <Bot size={11} />}
                                </span>
                                <span className="collab-room__agent-label">{agent.displayName}</span>
                                {isDot ? (
                                  <span className="collab-room__dot-role-chip">
                                    {translateDotRolePreset(resolveMountedDotRole(agent), tr)}
                                  </span>
                                ) : (
                                  <span className="collab-room__local-tag">
                                    {t('collabRoom.roster.localBadge')}
                                  </span>
                                )}
                              </span>
                              <CollabAgentBadges agent={agent} t={tr} hideTier={isLocal} />
                            </div>
                            {isLocal ? (
                              <span className="collab-room__agent-controls">
                                <Select
                                  size="sm"
                                  aria-label={t('collabRoom.tiers.selectAria', {
                                    name: agent.displayName,
                                  })}
                                  value={agent.accessTier}
                                  options={roomTierOptions}
                                  onValueChange={value =>
                                    void handleTierChange(agent, value as RoomAccessTier)
                                  }
                                />
                                {api.unmountAgent && !isDot && (
                                  <button
                                    type="button"
                                    className="collab-room__action-btn"
                                    data-testid={`collab-unmount-agent-${agent.roomAgentId}`}
                                    aria-label={t('collabRoom.actions.unmountAgent')}
                                    title={t('collabRoom.actions.unmountAgent')}
                                    onClick={() => void handleUnmountAgent(agent)}
                                  >
                                    <Unlink size={12} aria-hidden="true" />
                                  </button>
                                )}
                              </span>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="collab-room__subhead">{t('collabRoom.inspector.noMountedAgents')}</p>
                  )}

                  {mountFormOpen ? (
                    <CollabMountAgentPanel
                      form={mountForm}
                      onPatch={updateMountForm}
                      localAssistants={localAssistants}
                      localWorkspaces={localWorkspaces}
                      acpClients={acpClients}
                      tierOptions={roomTierOptions}
                      manualSentinel={MOUNT_ASSISTANT_MANUAL}
                      submitting={mountingAgent}
                      canSubmit={activeDetailMatchesSelection}
                      t={tr}
                      onAssistantPickerChange={handleAssistantPickerChange}
                      onSubmit={e => void handleMountAgent(e)}
                      onCancel={() => setMountFormOpen(false)}
                    />
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-expanded={false}
                      data-testid="collab-mount-expand"
                      onClick={() => setMountFormOpen(true)}
                    >
                      <Plus size={13} aria-hidden="true" />
                      <span>{t('collabRoom.inspector.expandMountForm')}</span>
                    </Button>
                  )}
                </section>

                {/* Native Dot Webhook Bridge & multi-Dot endpoints management */}
                <CollabDotInspectorSection
                  roomId={activeDetail.summary.roomId}
                  activeDetailMatchesSelection={activeDetailMatchesSelection}
                  selectedTopic={selectedTopic}
                  localMountedAgents={localMountedAgents}
                  bridgeStatus={dotBridgeStatus}
                  bridgeBusy={dotBridgeBusy}
                  endpoints={dotEndpoints}
                  circuitTripped={currentThreadTripped}
                  resettingHops={resettingCurrentHops}
                  t={tr}
                  onControlBridge={handleControlDotBridge}
                  onUpsertEndpoint={handleUpsertDotEndpoint}
                  onDeleteEndpoint={handleDeleteDotEndpoint}
                  onSwitchRolePreset={handleSwitchDotRolePreset}
                  onToggleMountEndpoint={handleToggleMountDotEndpoint}
                  onResetThreadHops={handleResetThreadHops}
                  onFetchPromptTemplates={handleFetchDotPromptTemplates}
                />

                {/* Phase 2: Room Playbook shared rules (`collab_update_playbook`) */}
                <CollabPlaybookSection
                  playbook={activePlaybook}
                  saving={playbookSaving}
                  disabled={!activeDetailMatchesSelection}
                  t={tr}
                  onSave={handleUpdatePlaybook}
                />
              </>
            ) : (
              <p className="collab-room__subhead">{t('collabRoom.emptySelection')}</p>
            )}
          </div>
        </aside>
      )}

      {/* Create / join room modal (Portal into overlay-host: focus trap + Esc / outside dismiss) */}
      {mode !== 'none' && (
        <Portal
          open
          modal
          surfaceRef={modalSurfaceRef}
          dismissOnEscape
          dismissOnPointerOutside
          onDismiss={() => setMode('none')}
        >
          <div className="collab-room__modal" role="presentation" data-testid="collab-room-modal">
            <div
              ref={modalSurfaceRef}
              className="collab-room__modal-surface"
              role="dialog"
              aria-modal="true"
              aria-label={mode === 'create'
                ? t('collabRoom.modal.createTitle')
                : t('collabRoom.modal.joinTitle')}
            >
              <header className="collab-room__modal-head">
                <div className="collab-room__modal-title-group">
                  <span className="collab-room__modal-icon" aria-hidden="true">
                    {mode === 'create' ? <Lock size={16} /> : <UserPlus size={16} />}
                  </span>
                  <div className="collab-room__modal-titles">
                    <h2 className="collab-room__heading">
                      {mode === 'create'
                        ? t('collabRoom.modal.createTitle')
                        : t('collabRoom.modal.joinTitle')}
                    </h2>
                    <p className="collab-room__modal-subtitle">
                      {mode === 'create'
                        ? t('collabRoom.modal.createSubtitle')
                        : t('collabRoom.modal.joinSubtitle')}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="collab-room__modal-close"
                  onClick={() => setMode('none')}
                  aria-label={t('collabRoom.modal.close')}
                  data-testid="collab-room-modal-close"
                >
                  <kbd className="collab-room__modal-esc" aria-hidden="true">Esc</kbd>
                  <X size={14} aria-hidden="true" />
                </button>
              </header>

              {modalErrorText && (
                <div className="collab-room__modal-error" role="alert">
                  {modalErrorText}
                </div>
              )}

              {mode === 'create' ? (
                <form className="collab-room__form collab-room__form--modal" onSubmit={e => void handleCreateRoom(e)}>
                  <div className="collab-room__field">
                    <label className="collab-room__field-label">{t('collabRoom.forms.roomNameLabel')}</label>
                    <Input
                      value={newRoomName}
                      onChange={e => setNewRoomName(e.target.value)}
                      placeholder={t('collabRoom.forms.roomNamePlaceholder')}
                      aria-label={t('collabRoom.forms.roomNameLabel')}
                    />
                  </div>
                  <div className="collab-room__field">
                    <label className="collab-room__field-label">{t('collabRoom.forms.displayNameLabel')}</label>
                    <Input
                      value={ownerName}
                      onChange={e => setOwnerName(e.target.value)}
                      placeholder={t('collabRoom.forms.displayNamePlaceholder')}
                      aria-label={t('collabRoom.forms.displayNameLabel')}
                    />
                  </div>
                  <details className="collab-room__meta-details">
                    <summary>{t('collabRoom.forms.advancedRelaySummary')}</summary>
                    <div className="collab-room__meta-body">
                      <div className="collab-room__field">
                        <label className="collab-room__field-label">{t('collabRoom.forms.relayUrlLabel')}</label>
                        <Input
                          value={newRelayUrl}
                          onChange={e => setNewRelayUrl(e.target.value)}
                          placeholder={t('collabRoom.forms.relayUrlPlaceholder')}
                          aria-label={t('collabRoom.forms.relayUrlLabel')}
                        />
                      </div>
                    </div>
                  </details>
                  <div className="collab-room__form-footer">
                    <Button
                      type="button"
                      size="sm"
                      variant="quiet"
                      disabled={creatingRoom}
                      onClick={() => setMode('none')}
                    >
                      {t('collabRoom.actions.cancel')}
                    </Button>
                    <Button type="submit" size="sm" variant="primary" disabled={creatingRoom || !newRoomName.trim()}>
                      {t('collabRoom.forms.createSubmit')}
                    </Button>
                  </div>
                </form>
              ) : (
                <form className="collab-room__form collab-room__form--modal" onSubmit={e => void handleJoinRoom(e)}>
                  <div className="collab-room__field">
                    <label className="collab-room__field-label">{t('collabRoom.forms.inviteUriLabel')}</label>
                    <Input
                      value={joinInviteUri}
                      onChange={e => setJoinInviteUri(e.target.value)}
                      placeholder={t('collabRoom.forms.inviteUriPlaceholder')}
                      aria-label={t('collabRoom.forms.inviteUriLabel')}
                    />
                  </div>
                  <div className="collab-room__field">
                    <label className="collab-room__field-label">{t('collabRoom.forms.displayNameLabel')}</label>
                    <Input
                      value={joinDisplayName}
                      onChange={e => setJoinDisplayName(e.target.value)}
                      placeholder={t('collabRoom.forms.displayNamePlaceholder')}
                      aria-label={t('collabRoom.forms.displayNameLabel')}
                    />
                  </div>
                  <div className="collab-room__form-footer">
                    <Button
                      type="button"
                      size="sm"
                      variant="quiet"
                      disabled={joiningRoom}
                      onClick={() => setMode('none')}
                    >
                      {t('collabRoom.actions.cancel')}
                    </Button>
                    <Button type="submit" size="sm" variant="primary" disabled={joiningRoom || !joinInviteUri.trim()}>
                      {t('collabRoom.forms.joinSubmit')}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </Portal>
      )}
    </div>
  );
};
