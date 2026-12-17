import { create } from 'zustand';
import type {
  AnyMobileEventEnvelope,
  MobileAlertDismissParams,
  MobileApprovalDecision,
  MobileApprovalItem,
  MobileAssistantSummary,
  MobileChatTurn,
  MobileCockpitOverviewResult,
  MobileHostStatusResult,
  MobileJobActionType,
  MobileJobDetailResult,
  MobileJobKind,
  MobileSessionSummary,
} from '@flint/mobile-sdk';
import type { MobileClientLike } from './clientAdapter';

export function isChiefAssistant(assistant: MobileAssistantSummary): boolean {
  const role = assistant.role?.toLowerCase() ?? '';
  const id = assistant.assistantId.toLowerCase();
  const name = assistant.name.toLowerCase();
  return role === 'chief' || id === 'chief' || name.includes('chief');
}

export function sortAssistantsWithChiefFirst(
  list: MobileAssistantSummary[],
): MobileAssistantSummary[] {
  return [...list].sort((a, b) => {
    const aChief = isChiefAssistant(a) ? 0 : 1;
    const bChief = isChiefAssistant(b) ? 0 : 1;
    if (aChief !== bChief) return aChief - bChief;
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });
}

export function jobDetailKey(kind: MobileJobKind, id: string): string {
  return `${kind}:${id}`;
}

export interface FlintMobileStoreState {
  hostStatus: MobileHostStatusResult | null;
  assistants: MobileAssistantSummary[];
  selectedAssistantId: string | null;
  sessionsByAssistant: Record<string, MobileSessionSummary[]>;
  selectedSessionIdByAssistant: Record<string, string | null>;
  turnsBySession: Record<string, MobileChatTurn[]>;
  hasMoreBySession: Record<string, boolean>;
  streamingTurnBySession: Record<string, string | null>;
  loadingAssistants: boolean;
  loadingSessions: boolean;
  loadingHistory: boolean;
  sendingChat: boolean;

  pendingApprovals: MobileApprovalItem[];
  recentResolvedApprovals: MobileApprovalItem[];
  loadingApprovals: boolean;
  resolvingApprovalIds: Record<string, boolean>;

  cockpit: MobileCockpitOverviewResult | null;
  loadingCockpit: boolean;
  jobDetailsByKey: Record<string, MobileJobDetailResult>;
  jobActionBusy: Record<string, boolean>;
  alertActionBusy: boolean;
  lastError: string | null;

  // Lifecycle wiring (called by useConnectionStore)
  attachClient: (client: MobileClientLike) => void;
  detachClient: () => void;
  resetAll: () => void;

  // High-level hydration & RPC actions
  hydrateAll: () => Promise<void>;
  refreshHostStatus: () => Promise<void>;
  refreshAssistants: () => Promise<void>;
  selectAssistant: (assistantId: string) => Promise<void>;
  refreshSessions: (assistantId: string) => Promise<void>;
  selectSession: (assistantId: string, sessionId: string) => Promise<void>;
  startNewSession: (assistantId: string) => Promise<void>;
  loadMoreHistory: (assistantId: string, sessionId: string) => Promise<void>;
  sendMessage: (content: string, mode?: string) => Promise<void>;
  abortCurrentChat: () => Promise<void>;
  jumpToAssistantChat: (assistantId: string, sessionId?: string | null) => Promise<void>;

  refreshApprovals: () => Promise<void>;
  resolveApproval: (
    approvalId: string,
    decision: MobileApprovalDecision,
    note?: string,
  ) => Promise<boolean>;

  refreshCockpit: () => Promise<void>;
  fetchJobDetail: (
    kind: MobileJobKind,
    id: string,
    tailLines?: number,
  ) => Promise<MobileJobDetailResult | null>;
  performJobAction: (
    kind: MobileJobKind,
    id: string,
    action: MobileJobActionType,
    message?: string,
  ) => Promise<boolean>;
  dismissAlert: (params: MobileAlertDismissParams) => Promise<boolean>;

  handleMobileEvent: (envelope: AnyMobileEventEnvelope) => void;
  clearError: () => void;
}

let activeClient: MobileClientLike | null = null;
let unsubEvent: (() => void) | null = null;
let unsubTruncated: (() => void) | null = null;

function createEmptyState() {
  return {
    hostStatus: null as MobileHostStatusResult | null,
    assistants: [] as MobileAssistantSummary[],
    selectedAssistantId: null as string | null,
    sessionsByAssistant: {} as Record<string, MobileSessionSummary[]>,
    selectedSessionIdByAssistant: {} as Record<string, string | null>,
    turnsBySession: {} as Record<string, MobileChatTurn[]>,
    hasMoreBySession: {} as Record<string, boolean>,
    streamingTurnBySession: {} as Record<string, string | null>,
    loadingAssistants: false,
    loadingSessions: false,
    loadingHistory: false,
    sendingChat: false,
    pendingApprovals: [] as MobileApprovalItem[],
    recentResolvedApprovals: [] as MobileApprovalItem[],
    loadingApprovals: false,
    resolvingApprovalIds: {} as Record<string, boolean>,
    cockpit: null as MobileCockpitOverviewResult | null,
    loadingCockpit: false,
    jobDetailsByKey: {} as Record<string, MobileJobDetailResult>,
    jobActionBusy: {} as Record<string, boolean>,
    alertActionBusy: false,
    lastError: null as string | null,
  };
}

export const useFlintMobileStore = create<FlintMobileStoreState>((set, get) => ({
  ...createEmptyState(),

  attachClient(client) {
    if (unsubEvent) {
      unsubEvent();
      unsubEvent = null;
    }
    if (unsubTruncated) {
      unsubTruncated();
      unsubTruncated = null;
    }
    activeClient = client;
    unsubEvent = client.onEvent((env) => {
      get().handleMobileEvent(env);
    });
    unsubTruncated = client.onEventsTruncated(() => {
      void get().hydrateAll();
    });
  },

  detachClient() {
    if (unsubEvent) {
      unsubEvent();
      unsubEvent = null;
    }
    if (unsubTruncated) {
      unsubTruncated();
      unsubTruncated = null;
    }
    activeClient = null;
  },

  resetAll() {
    get().detachClient();
    set(createEmptyState());
  },

  clearError() {
    set({ lastError: null });
  },

  async hydrateAll() {
    if (!activeClient) return;
    await Promise.allSettled([
      get().refreshHostStatus(),
      get().refreshAssistants(),
      get().refreshApprovals(),
      get().refreshCockpit(),
    ]);
  },

  async refreshHostStatus() {
    const client = activeClient;
    if (!client) return;
    try {
      const hostStatus = await client.getHostStatus();
      set({ hostStatus });
    } catch (err) {
      set({ lastError: err instanceof Error ? err.message : String(err) });
    }
  },

  async refreshAssistants() {
    const client = activeClient;
    if (!client) return;
    set({ loadingAssistants: true });
    try {
      const res = await client.listAssistants();
      const sorted = sortAssistantsWithChiefFirst(res.assistants);
      const currentSelected = get().selectedAssistantId;
      const validSelected =
        currentSelected && sorted.some((a) => a.assistantId === currentSelected)
          ? currentSelected
          : (sorted[0]?.assistantId ?? null);

      set({
        assistants: sorted,
        selectedAssistantId: validSelected,
        loadingAssistants: false,
      });

      if (validSelected) {
        await get().refreshSessions(validSelected);
      }
    } catch (err) {
      set({
        loadingAssistants: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async selectAssistant(assistantId) {
    set({ selectedAssistantId: assistantId });
    await get().refreshSessions(assistantId);
  },

  async refreshSessions(assistantId) {
    const client = activeClient;
    if (!client) return;
    set({ loadingSessions: true });
    try {
      const res = await client.listSessions({ assistantId, limit: 30 });
      const sessions = [...res.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
      const existingSelected = get().selectedSessionIdByAssistant[assistantId];
      const nextSessionId =
        existingSelected && sessions.some((s) => s.sessionId === existingSelected)
          ? existingSelected
          : (sessions[0]?.sessionId ?? null);

      set((state) => ({
        sessionsByAssistant: { ...state.sessionsByAssistant, [assistantId]: sessions },
        selectedSessionIdByAssistant: {
          ...state.selectedSessionIdByAssistant,
          [assistantId]: nextSessionId,
        },
        loadingSessions: false,
      }));

      if (nextSessionId) {
        await get().selectSession(assistantId, nextSessionId);
      } else {
        try {
          await client.subscribeSession({ assistantId, sessionId: null });
        } catch {
          // Ignore subscribe failure when no session exists yet
        }
      }
    } catch (err) {
      set({
        loadingSessions: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async selectSession(assistantId, sessionId) {
    const client = activeClient;
    set((state) => ({
      selectedAssistantId: assistantId,
      selectedSessionIdByAssistant: {
        ...state.selectedSessionIdByAssistant,
        [assistantId]: sessionId,
      },
    }));
    if (!client) return;

    set({ loadingHistory: true });
    try {
      const [history] = await Promise.all([
        client.getSessionHistory({ assistantId, sessionId, limit: 40 }),
        client.subscribeSession({ assistantId, sessionId }),
      ]);
      if (activeClient !== client) return;
      const streamingTurn = history.turns.find(
        (t) => t.state === 'streaming' || t.state === 'queued',
      );
      set((state) => ({
        turnsBySession: { ...state.turnsBySession, [sessionId]: history.turns },
        hasMoreBySession: { ...state.hasMoreBySession, [sessionId]: history.hasMore },
        streamingTurnBySession: {
          ...state.streamingTurnBySession,
          [sessionId]: streamingTurn?.turnId ?? null,
        },
        loadingHistory: false,
      }));
    } catch (err) {
      if (activeClient !== client) return;
      set({
        loadingHistory: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async startNewSession(assistantId) {
    const client = activeClient;
    set((state) => ({
      selectedAssistantId: assistantId,
      selectedSessionIdByAssistant: {
        ...state.selectedSessionIdByAssistant,
        [assistantId]: null,
      },
    }));
    if (client) {
      try {
        await client.subscribeSession({ assistantId, sessionId: null });
      } catch {
        // Best effort unsubscribe previous stream
      }
    }
  },

  async loadMoreHistory(assistantId, sessionId) {
    const client = activeClient;
    if (!client || get().loadingHistory || !get().hasMoreBySession[sessionId]) return;
    const initialTurns = get().turnsBySession[sessionId] ?? [];
    const oldest = initialTurns[0];
    if (!oldest) return;

    set({ loadingHistory: true });
    try {
      const older = await client.getSessionHistory({
        assistantId,
        sessionId,
        beforeTurnId: oldest.turnId,
        limit: 40,
      });
      if (activeClient !== client) return;
      set((state) => {
        // Read latest turns inside functional set() so deltas streamed during pagination are preserved
        const latestTurns = state.turnsBySession[sessionId] ?? [];
        const existingIds = new Set(latestTurns.map((t) => t.turnId));
        const prepended = older.turns.filter((t) => !existingIds.has(t.turnId));
        return {
          turnsBySession: {
            ...state.turnsBySession,
            [sessionId]: [...prepended, ...latestTurns],
          },
          hasMoreBySession: { ...state.hasMoreBySession, [sessionId]: older.hasMore },
          loadingHistory: false,
        };
      });
    } catch (err) {
      if (activeClient !== client) return;
      set({
        loadingHistory: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async sendMessage(content, mode) {
    const client = activeClient;
    const trimmed = content.trim();
    const assistantId = get().selectedAssistantId;
    if (!client || !assistantId || !trimmed || get().sendingChat) return;

    const currentSessionId = get().selectedSessionIdByAssistant[assistantId] ?? undefined;
    const optimisticUserTurnId = `local_user_${Date.now()}`;
    const now = Math.floor(Date.now() / 1000);

    set({ sendingChat: true, lastError: null });

    if (currentSessionId) {
      set((state) => {
        const existing = state.turnsBySession[currentSessionId] ?? [];
        return {
          turnsBySession: {
            ...state.turnsBySession,
            [currentSessionId]: [
              ...existing,
              {
                turnId: optimisticUserTurnId,
                role: 'user',
                content: trimmed,
                state: 'completed',
                createdAt: now,
              },
            ],
          },
        };
      });
    }

    try {
      const res = await client.sendChat({
        assistantId,
        sessionId: currentSessionId,
        content: trimmed,
        mode,
      });
      if (activeClient !== client) return;

      const resolvedSessionId = res.sessionId;

      set((state) => {
        const existingTurns = state.turnsBySession[resolvedSessionId] ?? [];
        const hasUserTurn = existingTurns.some(
          (t) => t.turnId === optimisticUserTurnId || (t.role === 'user' && t.content === trimmed),
        );
        const nextTurns = hasUserTurn
          ? [...existingTurns]
          : [
              ...existingTurns,
              {
                turnId: optimisticUserTurnId,
                role: 'user',
                content: trimmed,
                state: 'completed',
                createdAt: now,
              },
            ];

        if (!nextTurns.some((t) => t.turnId === res.turnId)) {
          nextTurns.push({
            turnId: res.turnId,
            role: 'assistant',
            content: '',
            state: res.queued ? 'queued' : 'streaming',
            createdAt: now,
          });
        }

        const prevSessions = state.sessionsByAssistant[assistantId] ?? [];
        const hasSession = prevSessions.some((s) => s.sessionId === resolvedSessionId);
        const nextSessions: MobileSessionSummary[] = hasSession
          ? prevSessions.map((s) =>
              s.sessionId === resolvedSessionId
                ? { ...s, lastMessagePreview: trimmed, updatedAt: now, status: 'running' }
                : s,
            )
          : [
              {
                sessionId: resolvedSessionId,
                assistantId,
                title: trimmed.slice(0, 28),
                status: 'running',
                lastMessagePreview: trimmed,
                turnCount: 1,
                createdAt: now,
                updatedAt: now,
              },
              ...prevSessions,
            ];

        return {
          sendingChat: false,
          selectedSessionIdByAssistant: {
            ...state.selectedSessionIdByAssistant,
            [assistantId]: resolvedSessionId,
          },
          sessionsByAssistant: {
            ...state.sessionsByAssistant,
            [assistantId]: nextSessions,
          },
          turnsBySession: {
            ...state.turnsBySession,
            [resolvedSessionId]: nextTurns,
          },
          streamingTurnBySession: {
            ...state.streamingTurnBySession,
            [resolvedSessionId]: res.turnId,
          },
        };
      });

      // Ensure subscribed if this created a brand-new session
      if (!currentSessionId || currentSessionId !== resolvedSessionId) {
        try {
          await client.subscribeSession({ assistantId, sessionId: resolvedSessionId });
        } catch {
          // Best-effort subscribe
        }
      }
    } catch (err) {
      if (activeClient !== client) return;
      set((state) => {
        const nextTurnsBySession = { ...state.turnsBySession };
        if (currentSessionId && nextTurnsBySession[currentSessionId]) {
          nextTurnsBySession[currentSessionId] = nextTurnsBySession[currentSessionId].filter(
            (t) => t.turnId !== optimisticUserTurnId,
          );
        }
        return {
          sendingChat: false,
          turnsBySession: nextTurnsBySession,
          lastError: err instanceof Error ? err.message : String(err),
        };
      });
    }
  },

  async abortCurrentChat() {
    const client = activeClient;
    const assistantId = get().selectedAssistantId;
    if (!client || !assistantId) return;
    const sessionId = get().selectedSessionIdByAssistant[assistantId];
    if (!sessionId) return;

    try {
      await client.abortChat({ assistantId, sessionId });
      set((state) => ({
        streamingTurnBySession: {
          ...state.streamingTurnBySession,
          [sessionId]: null,
        },
      }));
    } catch (err) {
      set({ lastError: err instanceof Error ? err.message : String(err) });
    }
  },

  async jumpToAssistantChat(assistantId, sessionId) {
    set({ selectedAssistantId: assistantId });
    if (sessionId) {
      await get().selectSession(assistantId, sessionId);
    } else {
      await get().refreshSessions(assistantId);
    }
  },

  async refreshApprovals() {
    const client = activeClient;
    if (!client) return;
    set({ loadingApprovals: true });
    try {
      const res = await client.listApprovals({ includeResolved: true });
      set({
        pendingApprovals: res.pending,
        recentResolvedApprovals: res.recentResolved ?? [],
        loadingApprovals: false,
      });
    } catch (err) {
      set({
        loadingApprovals: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async resolveApproval(approvalId, decision, note) {
    const client = activeClient;
    if (!client) return false;
    if (get().resolvingApprovalIds[approvalId]) return false;

    set((state) => ({
      resolvingApprovalIds: { ...state.resolvingApprovalIds, [approvalId]: true },
      lastError: null,
    }));

    try {
      const res = await client.resolveApproval({ approvalId, decision, note });
      if (res.ok) {
        set((state) => {
          const target = state.pendingApprovals.find((a) => a.approvalId === approvalId);
          const remaining = state.pendingApprovals.filter((a) => a.approvalId !== approvalId);
          const resolvedEntry: MobileApprovalItem | null = target
            ? {
                ...target,
                status: 'resolved',
                decision,
                note,
                resolvedAt: Math.floor(Date.now() / 1000),
              }
            : null;
          const nextResolved = resolvedEntry
            ? [
                resolvedEntry,
                ...state.recentResolvedApprovals.filter((r) => r.approvalId !== approvalId),
              ].slice(0, 30)
            : state.recentResolvedApprovals;

          const nextBusy = { ...state.resolvingApprovalIds };
          delete nextBusy[approvalId];

          return {
            pendingApprovals: remaining,
            recentResolvedApprovals: nextResolved,
            resolvingApprovalIds: nextBusy,
          };
        });
        return true;
      }
      set((state) => {
        const nextBusy = { ...state.resolvingApprovalIds };
        delete nextBusy[approvalId];
        return { resolvingApprovalIds: nextBusy };
      });
      return false;
    } catch (err) {
      set((state) => {
        const nextBusy = { ...state.resolvingApprovalIds };
        delete nextBusy[approvalId];
        return {
          resolvingApprovalIds: nextBusy,
          lastError: err instanceof Error ? err.message : String(err),
        };
      });
      return false;
    }
  },

  async refreshCockpit() {
    const client = activeClient;
    if (!client) return;
    set({ loadingCockpit: true });
    try {
      const cockpit = await client.getCockpitOverview();
      set({
        cockpit: {
          ...cockpit,
          assistants: sortAssistantsWithChiefFirst(cockpit.assistants),
        },
        loadingCockpit: false,
      });
    } catch (err) {
      set({
        loadingCockpit: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async fetchJobDetail(kind, id, tailLines = 80) {
    const client = activeClient;
    if (!client) return null;
    try {
      const detail = await client.getJobDetail({ kind, id, tailLines });
      const key = jobDetailKey(kind, id);
      set((state) => ({
        jobDetailsByKey: { ...state.jobDetailsByKey, [key]: detail },
      }));
      return detail;
    } catch (err) {
      set({ lastError: err instanceof Error ? err.message : String(err) });
      return null;
    }
  },

  async performJobAction(kind, id, action, message) {
    const client = activeClient;
    if (!client) return false;
    const key = jobDetailKey(kind, id);
    if (get().jobActionBusy[key]) return false;

    set((state) => ({
      jobActionBusy: { ...state.jobActionBusy, [key]: true },
      lastError: null,
    }));

    try {
      const res = await client.jobAction({ kind, id, action, message });
      set((state) => {
        const nextBusy = { ...state.jobActionBusy };
        delete nextBusy[key];
        return { jobActionBusy: nextBusy };
      });
      if (res.ok) {
        await Promise.allSettled([
          get().refreshCockpit(),
          action !== 'dismiss' ? get().fetchJobDetail(kind, id) : Promise.resolve(null),
        ]);
      }
      return res.ok;
    } catch (err) {
      set((state) => {
        const nextBusy = { ...state.jobActionBusy };
        delete nextBusy[key];
        return {
          jobActionBusy: nextBusy,
          lastError: err instanceof Error ? err.message : String(err),
        };
      });
      return false;
    }
  },

  async dismissAlert(params) {
    const client = activeClient;
    if (!client || get().alertActionBusy) return false;
    set({ alertActionBusy: true, lastError: null });
    try {
      const res = await client.dismissAlert(params);
      set({ alertActionBusy: false });
      if (res.ok) {
        await get().refreshCockpit();
      }
      return res.ok;
    } catch (err) {
      set({
        alertActionBusy: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  },

  handleMobileEvent(envelope) {
    switch (envelope.event) {
      case 'mobile.chat.delta': {
        const { sessionId, turnId, channel, delta, toolCall } = envelope.payload;
        set((state) => {
          const existing = state.turnsBySession[sessionId] ?? [];
          const idx = existing.findIndex((t) => t.turnId === turnId);
          let nextTurns: MobileChatTurn[];
          if (idx === -1) {
            const newTurn: MobileChatTurn = {
              turnId,
              role: 'assistant',
              content: channel === 'thinking' || channel === 'tool' ? '' : delta,
              thinking: channel === 'thinking' ? delta : undefined,
              toolCalls: toolCall ? [toolCall] : undefined,
              state: 'streaming',
              createdAt: Math.floor(Date.now() / 1000),
            };
            nextTurns = [...existing, newTurn];
          } else {
            const target = existing[idx]!;
            const updated: MobileChatTurn = {
              ...target,
              state: target.state === 'queued' ? 'streaming' : (target.state ?? 'streaming'),
            };
            if (channel === 'thinking') {
              updated.thinking = (target.thinking ?? '') + delta;
            } else if (channel === 'tool' && toolCall) {
              const prevTools = target.toolCalls ?? [];
              const tIdx = prevTools.findIndex((tc) => tc.id === toolCall.id);
              updated.toolCalls =
                tIdx === -1
                  ? [...prevTools, toolCall]
                  : prevTools.map((tc, i) => (i === tIdx ? toolCall : tc));
            } else {
              updated.content = target.content + delta;
            }
            nextTurns = existing.map((t, i) => (i === idx ? updated : t));
          }

          return {
            turnsBySession: { ...state.turnsBySession, [sessionId]: nextTurns },
            streamingTurnBySession: { ...state.streamingTurnBySession, [sessionId]: turnId },
          };
        });
        break;
      }

      case 'mobile.chat.turn_state': {
        const { sessionId, turnId, state: turnState, error, updatedAt } = envelope.payload;
        set((state) => {
          const existing = state.turnsBySession[sessionId] ?? [];
          const idx = existing.findIndex((t) => t.turnId === turnId);
          const normalized =
            turnState === 'running' ? 'streaming' : turnState;
          let nextTurns = existing;
          if (idx !== -1) {
            nextTurns = existing.map((t, i) =>
              i === idx ? { ...t, state: normalized, error, updatedAt } : t,
            );
          } else if (turnState === 'streaming' || turnState === 'running' || turnState === 'queued') {
            nextTurns = [
              ...existing,
              {
                turnId,
                role: 'assistant',
                content: '',
                state: normalized,
                createdAt: updatedAt ?? Math.floor(Date.now() / 1000),
              },
            ];
          }

          const isActive =
            turnState === 'queued' || turnState === 'running' || turnState === 'streaming';
          return {
            turnsBySession: { ...state.turnsBySession, [sessionId]: nextTurns },
            streamingTurnBySession: {
              ...state.streamingTurnBySession,
              [sessionId]: isActive ? turnId : null,
            },
          };
        });
        break;
      }

      case 'mobile.approval.changed': {
        const { action, approval } = envelope.payload;
        set((state) => {
          if (action === 'created' || approval.status === 'pending') {
            const without = state.pendingApprovals.filter(
              (a) => a.approvalId !== approval.approvalId,
            );
            return {
              pendingApprovals: [approval, ...without],
            };
          }
          const remaining = state.pendingApprovals.filter(
            (a) => a.approvalId !== approval.approvalId,
          );
          const resolvedList = [
            approval,
            ...state.recentResolvedApprovals.filter(
              (a) => a.approvalId !== approval.approvalId,
            ),
          ].slice(0, 30);
          return {
            pendingApprovals: remaining,
            recentResolvedApprovals: resolvedList,
          };
        });
        break;
      }

      case 'mobile.cockpit.updated': {
        const { overview, updatedAt } = envelope.payload;
        if (overview) {
          set((state) => ({
            cockpit: state.cockpit
              ? { ...state.cockpit, ...overview, updatedAt }
              : state.cockpit,
          }));
        }
        void get().refreshCockpit();
        break;
      }

      case 'mobile.host.heartbeat': {
        const hb = envelope.payload;
        set((state) => ({
          hostStatus: state.hostStatus
            ? {
                ...state.hostStatus,
                epoch: hb.epoch,
                latestSeq: hb.latestSeq,
                activeAssistants: hb.activeAssistants ?? state.hostStatus.activeAssistants,
                pendingApprovals: hb.pendingApprovals ?? state.hostStatus.pendingApprovals,
                runningJobs: hb.runningJobs ?? state.hostStatus.runningJobs,
              }
            : state.hostStatus,
        }));
        break;
      }
    }
  },
}));
