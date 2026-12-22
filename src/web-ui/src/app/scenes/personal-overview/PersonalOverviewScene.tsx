import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  BarChart3,
  ChevronDown,
  ChevronUp,
  Flame,
  LayoutGrid,
  RefreshCw,
  Share2,
} from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { useAppearance } from '@/infrastructure/appearance';
import { useNotification } from '@/shared/notification-system';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { SceneChromeContribution } from '@/app/components/SceneTopBar/SceneChrome';
import { useSceneChromeContext } from '@/app/components/SceneTopBar/sceneChromeContext';
import { useWorkbenchSnapStore } from '@/app/workbench/snap/workbenchSnapStore';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import { formatMonthShort, formatVibeTokens, maskAccountEmail, shortKeyHash } from './home/homeFormat';
import { HomePosterModal } from './home/HomePosterModal';
import type { HomeHeatDay, HomeSelection, HomeTimeRange } from './home/homeTelemetryTypes';
import { useHomeTelemetry } from './home/useHomeTelemetry';
import {
  isAntigravityChannel,
  isOfficialAntigravityProtocol,
  useVibeQuotaProviders,
  type VibeProviderQuota,
} from './home/useVibeQuotaProviders';
import { VibeAccountPicker } from './home/VibeAccountPicker';
import {
  VibeAnalogVuMeter,
  type VibeVuLedRow,
  type VibeVuTone,
} from './home/VibeAnalogVuMeter';
import { HOME_TREND_RANGES, VibeTrendChartCard } from './home/VibeTrendChartCard';
import { VibeModelsView } from './home/VibeModelsView';
import { VibeHeatmapView, type HeatmapSpan } from './home/VibeHeatmapView';
import './home/VibeBarHome.scss';

type HomeViewTab = 'overview' | 'models' | 'heatmap';
type GaugeWindowMode = 'primary' | 'secondary';

type SelectedSource =
  | { kind: 'all' }
  | { kind: 'channel'; id: string }
  | { kind: 'agent'; id: string }
  | { kind: 'quota_only_agy' };

const DEFAULT_VISIBLE_CHANNELS = 6;
const DEFAULT_VISIBLE_AGENTS = 8;
const OVERVIEW_HEAT_WEEKS = 36;
const OVERVIEW_HEAT_DAYS = OVERVIEW_HEAT_WEEKS * 7; // 252 days

const FILTER_RANGE_LABEL_KEYS: Record<HomeTimeRange, string> = {
  today: 'home.filter.today',
  '7d': 'home.filter.7d',
  '30d': 'home.filter.30d',
  '90d': 'home.filter.90d',
  all: 'home.filter.all',
};

function detectDocumentThemeMode(fallback: 'dark' | 'light'): 'dark' | 'light' {
  if (typeof document === 'undefined') return fallback;
  const attr = document.documentElement.getAttribute('data-openbitfun-appearance-mode');
  if (attr === 'dark' || attr === 'light') return attr;
  return fallback;
}

interface HeatTipState {
  text: string;
  x: number;
  y: number;
}

const PersonalOverviewScene: React.FC<{ isActive?: boolean }> = ({ isActive = true }) => {
  const { t, resolvedTimeZone, currentLanguage } = useI18n('scenes/personal-overview');
  const { appearances, selectedAppearanceId } = useAppearance();
  const { success: notifySuccess, error: notifyError } = useNotification();
  const surfaceScope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);

  const locale = currentLanguage || 'zh-CN';
  const [activeTab, setActiveTab] = useState<HomeViewTab>('overview');
  const [range, setRange] = useState<HomeTimeRange>('7d');
  const [heatmapSpan, setHeatmapSpan] = useState<HeatmapSpan>('all');
  const [selectedSource, setSelectedSource] = useState<SelectedSource>({ kind: 'all' });
  const [gaugeMode, setGaugeMode] = useState<GaugeWindowMode>('primary');
  const [showAllChannels, setShowAllChannels] = useState(false);
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [emailMasked, setEmailMasked] = useState(true);
  const [posterOpen, setPosterOpen] = useState(false);
  const [calibrationKey, setCalibrationKey] = useState(0);
  const [heatTip, setHeatTip] = useState<HeatTipState | null>(null);

  const activeAppearance = appearances.find((item) => item.id === selectedAppearanceId);
  const themeMode: 'dark' | 'light' =
    activeAppearance?.mode === 'dark' || activeAppearance?.mode === 'light'
      ? activeAppearance.mode
      : detectDocumentThemeMode('dark');

  const selection: HomeSelection = useMemo(() => {
    if (selectedSource.kind === 'channel') return { type: 'channel', id: selectedSource.id };
    if (selectedSource.kind === 'agent') return { type: 'agent', id: selectedSource.id };
    if (selectedSource.kind === 'quota_only_agy') {
      return { type: 'quota_only', id: 'antigravity', label: 'Antigravity' };
    }
    return null;
  }, [selectedSource]);

  const isVirtualQuotaOnly = selectedSource.kind === 'quota_only_agy';

  const { snapshot, refresh } = useHomeTelemetry(range, selection, resolvedTimeZone, isActive, { includeAnnual: true });
  const {
    antigravity,
    inspectAntigravityAccount,
    switchGlobalAntigravityAccount,
    refreshAntigravity,
    getQuotaForChannel,
  } = useVibeQuotaProviders(isActive);

  // Reset transient state on deactivation or surface switch (P1-22, P1-24)
  useEffect(() => {
    if (!isActive) {
      setPosterOpen(false);
      setEmailMasked(true);
      setHeatTip(null);
    }
  }, [isActive]);

  useEffect(() => onSurfaceActivated(() => {
    setSelectedSource({ kind: 'all' });
    setGaugeMode('primary');
    setPosterOpen(false);
    setEmailMasked(true);
    setHeatTip(null);
  }), []);

  // Re-mask account email whenever inspected account changes (P1-24)
  useEffect(() => {
    setEmailMasked(true);
  }, [antigravity.viewingAccountId]);

  const ready = !snapshot.loading && !snapshot.errorStatus;
  // Unified poster export gate across topbar, heatmap view, and modal (P1-B)
  const canExportPoster = ready && !snapshot.isQuotaOnly && Boolean(snapshot.annualActivityReady);

  useEffect(() => {
    if (!canExportPoster && posterOpen) {
      setPosterOpen(false);
    }
  }, [canExportPoster, posterOpen]);

  // Prefer explicit official protocol match before key/name fallback when migrating virtual Agy (Round 3)
  const antigravityChannel = useMemo(() => {
    const matches = snapshot.channels.filter((ch) => isAntigravityChannel(ch));
    return matches.find((ch) => isOfficialAntigravityProtocol(ch)) ?? matches[0] ?? null;
  }, [snapshot.channels]);

  useEffect(() => {
    if (selectedSource.kind === 'quota_only_agy' && antigravityChannel) {
      setSelectedSource({ kind: 'channel', id: antigravityChannel.id });
    }
  }, [selectedSource.kind, antigravityChannel]);

  // Unified quota context resolved in ONE place — global 'all' view ONLY surfaces strictly live quota (P0-07 & P1-19)
  const quotaContext: VibeProviderQuota | null = useMemo(() => {
    if (selectedSource.kind === 'quota_only_agy') return antigravity;
    if (selectedSource.kind === 'channel') {
      const ch = snapshot.channels.find((c) => c.id === selectedSource.id);
      return getQuotaForChannel(ch);
    }
    if (selectedSource.kind === 'all' && antigravity.canDisplayLiveQuota) {
      return antigravity;
    }
    return null;
  }, [selectedSource, snapshot.channels, getQuotaForChannel, antigravity]);

  const showLiveQuotaGauge = Boolean(
    quotaContext
    && quotaContext.canDisplayLiveQuota
    && quotaContext.primaryPool,
  );
  const showHistoricalQuotaGauge = Boolean(
    !showLiveQuotaGauge
    && quotaContext
    && quotaContext.hasHistoricalQuota
    && quotaContext.primaryPool
    && selectedSource.kind !== 'all',
  );
  const showAnyQuotaGauge = showLiveQuotaGauge || showHistoricalQuotaGauge;

  const handleSelectAll = useCallback(() => {
    setSelectedSource({ kind: 'all' });
    setGaugeMode('primary');
  }, []);

  const handleSelectChannel = useCallback((id: string) => {
    setGaugeMode('primary');
    setSelectedSource((prev) =>
      prev.kind === 'channel' && prev.id === id ? { kind: 'all' } : { kind: 'channel', id },
    );
  }, []);

  const handleSelectVirtualAntigravity = useCallback(() => {
    setGaugeMode('primary');
    setSelectedSource((prev) =>
      prev.kind === 'quota_only_agy' ? { kind: 'all' } : { kind: 'quota_only_agy' },
    );
  }, []);

  const handleSelectAgent = useCallback((id: string) => {
    setGaugeMode('primary');
    setSelectedSource((prev) =>
      prev.kind === 'agent' && prev.id === id ? { kind: 'all' } : { kind: 'agent', id },
    );
  }, []);

  const handleClearSelection = useCallback(() => {
    setSelectedSource({ kind: 'all' });
    setGaugeMode('primary');
  }, []);

  const handleRangeChange = useCallback((nextRange: HomeTimeRange) => {
    setRange(nextRange);
    if (nextRange === '30d' || nextRange === '90d' || nextRange === 'all') {
      setHeatmapSpan(nextRange);
    }
  }, []);

  const handleHeatmapSpanChange = useCallback((nextSpan: HeatmapSpan) => {
    setHeatmapSpan(nextSpan);
    setRange(nextSpan);
  }, []);

  const handleSelectTab = useCallback((tab: HomeViewTab) => {
    setActiveTab(tab);
    setHeatTip(null);
    if (tab === 'heatmap') {
      if (range === '30d' || range === '90d' || range === 'all') {
        setHeatmapSpan(range);
      } else {
        setRange(heatmapSpan);
      }
    }
  }, [range, heatmapSpan]);

  const handleOpenAnnualHeatmap = useCallback(() => {
    setHeatmapSpan('all');
    setRange('all');
    setActiveTab('heatmap');
  }, []);

  const handleRefreshAll = useCallback(() => {
    setCalibrationKey((k) => k + 1);
    refresh();
    void refreshAntigravity();
  }, [refresh, refreshAntigravity]);

  const handleNotify = useCallback((msg: string, level: 'success' | 'error' = 'success') => {
    if (level === 'error') {
      notifyError(msg);
    } else {
      notifySuccess(msg);
    }
  }, [notifySuccess, notifyError]);

  const handleConfirmSwitchActiveAccount = useCallback(async () => {
    const targetId = antigravity.viewingAccountId;
    if (!targetId) return;
    const ok = await switchGlobalAntigravityAccount(targetId);
    if (ok) {
      notifySuccess(t('home.hero.notifySwitched'));
    } else {
      notifyError(t('home.hero.notifySwitchFailed'));
    }
  }, [antigravity.viewingAccountId, switchGlobalAntigravityAccount, notifySuccess, notifyError, t]);

  // Duplicate channel name detector (uses immutable globalPrimaryModel + short hash - P1-20)
  const duplicateChannelNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ch of snapshot.channels) {
      counts.set(ch.name, (counts.get(ch.name) ?? 0) + 1);
    }
    return counts;
  }, [snapshot.channels]);

  const visibleChannels = useMemo(() => {
    if (showAllChannels) return snapshot.channels;
    const base = snapshot.channels.slice(0, DEFAULT_VISIBLE_CHANNELS);
    if (selectedSource.kind === 'channel' && !base.some((c) => c.id === selectedSource.id)) {
      const selected = snapshot.channels.find((c) => c.id === selectedSource.id);
      if (selected) return [...base, selected];
    }
    return base;
  }, [snapshot.channels, showAllChannels, selectedSource]);

  const hiddenChannelCount = Math.max(0, snapshot.channels.length - visibleChannels.length);

  // Real assistants list: no regex exclusion, expandable, selected agent always kept visible (P1-21)
  const snapshotAgents = snapshot.agents;
  const sortedAgents = useMemo(() => {
    const tokenOf = (a: typeof snapshotAgents[number]) =>
      selectedSource.kind === 'channel' ? (a.focusTokens ?? 0) : a.tokens;
    return snapshotAgents.slice().sort((a, b) => tokenOf(b) - tokenOf(a));
  }, [snapshotAgents, selectedSource.kind]);

  const visibleAgents = useMemo(() => {
    if (showAllAgents) return sortedAgents;
    const base = sortedAgents.slice(0, DEFAULT_VISIBLE_AGENTS);
    if (selectedSource.kind === 'agent' && !base.some((a) => a.id === selectedSource.id)) {
      const selected = sortedAgents.find((a) => a.id === selectedSource.id);
      if (selected) return [...base, selected];
    }
    return base;
  }, [sortedAgents, showAllAgents, selectedSource]);

  const hiddenAgentCount = Math.max(0, sortedAgents.length - visibleAgents.length);
  const maxAgentTokens = useMemo(() => {
    let m = 0;
    for (const a of sortedAgents) {
      const v = selectedSource.kind === 'channel' ? (a.focusTokens ?? 0) : a.tokens;
      if (v > m) m = v;
    }
    return Math.max(1, m);
  }, [sortedAgents, selectedSource.kind]);

  // Unified VU meter + 16-segment LED pool bank model
  const vuModel = useMemo(() => {
    if (showAnyQuotaGauge && quotaContext?.primaryPool) {
      const pool = quotaContext.primaryPool;
      const hasDual = Boolean(pool.weekly && pool.fiveHour);
      const effectiveMode: GaugeWindowMode = hasDual ? gaugeMode : 'primary';
      const win = effectiveMode === 'primary'
        ? (pool.weekly ?? pool.fiveHour ?? pool.otherWindows[0] ?? null)
        : (pool.fiveHour ?? pool.weekly ?? pool.otherWindows[0] ?? null);
      const pct = win ? win.remainingPercent : null;
      const isHistorical = !showLiveQuotaGauge;
      const isResetPassed = Boolean(win?.resetPassed || quotaContext.freshness === 'stale_reset_passed');
      const tone: VibeVuTone =
        isHistorical || isResetPassed
          ? 'stale'
          : pct == null
            ? 'muted'
            : pct < 20
              ? 'danger'
              : pct < 45
                ? 'warning'
                : 'healthy';

      const stampCode = effectiveMode === 'primary'
        ? (win?.window === '5h' ? '5H WINDOW' : 'WEEK RESERVE')
        : '5H WINDOW';
      const stampSub = isResetPassed
        ? t('home.gauge.resetPassedFoot')
        : isHistorical
          ? (quotaContext.staleLabel
            ? t('home.gauge.staleFoot', { label: quotaContext.staleLabel })
            : t('home.gauge.staleFootNoLabel'))
          : (win?.resetCountdown ?? (quotaContext.staleLabel
            ? t('home.gauge.updatedAt', { label: quotaContext.staleLabel })
            : t('home.gauge.liveQuota')));

      const pilotLabel = isHistorical ? 'CACHE' : pct != null && pct < 20 ? 'LOW' : 'LIVE';

      const ledRows: VibeVuLedRow[] = quotaContext.pools.slice(0, 3).map((p) => {
        const pWin = effectiveMode === 'primary'
          ? (p.weekly ?? p.fiveHour ?? p.otherWindows[0] ?? null)
          : (p.fiveHour ?? p.weekly ?? p.otherWindows[0] ?? null);
        const pPct = pWin ? pWin.remainingPercent : 0;
        return {
          key: p.id,
          name: p.name || p.shortName,
          percent: pPct,
          valueLabel: pWin ? `${Math.round(pPct)}%` : '—',
          isQuota: true,
          tone: isHistorical ? 'warn' : pPct < 20 ? 'low' : pPct < 45 ? 'warn' : 'ok',
          title: p.description ? `${p.name} · ${p.description}` : p.name,
        };
      });

      return {
        title: 'Antigravity',
        primaryToggle: t('home.gauge.weekToggle'),
        secondaryToggle: t('home.vu.fiveHourShort'),
        hasDualToggle: hasDual,
        effectiveMode,
        percent: pct,
        stampCode,
        stampSub,
        pilotLabel,
        tone,
        scanning: quotaContext.refreshing && pct == null,
        ledRows,
      };
    }

    if (quotaContext && (quotaContext.refreshing || quotaContext.status === 'loading')) {
      return {
        title: 'Antigravity',
        primaryToggle: t('home.gauge.weekToggle'),
        secondaryToggle: t('home.vu.fiveHourShort'),
        hasDualToggle: false,
        effectiveMode: 'primary' as GaugeWindowMode,
        percent: null,
        stampCode: 'QUOTA CHECK',
        stampSub: t('home.gauge.checkingOfficial'),
        pilotLabel: 'SYNC',
        tone: 'accent' as VibeVuTone,
        scanning: true,
        ledRows: [] as VibeVuLedRow[],
      };
    }

    if (quotaContext && selectedSource.kind !== 'all') {
      return {
        title: 'Antigravity',
        primaryToggle: t('home.gauge.weekToggle'),
        secondaryToggle: t('home.vu.fiveHourShort'),
        hasDualToggle: false,
        effectiveMode: 'primary' as GaugeWindowMode,
        percent: null,
        stampCode: 'NO QUOTA',
        stampSub: quotaContext.message || t('home.gauge.noQuota'),
        pilotLabel: 'IDLE',
        tone: 'muted' as VibeVuTone,
        scanning: false,
        ledRows: [] as VibeVuLedRow[],
      };
    }

    const isChannel = selectedSource.kind === 'channel' && snapshot.focusChannel;
    const channelSharePct =
      isChannel && snapshot.totalAll > 0 && !snapshot.syncing
        ? Math.min(100, Math.round((snapshot.focusTotal / snapshot.totalAll) * 1000) / 10)
        : null;
    const mainSharePct =
      snapshot.focusTotal > 0 && snapshot.focusMain !== null
        ? Math.min(100, Math.round((snapshot.focusMain / snapshot.focusTotal) * 1000) / 10)
        : null;

    const secondaryPct = isChannel ? channelSharePct : mainSharePct;
    const hasDual = secondaryPct !== null;
    const effectiveMode: GaugeWindowMode = hasDual ? gaugeMode : 'primary';
    const pct = effectiveMode === 'primary' ? snapshot.cacheHitPct : secondaryPct;

    const topModels = snapshot.isQuotaOnly ? [] : snapshot.modelsLeaderboard.slice(0, 3);
    const maxModelTok = Math.max(1, topModels[0]?.tokens ?? 1);
    const ledRows: VibeVuLedRow[] = topModels.map((m) => ({
      key: m.key,
      name: m.name,
      percent: Math.min(100, Math.round((m.tokens / maxModelTok) * 100)),
      valueLabel: formatVibeTokens(m.tokens, locale),
      isQuota: false,
      tone: 'accent',
      title: `${m.name} · ${formatVibeTokens(m.tokens, locale)}`,
    }));

    return {
      title: effectiveMode === 'primary'
        ? (snapshot.focusLabel
          ? `${snapshot.focusLabel} · ${t('home.gauge.cacheToggle')}`
          : (snapshot.cacheHitQuality === 'partial' ? t('home.gauge.cacheHitPartialTitle') : t('home.gauge.cacheHitTitle')))
        : (isChannel ? `${snapshot.focusLabel ?? ''} · ${t('home.gauge.channelShare')}` : t('home.gauge.sessionShare')),
      primaryToggle: t('home.vu.hitShort'),
      secondaryToggle: isChannel ? t('home.gauge.shareToggle') : t('home.vu.mainShort'),
      hasDualToggle: hasDual,
      effectiveMode,
      percent: ready ? pct : null,
      stampCode: effectiveMode === 'primary' ? 'CACHE HIT' : isChannel ? 'CHANNEL SHARE' : 'MAIN SESSION',
      stampSub: ready
        ? t('home.vu.localTelemetry')
        : t('home.gauge.loadingLedger'),
      pilotLabel: 'SYNC',
      tone: (ready && pct != null && pct < 25 ? 'warning' : 'healthy') as VibeVuTone,
      scanning: false,
      ledRows,
    };
  }, [showAnyQuotaGauge, showLiveQuotaGauge, quotaContext, gaugeMode, selectedSource, snapshot, ready, locale, t]);

  // Keep gaugeMode clamped back to 'primary' when dual toggle disappears (P1-22)
  useEffect(() => {
    if (!vuModel.hasDualToggle && gaugeMode !== 'primary') {
      setGaugeMode('primary');
    }
  }, [vuModel.hasDualToggle, gaugeMode]);

  // Only show Antigravity account email when quotaContext is active (P1-19 & P1-24)
  const rawAccountIdentity = quotaContext?.accountEmail || quotaContext?.accountLabel || null;
  const hasRealAccountTag = Boolean(quotaContext && rawAccountIdentity);
  const maskedAccountText = rawAccountIdentity
    ? (emailMasked ? maskAccountEmail(rawAccountIdentity) : rawAccountIdentity)
    : null;

  const antigravityTabPct =
    antigravity.canDisplayLiveQuota
      ? (antigravity.primaryPool?.weekly?.remainingPercent
        ?? antigravity.primaryPool?.fiveHour?.remainingPercent
        ?? null)
      : null;

  // 36-week (252-day) full-width adaptive heatmap matrix grouped by week columns
  const heatWeeks = useMemo(() => {
    const slice = snapshot.heatDays.slice(-OVERVIEW_HEAT_DAYS);
    const cols: HomeHeatDay[][] = [];
    for (let i = 0; i < slice.length; i += 7) {
      cols.push(slice.slice(i, i + 7));
    }
    return cols;
  }, [snapshot.heatDays]);

  const maxRecentHeat = useMemo(() => {
    let m = 1;
    for (const col of heatWeeks) {
      for (const d of col) {
        if (d.inRange !== false && d.total > m) m = d.total;
      }
    }
    return m;
  }, [heatWeeks]);

  const overviewMonthTicks = useMemo(() => {
    if (heatWeeks.length === 0) return [];
    const count = Math.min(9, heatWeeks.length);
    const ticks: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const colIdx = Math.min(heatWeeks.length - 1, Math.round((i / Math.max(1, count - 1)) * (heatWeeks.length - 1)));
      const iso = heatWeeks[colIdx]?.[0]?.date;
      if (iso) ticks.push(formatMonthShort(iso, locale));
    }
    return ticks;
  }, [heatWeeks, locale]);

  const topOverviewModels = useMemo(
    () => (isVirtualQuotaOnly ? [] : snapshot.modelsLeaderboard.slice(0, 3)),
    [isVirtualQuotaOnly, snapshot.modelsLeaderboard],
  );
  const topModelTokens = topOverviewModels[0]?.tokens ?? 1;

  const interactionContextKey = `${surfaceScope.epoch}:${selectedSource.kind}:${
    selectedSource.kind === 'channel' || selectedSource.kind === 'agent' ? selectedSource.id : ''
  }:${range}`;

  const handleHeatCellEnter = useCallback((ev: React.MouseEvent<HTMLSpanElement>, day: HomeHeatDay) => {
    const rect = ev.currentTarget.getBoundingClientRect();
    const isOut = day.inRange === false;
    const valText = isOut
      ? t('home.overviewRow.notQueried')
      : day.total > 0
        ? `${formatVibeTokens(day.total, locale)} tokens`
        : t('home.overviewRow.restDay');
    setHeatTip({
      text: `${day.date} · ${valText}`,
      x: rect.left + rect.width / 2,
      y: rect.top - 8,
    });
  }, [locale, t]);

  // Scene chrome hosting: in the main shell the view switcher & top actions are hoisted into
  // the shared SceneTopBar; standalone/snap rendering keeps a local header.
  const sceneChrome = useSceneChromeContext();
  const snapActive = useWorkbenchSnapStore((s) => s.active);
  const hostedInShellTopBar = Boolean(sceneChrome && !snapActive);

  const viewSwitcher = (
    <nav
      className={hostedInShellTopBar ? 'vb-chrome-tabs' : 'vb-top-tabs'}
      role="tablist"
      aria-label={t('home.tabs.ariaLabel')}
    >
      <button
        type="button"
        role="tab"
        id="vb-tab-overview"
        aria-selected={activeTab === 'overview'}
        aria-controls="vb-panel-overview"
        className={`${hostedInShellTopBar ? 'vb-chrome-tab' : 'vb-top-tab'}${activeTab === 'overview' ? ' is-active' : ''}`}
        data-testid="flint-home-tab-overview"
        onClick={() => handleSelectTab('overview')}
      >
        <LayoutGrid size={13} aria-hidden="true" />
        <span>{t('home.tabs.overview')}</span>
      </button>
      <button
        type="button"
        role="tab"
        id="vb-tab-models"
        aria-selected={activeTab === 'models'}
        aria-controls="vb-panel-models"
        className={`${hostedInShellTopBar ? 'vb-chrome-tab' : 'vb-top-tab'}${activeTab === 'models' ? ' is-active' : ''}`}
        data-testid="flint-home-tab-models"
        onClick={() => handleSelectTab('models')}
      >
        <BarChart3 size={13} aria-hidden="true" />
        <span>{t('home.tabs.models')}</span>
      </button>
      <button
        type="button"
        role="tab"
        id="vb-tab-heatmap"
        aria-selected={activeTab === 'heatmap'}
        aria-controls="vb-panel-heatmap"
        className={`${hostedInShellTopBar ? 'vb-chrome-tab' : 'vb-top-tab'}${activeTab === 'heatmap' ? ' is-active' : ''}`}
        data-testid="flint-home-tab-heatmap"
        onClick={() => handleSelectTab('heatmap')}
      >
        <Flame size={13} aria-hidden="true" />
        <span>{t('home.tabs.heatmap')}</span>
      </button>
    </nav>
  );

  const topActions = (
    <div className={hostedInShellTopBar ? 'vb-chrome-actions' : 'vb-top-actions'}>
      {selectedSource.kind !== 'all' ? (
        <button
          type="button"
          className={hostedInShellTopBar ? 'vb-chrome-btn' : 'vb-ghost-btn is-accent'}
          data-testid="flint-home-clear-focus"
          title={isVirtualQuotaOnly ? 'Antigravity' : snapshot.focusLabel ?? ''}
          onClick={handleClearSelection}
        >
          <span className={hostedInShellTopBar ? 'vb-chrome-btn-text' : 'vb-focus-clear-text'}>
            {isVirtualQuotaOnly ? 'Antigravity' : snapshot.focusLabel}
          </span>
          <span aria-hidden="true">✕</span>
        </button>
      ) : null}

      <button
        type="button"
        className={hostedInShellTopBar ? 'vb-chrome-btn' : 'vb-ghost-btn'}
        data-testid="flint-home-open-poster"
        disabled={!canExportPoster}
        title={
          !snapshot.annualActivityReady && !snapshot.isQuotaOnly
            ? t('home.actions.shareTitleNotReady')
            : t('home.actions.shareTitleReady')
        }
        onClick={() => {
          if (canExportPoster) setPosterOpen(true);
        }}
      >
        <Share2 size={13} aria-hidden="true" />
        <span>{t('home.actions.share')}</span>
      </button>

      <button
        type="button"
        className={hostedInShellTopBar ? 'vb-chrome-btn' : 'vb-ghost-btn'}
        data-testid="flint-home-refresh-all"
        title={t('home.actions.refreshTitle')}
        aria-label={t('home.actions.refreshAria')}
        onClick={handleRefreshAll}
      >
        <RefreshCw size={13} className={antigravity.refreshing ? 'vb-spin' : undefined} aria-hidden="true" />
        <span>{antigravity.refreshing ? t('home.actions.refreshing') : t('home.actions.refresh')}</span>
      </button>
    </div>
  );

  return (
    <div
      className="personal-overview vb-home"
      data-openbitfun-scene="personal-overview"
      data-openbitfun-part="root"
      data-home-mode={themeMode}
      data-testid="flint-home-root"
    >
      <div className="vb-scene-wrap">
        {hostedInShellTopBar ? (
          <SceneChromeContribution sceneId="personal-overview">
            <div className="vb-chrome-cluster">
              {viewSwitcher}
              {topActions}
            </div>
          </SceneChromeContribution>
        ) : (
          <header className="vb-topbar">
            <div className="vb-top-left">{viewSwitcher}</div>
            {topActions}
          </header>
        )}

        <div className="vb-canvas-scroll">
          <div className="vb-canvas-inner">
            {/* Swiss 1px Hairline Filter Rail: Scope Tabs + Lightweight Time Scale */}
            <section className="vb-filter-rail" aria-label={t('home.sources.ariaStrip')}>
              <div
                className={`vb-scope-tabs${showAllChannels ? ' is-expanded' : ''}`}
                role="tablist"
                aria-label={t('home.sources.ariaFilter')}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selectedSource.kind === 'all'}
                  className={`vb-scope-tab${selectedSource.kind === 'all' ? ' is-active' : ''}`}
                  data-testid="flint-home-channel-all"
                  onClick={handleSelectAll}
                >
                  <span>{t('home.sources.all')}</span>
                </button>

                {!antigravityChannel && (antigravity.accounts.length > 0 || antigravity.status === 'ok') ? (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedSource.kind === 'quota_only_agy'}
                    className={`vb-scope-tab${selectedSource.kind === 'quota_only_agy' ? ' is-active' : ''}`}
                    data-testid="flint-home-channel-antigravity"
                    onClick={handleSelectVirtualAntigravity}
                  >
                    <span>Antigravity</span>
                    {antigravityTabPct != null ? (
                      <span className={`vb-scope-num${antigravityTabPct < 20 ? ' is-low' : ''}`}>
                        {Math.round(antigravityTabPct)}%
                      </span>
                    ) : null}
                  </button>
                ) : null}

                {visibleChannels.map((ch) => {
                  const isSelected = selectedSource.kind === 'channel' && selectedSource.id === ch.id;
                  const isAgy = isAntigravityChannel(ch);
                  const sharePct = snapshot.totalAll > 0 ? Math.round((ch.tokens / snapshot.totalAll) * 100) : 0;
                  const pctText =
                    isAgy && antigravityTabPct != null
                      ? `${Math.round(antigravityTabPct)}%`
                      : `${sharePct}%`;
                  const isLow = isAgy && antigravityTabPct != null && antigravityTabPct < 20;
                  const isDup = (duplicateChannelNames.get(ch.name) ?? 0) > 1;
                  const disambiguator = ch.globalPrimaryModel || shortKeyHash(ch.key);
                  const displayTitle = isDup ? `${ch.name} (${disambiguator})` : ch.name;

                  return (
                    <button
                      key={ch.id}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      className={`vb-scope-tab${isSelected ? ' is-active' : ''}`}
                      data-testid={`flint-home-channel-${ch.id}`}
                      title={displayTitle}
                      onClick={() => handleSelectChannel(ch.id)}
                    >
                      <span className="vb-scope-name">{ch.name}</span>
                      <span className={`vb-scope-num${isLow ? ' is-low' : ''}`}>{pctText}</span>
                    </button>
                  );
                })}

                {hiddenChannelCount > 0 || showAllChannels ? (
                  <button
                    type="button"
                    className="vb-scope-expand"
                    onClick={() => setShowAllChannels((v) => !v)}
                  >
                    {showAllChannels ? (
                      <>
                        <ChevronUp size={12} aria-hidden="true" />
                        <span>{t('home.sources.collapse')}</span>
                      </>
                    ) : (
                      <>
                        <ChevronDown size={12} aria-hidden="true" />
                        <span>{t('home.sources.more', { count: hiddenChannelCount })}</span>
                      </>
                    )}
                  </button>
                ) : null}
              </div>

              <div className="vb-time-scale" role="group" aria-label={t('home.trend.rangeAria')}>
                {HOME_TREND_RANGES.map((item) => (
                  <button
                    key={item}
                    type="button"
                    className={`vb-time-btn${range === item ? ' is-active' : ''}`}
                    data-testid={`flint-home-range-${item}`}
                    aria-pressed={range === item}
                    onClick={() => handleRangeChange(item)}
                  >
                    {t(FILTER_RANGE_LABEL_KEYS[item])}
                  </button>
                ))}
              </div>
            </section>

            {snapshot.errorStatus ? (
              <div className="vb-error-banner" role="alert">
                <span>
                  {snapshot.errorStatus === 'unsupported'
                    ? t('home.error.unsupported')
                    : t('home.error.failed')}
                </span>
                <button type="button" className="vb-error-retry" onClick={refresh}>
                  {t('home.error.retry')}
                </button>
              </div>
            ) : null}

            {/* TAB 1: OVERVIEW (Smartisan VU + 1:1 Pixel SVG Trend + Balanced 36:64 Lower Dock) */}
            {activeTab === 'overview' ? (
              <main
                id="vb-panel-overview"
                role="tabpanel"
                aria-labelledby="vb-tab-overview"
                className="vb-tab-pane"
                data-testid="flint-home-overview-view"
              >
                <section
                  className="vb-stage-top"
                  data-openbitfun-scene="personal-overview"
                  data-openbitfun-part="metrics"
                >
                  {/* Left 36%: Unified Smartisan Analog VU Meter + 16-segment LED Bank */}
                  <article className="vb-card vb-vu-card" data-testid="flint-home-gauge-card">
                    <div className="vb-card-head">
                      <div className="vb-vu-head-left">
                        <h2 className="vb-card-label" title={vuModel.title}>{vuModel.title}</h2>
                        {hasRealAccountTag && maskedAccountText && (!quotaContext || quotaContext.accounts.length <= 1) ? (
                          <button
                            type="button"
                            className="vb-account-mask-chip"
                            aria-pressed={!emailMasked}
                            title={t('home.hero.maskToggleTitle')}
                            onClick={() => setEmailMasked((v) => !v)}
                          >
                            {maskedAccountText}
                          </button>
                        ) : null}
                        {quotaContext && quotaContext.accounts.length > 1 ? (
                          <VibeAccountPicker
                            accounts={quotaContext.accounts}
                            viewingAccountId={quotaContext.viewingAccountId ?? null}
                            emailMasked={emailMasked}
                            isActive={isActive}
                            onInspect={inspectAntigravityAccount}
                          />
                        ) : null}
                      </div>

                      {vuModel.hasDualToggle ? (
                        <div className="vb-vu-switch" role="group" aria-label={t('home.gauge.toggleAria')}>
                          <button
                            type="button"
                            aria-pressed={vuModel.effectiveMode === 'primary'}
                            className={vuModel.effectiveMode === 'primary' ? 'is-active' : undefined}
                            onClick={() => setGaugeMode('primary')}
                          >
                            {vuModel.primaryToggle}
                          </button>
                          <button
                            type="button"
                            aria-pressed={vuModel.effectiveMode === 'secondary'}
                            className={vuModel.effectiveMode === 'secondary' ? 'is-active' : undefined}
                            onClick={() => setGaugeMode('secondary')}
                          >
                            {vuModel.secondaryToggle}
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {/* Explicit confirm-switch bar when previewing a non-active Antigravity account (P1-16) */}
                    {quotaContext && quotaContext.accounts.length > 1 && !quotaContext.isViewingActiveAccount ? (
                      <div className="vb-vu-account-notice">
                        <button
                          type="button"
                          className="vb-account-mask-chip"
                          aria-pressed={!emailMasked}
                          title={t('home.hero.maskToggleTitle')}
                          onClick={() => setEmailMasked((v) => !v)}
                        >
                          {emailMasked ? t('home.vu.showEmail') : t('home.vu.hideEmail')}
                        </button>
                        <button
                          type="button"
                          className="vb-vu-confirm-btn"
                          data-testid="flint-home-confirm-switch-account"
                          disabled={quotaContext.switchingAccount}
                          onClick={() => void handleConfirmSwitchActiveAccount()}
                        >
                          {quotaContext.switchingAccount ? t('home.hero.switching') : t('home.hero.setActiveAccount')}
                        </button>
                      </div>
                    ) : null}

                    <VibeAnalogVuMeter
                      percent={vuModel.percent}
                      stampCode={vuModel.stampCode}
                      stampSub={vuModel.stampSub}
                      pilotLabel={vuModel.pilotLabel}
                      tone={vuModel.tone}
                      scanning={vuModel.scanning}
                      ariaLabel={vuModel.title}
                      calibrationKey={calibrationKey}
                      ledRows={vuModel.ledRows}
                      onLedRowClick={() => handleSelectTab('models')}
                      onCalibrate={() => {
                        if (quotaContext) void refreshAntigravity();
                      }}
                    />
                  </article>

                  {/* Right 64%: 1:1 Pixel SVG Silk Spline Trend Chart + Zero-Occlusion Scrubbing */}
                  <VibeTrendChartCard
                    snapshot={snapshot}
                    range={range}
                    locale={locale}
                    contextKey={interactionContextKey}
                    emptyScopeNotice={
                      isVirtualQuotaOnly
                        ? {
                          title: t('home.trend.emptyScopeTitle'),
                          description: t('home.trend.emptyScopeDesc'),
                          actionLabel: t('home.trend.emptyScopeAction'),
                          onAction: handleSelectAll,
                        }
                        : null
                    }
                    onRangeChange={handleRangeChange}
                    onOpenModels={() => handleSelectTab('models')}
                  />
                </section>

                {/* Balanced 36% : 64% Lower Dock aligned with upper seam */}
                <section className="vb-card vb-stage-bottom">
                  <div className="vb-dock-col">
                    <div className="vb-card-head">
                      <h2 className="vb-card-label">{t('home.vu.topModelsTitle')}</h2>
                      <button
                        type="button"
                        className="vb-link-subtle"
                        onClick={() => handleSelectTab('models')}
                      >
                        {t('home.overviewRow.viewAll')}
                      </button>
                    </div>

                    <div className="vb-model-list">
                      {isVirtualQuotaOnly ? (
                        <div className="vb-empty-state">
                          <span>{t('home.modelsView.quotaOnlyEmpty')}</span>
                        </div>
                      ) : ready && topOverviewModels.length > 0 ? (
                        topOverviewModels.map((model, idx) => {
                          const ratio = Math.max(0.03, Math.min(1, model.tokens / topModelTokens));
                          const tipParts = [
                            t('home.overviewRow.input', { tokens: formatVibeTokens(model.inputTokens, locale) }),
                            model.cachedTokens > 0
                              ? t('home.overviewRow.cache', { tokens: formatVibeTokens(model.cachedTokens, locale) })
                              : null,
                            model.cacheHitRate != null
                              ? `${t('home.overviewRow.hit', { percent: Math.round(model.cacheHitRate * 100) })}${
                                model.cacheHitQuality === 'partial' ? t('home.overviewRow.partialTag') : ''
                              }`
                              : null,
                            t('home.overviewRow.requests', { count: model.requests.toLocaleString('en-US') }),
                          ].filter(Boolean);

                          return (
                            <div key={model.key} className="vb-model-row">
                              <span className="vb-model-rank">{String(idx + 1).padStart(2, '0')}</span>
                              <span className="vb-model-name" title={model.name}>{model.name}</span>
                              <div className="vb-thin-track" aria-hidden="true">
                                <div
                                  className={`vb-thin-fill${idx > 0 ? ' is-muted' : ''}`}
                                  style={{ transform: `scaleX(${ratio})` }}
                                />
                              </div>
                              <span className="vb-model-val">{formatVibeTokens(model.tokens, locale)}</span>
                              <span className="vb-row-tip" role="tooltip" data-motion="presence">{tipParts.join(' · ')}</span>
                            </div>
                          );
                        })
                      ) : (
                        <div className="vb-empty-state">
                          <span>{snapshot.loading ? t('home.overviewRow.loading') : t('home.overviewRow.empty')}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="vb-dock-vsplit" aria-hidden="true" />

                  <div className="vb-dock-col">
                    <div className="vb-card-head">
                      <h2 className="vb-card-label">{t('home.overviewRow.heatAndAssistants')}</h2>
                      <button
                        type="button"
                        className="vb-link-subtle"
                        onClick={handleOpenAnnualHeatmap}
                      >
                        <span className="vb-tabular">
                          {ready && snapshot.annualActivityReady
                            ? t('home.gauge.streakFoot', { count: snapshot.currentStreak })
                            : snapshot.annualStatus === 'failed' || snapshot.annualStatus === 'unsupported'
                              ? t('home.kpi.annualUnavailable')
                              : t('home.kpi.annualLoading')}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{t('home.overviewRow.annualHeatmap')}</span>
                      </button>
                    </div>

                    {snapshot.isQuotaOnly ? (
                      <div className="vb-empty-state">
                        <span>{t('home.overviewRow.quotaOnlyHeatEmpty')}</span>
                        <button type="button" className="vb-link-subtle" onClick={handleSelectAll}>
                          {t('home.overviewRow.switchToAll')}
                        </button>
                      </div>
                    ) : (
                      <>
                        <div
                          className="vb-heat-well"
                          data-openbitfun-scene="personal-overview"
                          data-openbitfun-part="activity"
                          onMouseLeave={() => setHeatTip(null)}
                        >
                          <div className="vb-heat-months" aria-hidden="true">
                            {overviewMonthTicks.map((lbl, idx) => (
                              <span key={`${lbl}-${idx}`}>{lbl}</span>
                            ))}
                          </div>
                          <div
                            className="vb-heat-matrix-36"
                            style={{ gridTemplateColumns: `repeat(${Math.max(1, heatWeeks.length)}, minmax(0, 1fr))` }}
                            aria-label={t('home.vu.heat36Aria')}
                          >
                            {heatWeeks.map((week, wIdx) => (
                              <div className="vb-heat-col" key={week[0]?.date ?? wIdx}>
                                {week.map((day) => {
                                  const isOut = day.inRange === false;
                                  const ratio = isOut ? 0 : day.total / maxRecentHeat;
                                  const lv: 0 | 1 | 2 | 3 | 4 =
                                    isOut || day.total <= 0 ? 0 : ratio < 0.2 ? 1 : ratio < 0.45 ? 2 : ratio < 0.72 ? 3 : 4;
                                  return (
                                    <span
                                      key={day.date}
                                      className={`vb-heat-cell-sq${lv > 0 ? ` lv-${lv}` : ''}${isOut ? ' is-out' : ''}`}
                                      onMouseEnter={(ev) => handleHeatCellEnter(ev, day)}
                                    />
                                  );
                                })}
                              </div>
                            ))}
                          </div>
                        </div>

                        {sortedAgents.length > 0 ? (
                          <div
                            className="vb-agent-grid"
                            data-openbitfun-scene="personal-overview"
                            data-openbitfun-part="agents"
                          >
                            {visibleAgents.map((agent) => {
                              const isSelected = selectedSource.kind === 'agent' && selectedSource.id === agent.id;
                              const displayedTokens =
                                selectedSource.kind === 'channel' ? (agent.focusTokens ?? 0) : agent.tokens;
                              const valText =
                                agent.attributionAvailable === false
                                  ? '—'
                                  : displayedTokens > 0
                                    ? formatVibeTokens(displayedTokens, locale)
                                    : '0';
                              const barScale =
                                agent.attributionAvailable === false
                                  ? 0
                                  : Math.max(0.03, Math.min(1, displayedTokens / maxAgentTokens));

                              return (
                                <button
                                  key={agent.id}
                                  type="button"
                                  className={`vb-agent-tile${isSelected ? ' is-active' : ''}`}
                                  data-testid={`flint-home-agent-${agent.id}`}
                                  aria-pressed={isSelected}
                                  title={agent.name}
                                  onClick={() => handleSelectAgent(agent.id)}
                                >
                                  <div className="vb-agent-top">
                                    <span className="vb-agent-id">
                                      <span className="vb-agent-av">
                                        <AssistantAvatar
                                          size={20}
                                          presetId={agent.avatarPresetId}
                                          emoji={agent.avatarEmoji}
                                          stableKey={agent.stableKey}
                                          name={agent.name}
                                          status={agent.status === 'online' ? 'running' : 'idle'}
                                          active={isActive && agent.status === 'online'}
                                          animate={isActive && agent.status === 'online'}
                                          fps={8}
                                          decorative
                                        />
                                      </span>
                                      <span className="vb-agent-name">{agent.name}</span>
                                    </span>
                                    <span className="vb-agent-tok">{valText}</span>
                                  </div>
                                  <div className="vb-agent-bar" aria-hidden="true">
                                    <div
                                      className="vb-agent-bar-fill"
                                      style={{ transform: `scaleX(${barScale})` }}
                                    />
                                  </div>
                                </button>
                              );
                            })}
                            {hiddenAgentCount > 0 || showAllAgents ? (
                              <button
                                type="button"
                                className="vb-agent-tile vb-agent-tile-more"
                                onClick={() => setShowAllAgents((v) => !v)}
                              >
                                {showAllAgents
                                  ? t('home.overviewRow.collapse')
                                  : t('home.overviewRow.more', { count: hiddenAgentCount })}
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>
                </section>
              </main>
            ) : null}

            {/* TAB 2: MODELS & POOLS (Sortable Table + Isolated Quota Pools) */}
            {activeTab === 'models' ? (
              <div
                id="vb-panel-models"
                role="tabpanel"
                aria-labelledby="vb-tab-models"
                className="vb-tab-pane"
              >
                <VibeModelsView
                  snapshot={snapshot}
                  range={range}
                  locale={locale}
                  quotaContext={quotaContext}
                  isVirtualQuotaOnly={isVirtualQuotaOnly}
                  onRangeChange={handleRangeChange}
                  onRefreshQuota={() => { void refreshAntigravity(); }}
                />
              </div>
            ) : null}

            {/* TAB 3: HEATMAP & ACTIVITY */}
            {activeTab === 'heatmap' ? (
              <div
                id="vb-panel-heatmap"
                role="tabpanel"
                aria-labelledby="vb-tab-heatmap"
                className="vb-tab-pane"
              >
                <VibeHeatmapView
                  snapshot={snapshot}
                  locale={locale}
                  span={heatmapSpan}
                  onSpanChange={handleHeatmapSpanChange}
                  contextKey={interactionContextKey}
                  onOpenPoster={() => {
                    if (canExportPoster) setPosterOpen(true);
                  }}
                  onRetryAnnual={refresh}
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {heatTip ? (
        <div
          className="vb-heat-tip is-visible"
          style={{ left: `${heatTip.x}px`, top: `${heatTip.y}px` }}
          aria-hidden="true"
        >
          {heatTip.text}
        </div>
      ) : null}

      <HomePosterModal
        open={posterOpen && canExportPoster}
        snapshot={snapshot}
        locale={locale}
        initialThemeMode={themeMode}
        onClose={() => setPosterOpen(false)}
        onNotify={handleNotify}
      />
    </div>
  );
};

export default PersonalOverviewScene;
