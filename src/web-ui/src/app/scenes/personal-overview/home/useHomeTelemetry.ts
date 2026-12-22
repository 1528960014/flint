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
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import type { WorkspaceInfo } from '@/shared/types';
import { buildHomeTelemetrySnapshot, rangeDays, type HomeTelemetryLabels } from './homeTelemetryProjection';
import type { HomeAnnualActivityStatus, HomeSelection, HomeTelemetrySnapshot, HomeTimeRange } from './homeTelemetryTypes';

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
  // Guard exact 00:00:00.000 local midnight so start < end (P1-07)
  const endMs = Math.max(now.getTime(), lo + 1_000);
  return {
    timeRange: 'custom',
    start: new Date(lo).toISOString(),
    end: new Date(endMs).toISOString(),
    granularity: range === 'today' ? 'hour' : 'day',
    timeZone,
    includeSubagent: true,
  };
}

interface WindowData {
  key: string;
  stats: UsageStatistics | null;
  now: Date;
  error: HomeTelemetrySnapshot['errorStatus'];
  refreshing: boolean;
}

type Filter = Pick<TokenUsageStatisticsRequest, 'channelKey' | 'assistantId' | 'workspaceId'>;
type RefreshSet = Set<() => void>;

// One in-flight read and at most one trailing invalidation per active window.
// After a range/device change never paint a result from the previous window.
function useLedgerWindow(
  scope: SurfaceScope,
  active: boolean,
  range: HomeTimeRange,
  timeZone: string,
  { channelKey, assistantId, workspaceId }: Filter,
  refreshers: RefreshSet,
  options?: { skipSecondary?: boolean },
) {
  const skipSecondary = Boolean(options?.skipSecondary);
  const key = scope.key(scope.epoch, range, timeZone, channelKey, assistantId, workspaceId, skipSecondary ? 'light' : 'full');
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
      setData((prev) => (prev && prev.key === key ? { ...prev, refreshing: true } : prev));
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

          if (!skipSecondary && (stats.mainTokens == null || !stats.hourOfDay)) {
            // If primary request already returned granularity='hour', derive hourOfDay locally (P1-04)
            let derivedHourOfDay = stats.hourOfDay;
            if (!derivedHourOfDay && stats.granularity === 'hour') {
              const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });
              const bins = new Array<number>(24).fill(0);
              for (const point of stats.trend) {
                bins[Number(hourFmt.format(new Date(point.bucket)))] += point.totalTokens ?? point.inputTokens + point.outputTokens;
              }
              if (bins.reduce((n, v) => n + v, 0) === stats.totalTokens) {
                derivedHourOfDay = bins;
              }
            }

            const needMain = stats.mainTokens == null;
            const needHours = !derivedHourOfDay && request.granularity !== 'hour';

            if (needMain || needHours) {
              // Secondary enrichments use allSettled so a secondary failure never drops primary stats (P1-04)
              const [mainRes, hoursRes] = await Promise.allSettled([
                needMain ? tokenUsageStatisticsApi.getStatistics({ ...request, includeSubagent: false }) : Promise.resolve(null),
                needHours ? tokenUsageStatisticsApi.getStatistics({ ...request, granularity: 'hour' }) : Promise.resolve(null),
              ]);
              if (!current()) return;
              const main = mainRes.status === 'fulfilled' ? mainRes.value : null;
              const hours = hoursRes.status === 'fulfilled' ? hoursRes.value : null;
              let hourOfDay = derivedHourOfDay;
              if (!hourOfDay && hours?.granularity === 'hour') {
                const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });
                const bins = new Array<number>(24).fill(0);
                for (const point of hours.trend) {
                  bins[Number(hourFmt.format(new Date(point.bucket)))] += point.totalTokens ?? point.inputTokens + point.outputTokens;
                }
                if (bins.reduce((n, v) => n + v, 0) === hours.totalTokens) {
                  hourOfDay = bins;
                }
              }
              stats = {
                ...stats,
                mainTokens: stats.mainTokens ?? main?.totalTokens,
                hourOfDay,
              };
            } else if (derivedHourOfDay) {
              stats = { ...stats, hourOfDay: derivedHourOfDay };
            }
          }
          setData({ key, stats, now, error: null, refreshing: false });
        } while (dirty && current());
      } catch (error) {
        if (current()) {
          setData({
            key,
            now: new Date(),
            stats: null,
            error: error instanceof TokenUsageStatisticsUnavailableError ? 'unsupported' : 'failed',
            refreshing: false,
          });
        }
      } finally {
        inFlight = false;
        if (dirty && current()) void read();
      }
    };
    refreshers.add(read);
    void read();
    return () => { disposed = true; refreshers.delete(read); };
  }, [active, range, timeZone, scope, key, channelKey, assistantId, workspaceId, refreshers, skipSecondary]);
  return data?.key === key ? data : null;
}

export function useHomeTelemetry(
  range: HomeTimeRange,
  selection: HomeSelection,
  timeZone: string,
  isActive: boolean,
  options?: { includeAnnual?: boolean },
): { snapshot: HomeTelemetrySnapshot; refresh: () => void } {
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const assistantWorkspaces = useOptionalWorkspaceContext()?.allAssistantWorkspacesList ?? EMPTY_WORKSPACES;
  const { assistantPackId } = useCharacterPacks();
  const overview = useSuperAgentStore(s => s.overview);
  const subscribe = useSuperAgentStore(s => s.ensureSubscribed);
  const refreshRoster = useSuperAgentStore(s => s.refresh);
  const [manualRevision, setManualRevision] = useState(0);
  const [accentVersion, setAccentVersion] = useState(0);
  const [hourTick, setHourTick] = useState(0);
  const refreshers = useRef<RefreshSet>(new Set()).current;
  const refresh = useCallback(() => {
    refreshers.forEach(run => run());
    setManualRevision(v => v + 1);
  }, [refreshers]);

  const isQuotaOnly = selection?.type === 'quota_only';
  const hasLedgerSelection = Boolean(selection && !isQuotaOnly);
  const selectedWorkspace = selection?.type === 'agent'
    ? (assistantWorkspaces.find(w => w.id === selection.id)
      ?? assistantWorkspaces.find(w => (w.assistantId || w.id) === selection.id))
    : undefined;
  const filter: Filter = {
    channelKey: selection?.type === 'channel' ? selection.id : undefined,
    assistantId: selection?.type === 'agent' ? selection.id : undefined,
    workspaceId: selectedWorkspace?.id,
  };

  const global = useLedgerWindow(scope, isActive, range, timeZone, {}, refreshers);
  const focused = useLedgerWindow(scope, isActive && hasLedgerSelection, range, timeZone, filter, refreshers);

  // Dedicated 365-day daily activity window for heatmap & true streaks when requested and range !== 'all' (P1-01, P1-03)
  const includeAnnual = Boolean(options?.includeAnnual);
  const needsSeparateAnnual = isActive && includeAnnual && range !== 'all' && !isQuotaOnly;
  const annual = useLedgerWindow(
    scope,
    needsSeparateAnnual,
    'all',
    timeZone,
    hasLedgerSelection ? filter : {},
    refreshers,
    { skipSecondary: true },
  );

  // Cross-midnight local-calendar rollover & real-epoch hour-boundary refresh (handles DST repeated 01:00 - P1-07)
  useEffect(() => {
    if (!isActive || typeof window === 'undefined') return;
    const dateKey = createCalendarDateKeyFormatter(timeZone);
    const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });
    const hourIdentity = (d: Date) =>
      `${dateKey(d)}:${hourFmt.format(d)}:${Math.floor(d.getTime() / 1_800_000)}`;
    const initNow = new Date();
    let lastDay = dateKey(initNow);
    let lastHourKey = hourIdentity(initNow);
    const checkRollover = () => {
      if (document.visibilityState === 'hidden') return;
      const now = new Date();
      const nowDay = dateKey(now);
      const nowHourKey = hourIdentity(now);
      if (nowDay !== lastDay) {
        lastDay = nowDay;
        lastHourKey = nowHourKey;
        refresh();
        setHourTick((v) => v + 1);
      } else if (nowHourKey !== lastHourKey) {
        lastHourKey = nowHourKey;
        if (range === 'today') {
          setHourTick((v) => v + 1);
        }
      }
    };
    const timer = window.setInterval(checkRollover, 60_000);
    document.addEventListener('visibilitychange', checkRollover);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', checkRollover);
    };
  }, [isActive, timeZone, range, refresh]);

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
    const off = sessionNavStatusService.subscribeOrdering(() => {
      if (!queued) { queued = true; queueMicrotask(update); }
    });
    update();
    return () => { disposed = true; off(); };
  }, [isActive, scope]);

  const syncing = Boolean(global?.refreshing || (hasLedgerSelection && focused?.refreshing));

  const annualStatus: HomeAnnualActivityStatus = isQuotaOnly
    ? 'ready'
    : range === 'all'
      ? (
        (hasLedgerSelection ? focused?.error : global?.error)
        ?? (!(hasLedgerSelection ? focused : global) ? 'loading' : 'ready')
      )
      : includeAnnual
        ? (
          annual?.error
          ?? (!annual ? 'loading' : 'ready')
        )
        : 'idle';

  const { t: tHome, currentLanguage } = useI18n('scenes/personal-overview');
  const telemetryLabels: HomeTelemetryLabels = useMemo(() => ({
    locale: currentLanguage || 'zh-CN',
    todayPrefix: tHome('home.trend.todayPrefix'),
    monthToDate: tHome('home.trend.monthToDate'),
    sinceDay: (day: number) => tHome('home.trend.sinceDay', { day }),
  }), [tHome, currentLanguage]);

  const snapshot = useMemo(() => buildHomeTelemetrySnapshot({
    range,
    selection,
    timeZone,
    labels: telemetryLabels,
    now: range === 'today' ? new Date() : ((hasLedgerSelection ? focused : global)?.now ?? new Date()),
    rangeStats: global?.stats ?? null,
    focusedStats: focused?.stats ?? null,
    annualStats: isQuotaOnly
      ? null
      : range === 'all'
        ? (hasLedgerSelection ? focused?.stats : global?.stats) ?? null
        : (annual?.stats ?? null),
    annualStatus,
    loading: !global || (hasLedgerSelection && !focused),
    syncing,
    errorStatus: global?.error ?? (hasLedgerSelection ? focused?.error : null) ?? null,
    assistantWorkspaces,
    runningWorkspaces: activity?.scope === scope ? activity.ids : EMPTY_IDS,
    overview,
    assistantPackId,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [range, selection, timeZone, focused, global, annual, annualStatus, isQuotaOnly, hasLedgerSelection, syncing, assistantWorkspaces, scope, activity, overview, assistantPackId, accentVersion, hourTick, telemetryLabels]);

  return { snapshot, refresh };
}
