import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  tokenUsageStatisticsApi, TokenUsageStatisticsUnavailableError,
  type TokenUsageStatisticsRequest, type UsageStatistics,
} from '@/infrastructure/api/tokenUsageStatisticsApi';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { sessionNavStatusService } from '@/flow_chat/services/sessionNavStatusService';
import { sessionOwningWorkspaceId } from '@/flow_chat/utils/sessionOrdering';
import { useOptionalWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { useCharacterPacks } from '@/infrastructure/config/services/CharacterPackService';
import { getActiveSurfaceScope, onSurfaceActivated, type SurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { globalEventBus } from '@/infrastructure/event-bus';
import { useSuperAgentStore } from '@/core/super-agent';
import { parseAssistantAvatarValue } from '@/app/components/AssistantAvatar/assistantAvatarSelection';
import { loadPackManifest } from '@/shared/character-engine';
import { createCalendarDateKeyFormatter } from '@/infrastructure/i18n/core/I18nService';
import type { WorkspaceInfo } from '@/shared/types';
import { buildHomeTelemetrySnapshot, rangeDays } from './homeTelemetryProjection';
import type { HomeSelection, HomeTelemetrySnapshot, HomeTimeRange } from './homeTelemetryTypes';

export { buildHomeTelemetrySnapshot } from './homeTelemetryProjection';

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];
const EMPTY_IDS = new Set<string>();
const DAY_MS = 86_400_000;

export function homeRangeRequest(range: HomeTimeRange, now: Date, timeZone: string): TokenUsageStatisticsRequest {
  // A 7-day view contains today and the previous six *local dates*, even at
  // a DST boundary. Find the first instant of that date (midnight may not exist).
  const dayKey = createCalendarDateKeyFormatter(timeZone);
  const wall = Date.parse(dayKey(now) + 'T00:00:00Z') - (rangeDays(range) - 1) * DAY_MS;
  const target = new Date(wall).toISOString().slice(0, 10);
  let lo = wall - DAY_MS;
  let hi = wall + DAY_MS;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKey(new Date(mid)) < target) lo = mid + 1;
    else hi = mid;
  }
  return { timeRange: 'custom', start: new Date(lo).toISOString(), end: now.toISOString(),
    granularity: 'day', timeZone, includeSubagent: true };
}

interface WindowData {
  key: string;
  stats: UsageStatistics | null;
  now: Date;
  error: HomeTelemetrySnapshot['errorStatus'];
}

type Filter = Pick<TokenUsageStatisticsRequest, 'channelKey' | 'assistantId' | 'workspaceId'>;
type RefreshSet = Set<() => void>;

// One in-flight read and at most one trailing invalidation per active window.
// After a range/device change never paint a result from the previous window.
function useLedgerWindow(scope: SurfaceScope, active: boolean, range: HomeTimeRange, timeZone: string,
  { channelKey, assistantId, workspaceId }: Filter, refreshers: RefreshSet) {
  const key = scope.key(scope.epoch, range, timeZone, channelKey, assistantId, workspaceId);
  const [data, setData] = useState<WindowData | null>(null);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let inFlight = false;
    let dirty = false;
    const current = () => !disposed && scope.isCurrent();
    const read = async () => {
      if (!current()) return;
      if (inFlight) { dirty = true; return; }
      inFlight = true;
      try {
        do {
          dirty = false;
          const now = new Date();
          const request = { ...homeRangeRequest(range, now, timeZone), channelKey, assistantId, workspaceId };
          let stats = await tokenUsageStatisticsApi.getStatistics(request);
          if (!current()) return;
          if ((channelKey || assistantId || workspaceId) && !Array.isArray(stats.byAssistantChannel)) {
            // An older host can silently ignore new request fields. Never show
            // the unfiltered answer as selected-assistant or selected-channel data.
            throw new TokenUsageStatisticsUnavailableError();
          }
          if (stats.mainTokens == null || !stats.hourOfDay) {
            const [main, hours] = await Promise.all([
              stats.mainTokens == null ? tokenUsageStatisticsApi.getStatistics({ ...request, includeSubagent: false }) : null,
              !stats.hourOfDay ? tokenUsageStatisticsApi.getStatistics({ ...request, granularity: 'hour' }) : null,
            ]);
            if (!current()) return;
            let hourOfDay = stats.hourOfDay;
            if (hours?.granularity === 'hour') {
              const hour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });
              const bins = new Array<number>(24).fill(0);
              for (const point of hours.trend) bins[Number(hour.format(new Date(point.bucket)))] += point.totalTokens ?? point.inputTokens + point.outputTokens;
              // Older hosts may truncate the hourly history.
              if (bins.reduce((n, v) => n + v, 0) === hours.totalTokens) hourOfDay = bins;
            }
            stats = { ...stats, mainTokens: stats.mainTokens ?? main?.totalTokens, hourOfDay };
          }
          setData({ key, stats, now, error: null });
        } while (dirty && current());
      } catch (error) {
        if (current()) setData({ key, now: new Date(), stats: null,
          error: error instanceof TokenUsageStatisticsUnavailableError ? 'unsupported' : 'failed' });
      } finally {
        inFlight = false;
        if (dirty && current()) void read();
      }
    };
    refreshers.add(read);
    void read();
    return () => { disposed = true; refreshers.delete(read); };
  }, [active, range, timeZone, scope, key, channelKey, assistantId, workspaceId, refreshers]);
  return data?.key === key ? data : null;
}

export function useHomeTelemetry(range: HomeTimeRange, selection: HomeSelection, timeZone: string, isActive: boolean):
  { snapshot: HomeTelemetrySnapshot; refresh: () => void } {
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const assistantWorkspaces = useOptionalWorkspaceContext()?.allAssistantWorkspacesList ?? EMPTY_WORKSPACES;
  const { assistantPackId } = useCharacterPacks();
  const overview = useSuperAgentStore(s => s.overview);
  const subscribe = useSuperAgentStore(s => s.ensureSubscribed);
  const refreshRoster = useSuperAgentStore(s => s.refresh);
  const [manualRevision, setManualRevision] = useState(0);
  const [accentVersion, setAccentVersion] = useState(0);
  const refreshers = useRef<RefreshSet>(new Set()).current;
  const refresh = useCallback(() => {
    refreshers.forEach(run => run());
    setManualRevision(v => v + 1);
  }, [refreshers]);

  const selectedWorkspace = selection?.type === 'agent'
    ? assistantWorkspaces.find(w => (w.assistantId || w.id) === selection.id) : undefined;
  const global = useLedgerWindow(scope, isActive, range, timeZone, {}, refreshers);
  const focused = useLedgerWindow(scope, isActive && !!selection, range, timeZone, {
    channelKey: selection?.type === 'channel' ? selection.id : undefined,
    assistantId: selection?.type === 'agent' ? selection.id : undefined, workspaceId: selectedWorkspace?.id,
  }, refreshers);

  useEffect(() => {
    if (!isActive) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const invalidate = () => {
      if (disposed || timer !== undefined || !scope.isCurrent()) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (scope.isCurrent()) refreshers.forEach(run => run());
      }, 750);
    };
    const off = tokenUsageStatisticsApi.listenUpdates(invalidate);
    globalEventBus.on('custom-agent:updated', refresh);
    globalEventBus.on('mode:config:updated', refresh);
    return () => {
      disposed = true;
      off();
      clearTimeout(timer);
      globalEventBus.off('custom-agent:updated', refresh);
      globalEventBus.off('mode:config:updated', refresh);
    };
  }, [isActive, scope, refreshers, refresh]);

  useEffect(() => {
    if (isActive) return subscribe();
  }, [isActive, subscribe]);
  useEffect(() => {
    if (isActive) void refreshRoster().catch(() => undefined);
  }, [isActive, manualRevision, refreshRoster, scope]);

  const packKey = useMemo(() => {
    const packs = new Set([assistantPackId]);
    for (const w of assistantWorkspaces) {
      const sel = parseAssistantAvatarValue(w.identity?.avatar, w.id, assistantPackId);
      if (!sel.customImage) packs.add(sel.packId);
    }
    return JSON.stringify([...packs].sort());
  }, [assistantPackId, assistantWorkspaces]);
  useEffect(() => {
    if (!isActive) return;
    let disposed = false;
    const packs: string[] = JSON.parse(packKey);
    void Promise.all(packs.map(p => loadPackManifest(p).catch(() => null))).then(() => {
      if (!disposed) setAccentVersion(v => v + 1);
    });
    return () => { disposed = true; };
  }, [isActive, packKey]);

  // Catalog activity is only a status light. Never use context size, page size
  // or model preferences to allocate tokens or extrapolate session counts.
  const [activity, setActivity] = useState<{ scope: SurfaceScope; ids: Set<string> } | null>(null);
  useEffect(() => {
    if (!isActive) return;
    let disposed = false;
    let queued = false;
    const update = () => {
      queued = false;
      if (disposed || !scope.isCurrent()) return;
      const ids = new Set<string>();
      for (const session of flowChatStore.getState().sessions.values()) {
        if (!sessionNavStatusService.isRunning(session.sessionId)) continue;
        const owner = sessionOwningWorkspaceId(session);
        if (owner) ids.add(owner);
      }
      setActivity(prev => prev?.scope === scope && prev.ids.size === ids.size && [...ids].every(id => prev.ids.has(id))
        ? prev : { scope, ids });
    };
    // Observe the shell's existing catalog projection: no per-assistant RPC fan-out.
    const off = sessionNavStatusService.subscribeOrdering(() => {
      if (!queued) { queued = true; queueMicrotask(update); }
    });
    update();
    return () => { disposed = true; off(); };
  }, [isActive, scope]);

  const snapshot = useMemo(() => buildHomeTelemetrySnapshot({
    range, selection, timeZone, now: (selection ? focused : global)?.now ?? new Date(),
    rangeStats: global?.stats ?? null, focusedStats: focused?.stats ?? null,
    loading: !global || (!!selection && !focused), errorStatus: global?.error ?? (selection ? focused?.error : null) ?? null,
    assistantWorkspaces, runningWorkspaces: activity?.scope === scope ? activity.ids : EMPTY_IDS,
    overview, assistantPackId,
  // Character accent is read from the hydrated manifest cache.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [range, selection, timeZone, focused, global, assistantWorkspaces, scope, activity, overview, assistantPackId, accentVersion]);
  return { snapshot, refresh };
}
