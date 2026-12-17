import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  Activity,
  BarChart3,
  Calendar,
  ChevronDown,
  ChevronUp,
  Clock,
  Flame,
  LayoutGrid,
  RefreshCw,
  Share2,
  Zap,
} from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { useAppearance } from '@/infrastructure/appearance';
import { useNotification } from '@/shared/notification-system';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { SceneChromeContribution } from '@/app/components/SceneTopBar/SceneChrome';
import { useSceneChromeContext } from '@/app/components/SceneTopBar/sceneChromeContext';
import { useWorkbenchSnapStore } from '@/app/workbench/snap/workbenchSnapStore';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import { formatUsd, formatVibeTokens, maskAccountEmail, shortKeyHash } from './home/homeFormat';
import { HomePosterModal } from './home/HomePosterModal';
import type { HomeSelection, HomeTimeRange } from './home/homeTelemetryTypes';
import { useHomeTelemetry } from './home/useHomeTelemetry';
import {
  isAntigravityChannel,
  isOfficialAntigravityProtocol,
  useVibeQuotaProviders,
  type VibeProviderQuota,
} from './home/useVibeQuotaProviders';
import {
  detectProviderBrand,
  shortProviderTag,
  VibeProviderIcon,
} from './home/VibeProviderIcons';
import { VibeAccountPicker } from './home/VibeAccountPicker';
import { VibeSegmentedGauge, type VibeGaugeTone } from './home/VibeSegmentedGauge';
import { VibeTrendChartCard } from './home/VibeTrendChartCard';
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

const HOME_RANGE_SHORT_KEYS: Record<HomeTimeRange, string> = {
  today: 'home.rangeShort.today',
  '7d': 'home.rangeShort.7d',
  '30d': 'home.rangeShort.30d',
  '90d': 'home.rangeShort.90d',
  all: 'home.rangeShort.all',
};

function detectDocumentThemeMode(fallback: 'dark' | 'light'): 'dark' | 'light' {
  if (typeof document === 'undefined') return fallback;
  const attr = document.documentElement.getAttribute('data-openbitfun-appearance-mode');
  if (attr === 'dark' || attr === 'light') return attr;
  return fallback;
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
    }
  }, [isActive]);

  useEffect(() => onSurfaceActivated(() => {
    setSelectedSource({ kind: 'all' });
    setGaugeMode('primary');
    setPosterOpen(false);
    setEmailMasked(true);
  }), []);

  // Re-mask account email whenever inspected account changes (P1-24)
  useEffect(() => {
    setEmailMasked(true);
  }, [antigravity.viewingAccountId]);

  const ready = !snapshot.loading && !snapshot.errorStatus;
  // Unified poster export gate across sidebar, heatmap view, and modal (P1-B)
  const canExportPoster = ready && !snapshot.isQuotaOnly && Boolean(snapshot.annualActivityReady);

  // Close poster modal immediately if entering virtual quota-only scope or annual data becomes unready (P0-05 & P1-B)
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

  // If virtual Antigravity was selected and a real Antigravity channel appears after range switch, migrate cleanly (P1-18)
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

  // Single authoritative live-quota gate vs explicit historical/cached fallback (P0-07)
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

  // Keep Heatmap span, 24h Hourly Pulse, and Poster on the exact same range (P1-C)
  const handleHeatmapSpanChange = useCallback((nextSpan: HeatmapSpan) => {
    setHeatmapSpan(nextSpan);
    setRange(nextSpan);
  }, []);

  const handleSelectTab = useCallback((tab: HomeViewTab) => {
    setActiveTab(tab);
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

  // Compute gauge display model with safe mode clamping (P1-22), strict live/historical separation (P0-07), and accurate tone (V12)
  const gaugeModel = useMemo(() => {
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
      const tone: VibeGaugeTone =
        isHistorical || isResetPassed
          ? 'stale'
          : pct == null
            ? 'muted'
            : pct < 20
              ? 'danger'
              : pct < 50
                ? 'warning'
                : 'accent';

      const historicalFoot = isResetPassed
        ? t('home.gauge.resetPassedFoot')
        : quotaContext.freshness === 'stale_ttl'
          ? (quotaContext.staleLabel
            ? t('home.gauge.staleFoot', { label: quotaContext.staleLabel })
            : t('home.gauge.staleFootNoLabel'))
          : (quotaContext.staleLabel
            ? t('home.gauge.cacheFoot', { label: quotaContext.staleLabel })
            : t('home.gauge.cacheFootNoLabel'));

      return {
        title: selectedSource.kind === 'all'
          ? t('home.gauge.officialQuota', { pool: pool.shortName })
          : isHistorical
            ? t('home.gauge.historicalQuota', { pool: pool.shortName })
            : t('home.gauge.coreQuota', { pool: pool.shortName }),
        primaryToggle: t('home.gauge.weekToggle'),
        secondaryToggle: t('home.gauge.fiveHourToggle'),
        hasDualToggle: hasDual,
        effectiveMode,
        percent: pct,
        unitLabel: isResetPassed
          ? t('home.gauge.pendingRefresh')
          : isHistorical
            ? t('home.gauge.historicalValue')
            : t('home.gauge.remaining'),
        tone,
        footLabel: isHistorical
          ? historicalFoot
          : win?.resetCountdown ?? (quotaContext.staleLabel
            ? t('home.gauge.updatedAt', { label: quotaContext.staleLabel })
            : t('home.gauge.liveQuota')),
        scanning: quotaContext.refreshing && pct == null,
      };
    }

    if (quotaContext && (quotaContext.refreshing || quotaContext.status === 'loading')) {
      return {
        title: t('home.gauge.antigravityQuota'),
        primaryToggle: t('home.gauge.weekToggle'),
        secondaryToggle: t('home.gauge.fiveHourToggle'),
        hasDualToggle: false,
        effectiveMode: 'primary' as GaugeWindowMode,
        percent: null,
        unitLabel: '',
        tone: 'accent' as VibeGaugeTone,
        footLabel: t('home.gauge.checkingOfficial'),
        scanning: true,
      };
    }

    if (quotaContext && selectedSource.kind !== 'all') {
      return {
        title: t('home.gauge.antigravityQuota'),
        primaryToggle: t('home.gauge.weekToggle'),
        secondaryToggle: t('home.gauge.fiveHourToggle'),
        hasDualToggle: false,
        effectiveMode: 'primary' as GaugeWindowMode,
        percent: null,
        unitLabel: '',
        tone: 'muted' as VibeGaugeTone,
        footLabel: quotaContext.message || t('home.gauge.noQuota'),
        scanning: false,
      };
    }

    const isChannel = selectedSource.kind === 'channel' && snapshot.focusChannel;
    const channelSharePct =
      isChannel && snapshot.totalAll > 0 && !snapshot.syncing
        ? Math.min(100, Math.round((snapshot.focusTotal / snapshot.totalAll) * 1000) / 10)
        : null;
    // Keep null when mainTokens enrichment failed — never fabricate 0% (P1-04)
    const mainSharePct =
      snapshot.focusTotal > 0 && snapshot.focusMain !== null
        ? Math.min(100, Math.round((snapshot.focusMain / snapshot.focusTotal) * 1000) / 10)
        : null;

    const secondaryPct = isChannel ? channelSharePct : mainSharePct;
    const secondaryLabel = isChannel ? t('home.gauge.channelShare') : t('home.gauge.sessionShare');
    const hasDual = secondaryPct !== null;
    const effectiveMode: GaugeWindowMode = hasDual ? gaugeMode : 'primary';
    const pct = effectiveMode === 'primary' ? snapshot.cacheHitPct : secondaryPct;

    const streakFoot = snapshot.annualActivityReady
      ? t('home.gauge.streakFoot', { count: snapshot.currentStreak })
      : snapshot.annualStatus === 'failed' || snapshot.annualStatus === 'unsupported'
        ? t('home.kpi.annualUnavailable')
        : t('home.kpi.annualLoading');

    return {
      title: effectiveMode === 'primary'
        ? (snapshot.cacheHitQuality === 'partial' ? t('home.gauge.cacheHitPartialTitle') : t('home.gauge.cacheHitTitle'))
        : secondaryLabel,
      primaryToggle: t('home.gauge.cacheToggle'),
      secondaryToggle: isChannel ? t('home.gauge.shareToggle') : t('home.gauge.sessionToggle'),
      hasDualToggle: hasDual,
      effectiveMode,
      percent: ready ? pct : null,
      unitLabel: effectiveMode === 'primary' ? t('home.gauge.hit') : t('home.gauge.shareToggle'),
      tone: (effectiveMode === 'primary' && pct != null && pct >= 75 ? 'healthy' : 'accent') as VibeGaugeTone,
      footLabel: ready
        ? `${streakFoot} · ${t('home.trend.requests', { count: snapshot.requests.toLocaleString('en-US') })}`
        : t('home.gauge.loadingLedger'),
      scanning: false,
    };
  }, [showAnyQuotaGauge, showLiveQuotaGauge, quotaContext, gaugeMode, selectedSource, snapshot, ready, t]);

  // Keep gaugeMode clamped back to 'primary' when dual toggle disappears (P1-22)
  useEffect(() => {
    if (!gaugeModel.hasDualToggle && gaugeMode !== 'primary') {
      setGaugeMode('primary');
    }
  }, [gaugeModel.hasDualToggle, gaugeMode]);

  const heroTitle = isVirtualQuotaOnly
    ? t('home.hero.titleQuotaOnly')
    : snapshot.focusLabel
      ? t('home.hero.titleFocus', { label: snapshot.focusLabel })
      : t('home.hero.titleDefault');

  // Only show Antigravity account email when quotaContext is active (P1-19 & P1-24)
  const rawAccountIdentity = quotaContext?.accountEmail || quotaContext?.accountLabel || null;
  const hasRealAccountTag = Boolean(quotaContext && rawAccountIdentity);
  const maskedAccountText = rawAccountIdentity
    ? (emailMasked ? maskAccountEmail(rawAccountIdentity) : rawAccountIdentity)
    : null;

  const antigravitySidebarPct =
    antigravity.canDisplayLiveQuota
      ? (antigravity.primaryPool?.weekly?.remainingPercent
        ?? antigravity.primaryPool?.fiveHour?.remainingPercent
        ?? null)
      : null;

  const obsidianCardData = useMemo(() => {
    if (quotaContext && (quotaContext.canDisplayLiveQuota || quotaContext.hasHistoricalQuota) && quotaContext.pools.length > 0) {
      return {
        title: quotaContext.canDisplayLiveQuota ? t('home.obsidian.quotaPools') : t('home.obsidian.historicalPools'),
        badge: quotaContext.hasHistoricalQuota
          ? t('home.obsidian.poolBadgeHistorical', { count: quotaContext.pools.length })
          : t('home.obsidian.poolBadge', { count: quotaContext.pools.length }),
        rows: quotaContext.pools.slice(0, 3).map((pool) => ({
          key: pool.id,
          name: pool.shortName,
          col1Label: pool.weekly ? 'W' : '',
          col1Val: pool.weekly ? `${pool.weekly.remainingPercent.toFixed(1)}%` : '',
          col2Label: pool.fiveHour ? '5H' : '',
          col2Val: pool.fiveHour ? `${pool.fiveHour.remainingPercent.toFixed(1)}%` : '',
        })),
      };
    }

    const topModels = snapshot.isQuotaOnly ? [] : snapshot.modelsLeaderboard.slice(0, 3);
    return {
      title: t('home.obsidian.topModels'),
      badge: t('home.obsidian.modelsBadge', {
        count: snapshot.isQuotaOnly ? 0 : snapshot.modelsLeaderboard.length,
      }),
      rows: topModels.map((m) => ({
        key: m.key,
        name: m.name,
        col1Label: '',
        col1Val: formatVibeTokens(m.tokens, locale),
        col2Label: '',
        col2Val:
          m.cacheHitRate != null
            ? `${Math.round(m.cacheHitRate * 100)}%${m.cacheHitQuality === 'partial' ? t('home.obsidian.partialTag') : ''}`
            : t('home.obsidian.requestsShort', { count: m.requests }),
      })),
    };
  }, [quotaContext, snapshot.isQuotaOnly, snapshot.modelsLeaderboard, locale, t]);

  const primaryPool = showAnyQuotaGauge ? quotaContext?.primaryPool ?? null : null;
  const weeklyWin = primaryPool?.weekly ?? null;
  const fiveHourWin = primaryPool?.fiveHour ?? null;
  const otherPrimaryWin = !weeklyWin && !fiveHourWin ? primaryPool?.otherWindows[0] ?? null : null;

  // Compact 26-week (182 days) heatmap strip from true 365-day annual window (P1-01)
  const recentHeatDays = useMemo(() => snapshot.heatDays.slice(-182), [snapshot.heatDays]);
  const maxRecentHeat = useMemo(() => {
    let m = 1;
    for (const d of recentHeatDays) {
      if (d.inRange !== false && d.total > m) m = d.total;
    }
    return m;
  }, [recentHeatDays]);

  const topOverviewModels = useMemo(
    () => (isVirtualQuotaOnly ? [] : snapshot.modelsLeaderboard.slice(0, 3)),
    [isVirtualQuotaOnly, snapshot.modelsLeaderboard],
  );
  const topModelTokens = topOverviewModels[0]?.tokens ?? 1;

  const interactionContextKey = `${surfaceScope.epoch}:${selectedSource.kind}:${
    selectedSource.kind === 'channel' || selectedSource.kind === 'agent' ? selectedSource.id : ''
  }:${range}`;

  const isPartialCost = Boolean(snapshot.hasPricedUsage && (snapshot.unpricedTokens ?? 0) > 0);

  // Scene chrome hosting: in the main shell the view switcher & top actions are hoisted into
  // the shared SceneTopBar (SceneChromeContribution); standalone/snap rendering keeps a local header.
  const sceneChrome = useSceneChromeContext();
  const snapActive = useWorkbenchSnapStore((s) => s.active);
  const hostedInShellTopBar = Boolean(sceneChrome && !snapActive);

  const viewSwitcher = (
    <nav
      className={hostedInShellTopBar ? 'vb-chrome-tabs' : 'vb-pill-nav'}
      role="tablist"
      aria-label={t('home.tabs.ariaLabel')}
    >
      <button
        type="button"
        role="tab"
        id="vb-tab-overview"
        aria-selected={activeTab === 'overview'}
        aria-controls="vb-panel-overview"
        className={`${hostedInShellTopBar ? 'vb-chrome-tab' : 'vb-nav-pill'}${activeTab === 'overview' ? ' is-active' : ''}`}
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
        className={`${hostedInShellTopBar ? 'vb-chrome-tab' : 'vb-nav-pill'}${activeTab === 'models' ? ' is-active' : ''}`}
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
        className={`${hostedInShellTopBar ? 'vb-chrome-tab' : 'vb-nav-pill'}${activeTab === 'heatmap' ? ' is-active' : ''}`}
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
          className={hostedInShellTopBar ? 'vb-chrome-btn' : 'vb-focus-clear-chip'}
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
        className={hostedInShellTopBar ? 'vb-chrome-btn' : 'vb-action-btn'}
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
        className={hostedInShellTopBar ? 'vb-chrome-btn' : 'vb-action-btn'}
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
      <div className="vb-shell">
        <div className="vb-main">
          {hostedInShellTopBar ? (
            <SceneChromeContribution sceneId="personal-overview">
              <div className="vb-chrome-cluster">
                {viewSwitcher}
                {topActions}
              </div>
            </SceneChromeContribution>
          ) : (
            /* Fallback local header when rendered outside the main shell (snap multi-pane / standalone tests) */
            <header className="vb-topbar">
              {viewSwitcher}
              {topActions}
            </header>
          )}

          {/* Compact Source Strip (Layout A: replaces 230px nested sidebar) */}
          <section className="vb-source-strip" aria-label={t('home.sources.ariaStrip')}>
            <div
              className={`vb-source-track${showAllChannels ? ' is-expanded' : ''}`}
              role="group"
              aria-label={t('home.sources.ariaFilter')}
            >
              <button
                type="button"
                aria-pressed={selectedSource.kind === 'all'}
                className={`vb-source-item${selectedSource.kind === 'all' ? ' is-active' : ''}`}
                data-testid="flint-home-channel-all"
                onClick={handleSelectAll}
              >
                <div className="vb-prov-top">
                  <span className="vb-prov-logo-well">
                    <VibeProviderIcon brand="all" size={15} />
                    <span className="vb-prov-dot" />
                  </span>
                  <div className="vb-prov-meta">
                    <span className="vb-prov-name">{t('home.sources.all')}</span>
                    <span className="vb-prov-sub">
                      {ready ? t('home.sources.channelsCount', { count: snapshot.channels.length }) : t('home.sources.loading')}
                    </span>
                  </div>
                  <span className="vb-prov-pct">
                    {ready ? formatVibeTokens(snapshot.totalAll, locale) : '—'}
                  </span>
                </div>
                <div className="vb-prov-track" aria-hidden="true">
                  <div className="vb-prov-fill" style={{ transform: 'scaleX(1)' }} />
                </div>
              </button>

              {!antigravityChannel && (antigravity.accounts.length > 0 || antigravity.status === 'ok') ? (
                <button
                  type="button"
                  aria-pressed={selectedSource.kind === 'quota_only_agy'}
                  className={`vb-source-item${selectedSource.kind === 'quota_only_agy' ? ' is-active' : ''}`}
                  data-testid="flint-home-channel-antigravity"
                  onClick={handleSelectVirtualAntigravity}
                >
                  <div className="vb-prov-top">
                    <span className="vb-prov-logo-well">
                      <VibeProviderIcon brand="antigravity" size={15} />
                      <span
                        className={`vb-prov-dot${
                          antigravity.canDisplayLiveQuota
                            ? ''
                            : antigravity.status === 'signed_out' || antigravity.hasHistoricalQuota
                              ? ' is-warn'
                              : ' is-muted'
                        }`}
                      />
                    </span>
                    <div className="vb-prov-meta">
                      <span className="vb-prov-name">Antigravity</span>
                      <span className="vb-prov-sub">{antigravity.planLabel ?? t('home.sources.officialSubscription')}</span>
                    </div>
                    {antigravitySidebarPct != null ? (
                      <span className={`vb-prov-pct${antigravitySidebarPct < 20 ? ' is-low' : ''}`}>
                        {Math.round(antigravitySidebarPct)}%
                      </span>
                    ) : null}
                  </div>
                  <div className="vb-prov-track" aria-hidden="true">
                    <div
                      className={`vb-prov-fill${antigravitySidebarPct != null && antigravitySidebarPct < 20 ? ' is-low' : ''}`}
                      style={{ transform: `scaleX(${Math.max(0, Math.min(100, antigravitySidebarPct ?? 0)) / 100})` }}
                    />
                  </div>
                </button>
              ) : null}

              {visibleChannels.map((ch) => {
                const isSelected = selectedSource.kind === 'channel' && selectedSource.id === ch.id;
                const isAgy = isAntigravityChannel(ch);
                const sharePct = snapshot.totalAll > 0 ? Math.round((ch.tokens / snapshot.totalAll) * 100) : 0;
                const barPct = isAgy && antigravitySidebarPct != null ? antigravitySidebarPct : sharePct;
                const badgeText =
                  isAgy && antigravitySidebarPct != null
                    ? `${Math.round(antigravitySidebarPct)}%`
                    : `${sharePct}%`;
                const isLow = isAgy && antigravitySidebarPct != null && antigravitySidebarPct < 20;
                const isDup = (duplicateChannelNames.get(ch.name) ?? 0) > 1;
                // Uses immutable globalPrimaryModel + short hash so subtitle never disappears on selection (P1-20)
                const disambiguator = ch.globalPrimaryModel || shortKeyHash(ch.key);
                const subText = isAgy && antigravity.planLabel
                  ? `${antigravity.planLabel} · ${formatVibeTokens(ch.tokens, locale)}`
                  : isDup
                    ? `${disambiguator} · ${formatVibeTokens(ch.tokens, locale)}`
                    : formatVibeTokens(ch.tokens, locale);

                return (
                  <button
                    key={ch.id}
                    type="button"
                    aria-pressed={isSelected}
                    className={`vb-source-item${isSelected ? ' is-active' : ''}`}
                    data-testid={`flint-home-channel-${ch.id}`}
                    onClick={() => handleSelectChannel(ch.id)}
                  >
                    <div className="vb-prov-top">
                      <span className="vb-prov-logo-well">
                        <VibeProviderIcon
                          brand={detectProviderBrand(`${ch.name} ${ch.key} ${ch.globalPrimaryModel ?? ''}`)}
                          label={ch.name}
                          size={15}
                        />
                        <span className="vb-prov-dot" />
                      </span>
                      <div className="vb-prov-meta">
                        <span className="vb-prov-name" title={ch.name}>{ch.name}</span>
                        <span className="vb-prov-sub" title={subText}>{subText}</span>
                      </div>
                      <span className={`vb-prov-pct${isLow ? ' is-low' : ''}`}>
                        {badgeText}
                      </span>
                    </div>
                    <div className="vb-prov-track" aria-hidden="true">
                      <div
                        className={`vb-prov-fill${isLow ? ' is-low' : ''}`}
                        style={{ transform: `scaleX(${Math.max(0, Math.min(100, barPct)) / 100})` }}
                      />
                    </div>
                  </button>
                );
              })}

              {hiddenChannelCount > 0 || showAllChannels ? (
                <button
                  type="button"
                  className="vb-source-expand-btn"
                  onClick={() => setShowAllChannels((v) => !v)}
                >
                  {showAllChannels ? (
                    <>
                      <ChevronUp size={13} aria-hidden="true" />
                      <span>{t('home.sources.collapse')}</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown size={13} aria-hidden="true" />
                      <span>{t('home.sources.more', { count: hiddenChannelCount })}</span>
                    </>
                  )}
                </button>
              ) : null}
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

          {/* TAB 1: OVERVIEW BENTO */}
          {activeTab === 'overview' ? (
            <main
              id="vb-panel-overview"
              role="tabpanel"
              aria-labelledby="vb-tab-overview"
              className="vb-view-pane"
              data-testid="flint-home-overview-view"
            >
              <section className="vb-hero-ribbon">
                <div className="vb-hero-title-col">
                  <h1 className="vb-page-title">{heroTitle}</h1>
                  <div className="vb-hero-meta">
                    {hasRealAccountTag && maskedAccountText ? (
                      <button
                        type="button"
                        className="vb-meta-account-btn"
                        aria-pressed={!emailMasked}
                        onClick={() => setEmailMasked((v) => !v)}
                        title={t('home.hero.maskToggleTitle')}
                      >
                        <span className="vb-tag-ellipsis">{maskedAccountText}</span>
                      </button>
                    ) : (
                      <span className="vb-meta-item">{t('home.hero.localWorkbench')}</span>
                    )}

                    {/* View-only account inspector (P1-16: does NOT mutate global active account until user clicks confirm) */}
                    {quotaContext && quotaContext.accounts.length > 1 ? (
                      <>
                        <VibeAccountPicker
                          accounts={quotaContext.accounts}
                          viewingAccountId={quotaContext.viewingAccountId ?? null}
                          emailMasked={emailMasked}
                          isActive={isActive}
                          onInspect={inspectAntigravityAccount}
                        />
                        {!quotaContext.isViewingActiveAccount ? (
                          <button
                            type="button"
                            className="vb-chip-btn is-accent"
                            data-testid="flint-home-confirm-switch-account"
                            disabled={quotaContext.switchingAccount}
                            onClick={() => void handleConfirmSwitchActiveAccount()}
                          >
                            {quotaContext.switchingAccount ? t('home.hero.switching') : t('home.hero.setActiveAccount')}
                          </button>
                        ) : null}
                      </>
                    ) : null}

                    <span className="vb-meta-sep" aria-hidden="true">·</span>

                    <span className="vb-meta-badge">
                      {showAnyQuotaGauge && quotaContext?.planLabel ? quotaContext.planLabel : t('home.hero.ledgerBadge')}
                    </span>

                    <span className="vb-meta-sep" aria-hidden="true">·</span>

                    <span className="vb-meta-status">
                      <span
                        className={`vb-tag-dot${showHistoricalQuotaGauge ? ' is-warn' : ''}`}
                        aria-hidden="true"
                      />
                      <span>
                        {showLiveQuotaGauge && quotaContext
                          ? (selectedSource.kind === 'all'
                              ? t('home.hero.quotaAllChannels')
                              : t('home.hero.quotaByChannel'))
                          : showHistoricalQuotaGauge
                            ? t('home.hero.historicalSnapshot')
                            : t('home.hero.offlineStats')}
                      </span>
                    </span>
                  </div>
                </div>

                {/* Inline KPI Strip */}
                <div className="vb-inline-kpis" data-openbitfun-scene="personal-overview" data-openbitfun-part="metrics">
                  {showAnyQuotaGauge && primaryPool ? (
                    <>
                      {weeklyWin ? (
                        <div className="vb-kpi-item">
                          <span className="vb-kpi-icon" aria-hidden="true"><Calendar size={15} /></span>
                          <div className="vb-kpi-meta">
                            <div className="vb-kpi-val-row">
                              <span className="vb-kpi-val">
                                {weeklyWin.remainingPercent.toFixed(1)}%
                              </span>
                              <span
                                className={`vb-kpi-badge${
                                  !showLiveQuotaGauge || weeklyWin.resetPassed
                                    ? ' is-warn'
                                    : weeklyWin.remainingPercent < 20
                                      ? ' is-low'
                                      : weeklyWin.remainingPercent < 50
                                        ? ' is-warn'
                                        : ''
                                }`}
                              >
                                {weeklyWin.resetPassed
                                  ? t('home.kpi.pendingRefresh')
                                  : !showLiveQuotaGauge
                                    ? (quotaContext?.freshness === 'stale_ttl' ? t('home.kpi.historyStale') : t('home.kpi.historyCached'))
                                    : weeklyWin.remainingPercent >= 50
                                      ? t('home.kpi.plenty')
                                      : weeklyWin.remainingPercent >= 20
                                        ? t('home.kpi.low')
                                        : t('home.kpi.critical')}
                              </span>
                            </div>
                            <span className="vb-kpi-label">
                              {primaryPool.shortName} · {showLiveQuotaGauge ? t('home.kpi.weekRemaining') : t('home.kpi.weekHistorical')}
                            </span>
                          </div>
                        </div>
                      ) : null}

                      {fiveHourWin ? (
                        <div className="vb-kpi-item">
                          <span className="vb-kpi-icon" aria-hidden="true"><Clock size={15} /></span>
                          <div className="vb-kpi-meta">
                            <div className="vb-kpi-val-row">
                              <span className="vb-kpi-val">
                                {fiveHourWin.remainingPercent.toFixed(1)}%
                              </span>
                              {showLiveQuotaGauge && quotaContext?.tightestPool && quotaContext.tightestPool.pool.id !== primaryPool.id && quotaContext.tightestPool.remainingPercent < 20 ? (
                                <span
                                  className="vb-kpi-badge is-low"
                                  title={t('home.kpi.poolLowRemaining', {
                                    pool: quotaContext.tightestPool.pool.shortName,
                                    percent: quotaContext.tightestPool.remainingPercent,
                                  })}
                                >
                                  {t('home.kpi.poolCritical', { pool: quotaContext.tightestPool.pool.shortName })}
                                </span>
                              ) : !showLiveQuotaGauge ? (
                                <button
                                  type="button"
                                  className="vb-chip-btn"
                                  disabled={quotaContext?.refreshing}
                                  onClick={() => { void refreshAntigravity(); }}
                                >
                                  {quotaContext?.refreshing ? t('home.actions.refreshing') : t('home.kpi.refreshLive')}
                                </button>
                              ) : null}
                            </div>
                            <span className="vb-kpi-label">
                              {primaryPool.shortName} · {showLiveQuotaGauge ? t('home.kpi.fiveHourRemaining') : t('home.kpi.fiveHourHistorical')}
                            </span>
                          </div>
                        </div>
                      ) : otherPrimaryWin ? (
                        <div className="vb-kpi-item">
                          <span className="vb-kpi-icon" aria-hidden="true"><Clock size={15} /></span>
                          <div className="vb-kpi-meta">
                            <div className="vb-kpi-val-row">
                              <span className="vb-kpi-val">{otherPrimaryWin.remainingPercent.toFixed(1)}%</span>
                            </div>
                            <span className="vb-kpi-label">{otherPrimaryWin.name}</span>
                          </div>
                        </div>
                      ) : null}
                    </>
                  ) : snapshot.isQuotaOnly ? (
                    <div className="vb-kpi-item">
                      <span className="vb-kpi-icon" aria-hidden="true"><Clock size={15} /></span>
                      <div className="vb-kpi-meta">
                        <div className="vb-kpi-val-row">
                          <span className="vb-kpi-val">—</span>
                          <span className="vb-kpi-badge is-warn">
                            {quotaContext?.status === 'loading' ? t('home.kpi.checking') : t('home.kpi.quotaOnlyView')}
                          </span>
                        </div>
                        <span className="vb-kpi-label">
                          {quotaContext?.message || t('home.kpi.quotaOnlyNoLedger')}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="vb-kpi-item">
                        <span className="vb-kpi-icon" aria-hidden="true"><Activity size={15} /></span>
                        <div className="vb-kpi-meta">
                          <div className="vb-kpi-val-row">
                            <span className="vb-kpi-val">
                              {ready && snapshot.cacheHitPct != null
                                ? `${Number.isInteger(snapshot.cacheHitPct) ? snapshot.cacheHitPct : snapshot.cacheHitPct.toFixed(1)}%`
                                : '—'}
                            </span>
                            {ready && snapshot.cacheHitPct != null ? (
                              <span className={`vb-kpi-badge${snapshot.cacheHitPct < 40 || snapshot.cacheHitQuality === 'partial' ? ' is-warn' : ''}`}>
                                {snapshot.cacheHitQuality === 'partial'
                                  ? t('home.kpi.partialStats')
                                  : snapshot.cacheHitPct >= 75
                                    ? t('home.kpi.excellent')
                                    : snapshot.cacheHitPct >= 40
                                      ? t('home.kpi.good')
                                      : t('home.kpi.low')}
                              </span>
                            ) : null}
                          </div>
                          <span className="vb-kpi-label">
                            {snapshot.cacheCoveragePct != null && snapshot.cacheCoveragePct < 100
                              ? t('home.kpi.cacheHitCoverage', { percent: snapshot.cacheCoveragePct })
                              : t('home.kpi.cacheHit')}
                          </span>
                        </div>
                      </div>

                      <div className="vb-kpi-item">
                        <span className="vb-kpi-icon" aria-hidden="true"><Flame size={15} /></span>
                        <div className="vb-kpi-meta">
                          <div className="vb-kpi-val-row">
                            <span className="vb-kpi-val" data-testid="flint-home-streak">
                              {ready
                                ? (snapshot.hasPricedUsage
                                    ? formatUsd(snapshot.pricedCostSum)
                                    : snapshot.annualActivityReady
                                      ? `${snapshot.currentStreak}${t('home.heatmap.daysUnit')}`
                                      : '—')
                                : '—'}
                            </span>
                            {ready && isPartialCost ? (
                              <span className="vb-kpi-badge is-warn">
                                {t('home.kpi.pricedCoverage', { percent: snapshot.priceCoveragePct ?? 0 })}
                              </span>
                            ) : null}
                          </div>
                          <span className="vb-kpi-label">
                            {snapshot.hasPricedUsage
                              ? (isPartialCost ? t('home.kpi.partialCost') : t('home.kpi.referenceCost'))
                              : snapshot.annualActivityReady
                                ? t('home.kpi.streakActive')
                                : snapshot.annualStatus === 'failed' || snapshot.annualStatus === 'unsupported'
                                  ? t('home.kpi.annualUnavailable')
                                  : t('home.kpi.annualLoading')}
                          </span>
                        </div>
                      </div>
                    </>
                  )}

                  {!snapshot.isQuotaOnly ? (
                    <div className="vb-kpi-item">
                      <span className="vb-kpi-icon" aria-hidden="true"><Zap size={15} /></span>
                      <div className="vb-kpi-meta">
                        <div className="vb-kpi-val-row">
                          <span className="vb-kpi-val">
                            {ready ? formatVibeTokens(snapshot.focusTotal, locale) : '—'}
                          </span>
                          <span className="vb-kpi-unit">{t('home.kpi.local')}</span>
                        </div>
                        <span className="vb-kpi-label">{t(HOME_RANGE_SHORT_KEYS[range])}</span>
                      </div>
                    </div>
                  ) : null}
                </div>
              </section>

              {/* Row 1: Primary Asymmetric 2-Column Bento Grid */}
              <section className="vb-bento-grid">
                <div className="vb-bento-col-left">
                  <article className="vb-card vb-gauge-card" data-testid="flint-home-gauge-card">
                    <div className="vb-card-head">
                      <h2 className="vb-card-title">{gaugeModel.title}</h2>
                      {gaugeModel.hasDualToggle ? (
                        <div className="vb-gauge-toggle" role="group" aria-label={t('home.gauge.toggleAria')}>
                          <button
                            type="button"
                            aria-pressed={gaugeModel.effectiveMode === 'primary'}
                            className={`vb-gauge-toggle-btn${gaugeModel.effectiveMode === 'primary' ? ' is-active' : ''}`}
                            onClick={() => setGaugeMode('primary')}
                          >
                            {gaugeModel.primaryToggle}
                          </button>
                          <button
                            type="button"
                            aria-pressed={gaugeModel.effectiveMode === 'secondary'}
                            className={`vb-gauge-toggle-btn${gaugeModel.effectiveMode === 'secondary' ? ' is-active' : ''}`}
                            onClick={() => setGaugeMode('secondary')}
                          >
                            {gaugeModel.secondaryToggle}
                          </button>
                        </div>
                      ) : null}
                    </div>

                    <VibeSegmentedGauge
                      percent={gaugeModel.percent}
                      unitLabel={gaugeModel.unitLabel}
                      ariaLabel={gaugeModel.title}
                      tone={gaugeModel.tone}
                      scanning={gaugeModel.scanning}
                    />

                    <div className="vb-gauge-foot-pill" title={gaugeModel.footLabel}>
                      <Clock size={12} aria-hidden="true" />
                      <span>{gaugeModel.footLabel}</span>
                    </div>
                  </article>

                  <button
                    type="button"
                    className="vb-card vb-obsidian-card"
                    data-testid="flint-home-obsidian-card"
                    onClick={() => setActiveTab('models')}
                  >
                    <div className="vb-obsidian-top">
                      <span className="vb-obsidian-title">{obsidianCardData.title}</span>
                      <span className="vb-obsidian-pill">{obsidianCardData.badge}</span>
                    </div>

                    <div className="vb-obsidian-rows">
                      {obsidianCardData.rows.length > 0 ? (
                        obsidianCardData.rows.map((row) => (
                          <div className="vb-obsidian-row" key={row.key}>
                            <span className="vb-obsidian-row-name" title={row.name}>{row.name}</span>
                            <span className="vb-obsidian-row-vals">
                              {row.col1Val ? (
                                <span>
                                  {row.col1Label ? <span className="vb-obsidian-dim">{row.col1Label}</span> : null}
                                  {row.col1Val}
                                </span>
                              ) : null}
                              {row.col2Val ? (
                                <span>
                                  {row.col2Label ? <span className="vb-obsidian-dim">{row.col2Label}</span> : null}
                                  {row.col2Val}
                                </span>
                              ) : null}
                            </span>
                          </div>
                        ))
                      ) : (
                        <div className="vb-obsidian-row">
                          <span className="vb-obsidian-row-name">{t('home.obsidian.empty')}</span>
                          <span className="vb-obsidian-row-vals">—</span>
                        </div>
                      )}
                    </div>

                    <div className="vb-obsidian-bottom">
                      <span className="vb-obsidian-hint">{t('home.obsidian.details')}</span>
                      <span className="vb-obsidian-dots" aria-hidden="true">
                        <span className="vb-obsidian-dot is-active" />
                        <span className="vb-obsidian-dot" />
                        <span className="vb-obsidian-dot" />
                      </span>
                    </div>
                  </button>
                </div>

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

              {/* Row 2: Top Models Preview + Recent Activity & Assistants Strip */}
              <section className="vb-bento-bottom-row">
                <article className="vb-card">
                  <div className="vb-card-head">
                    <h2 className="vb-card-title">{t('home.overviewRow.modelsTitle')}</h2>
                    <button
                      type="button"
                      className="vb-link-btn"
                      onClick={() => setActiveTab('models')}
                    >
                      {t('home.overviewRow.viewAll')}
                    </button>
                  </div>

                  <div className="vb-mini-leaderboard">
                    {isVirtualQuotaOnly ? (
                      <div className="vb-empty-state">
                        <span>{t('home.modelsView.quotaOnlyEmpty')}</span>
                      </div>
                    ) : ready && topOverviewModels.length > 0 ? (
                      topOverviewModels.map((model, idx) => {
                        const isTopOne = idx === 0;
                        const widthPct = Math.max(0, Math.min(100, (model.tokens / topModelTokens) * 100));
                        const hitStr =
                          model.cacheHitRate != null
                            ? ` · ${t('home.overviewRow.hit', { percent: (model.cacheHitRate * 100).toFixed(1) })}${
                                model.cacheHitQuality === 'partial' ? t('home.overviewRow.partialTag') : ''
                              }`
                            : '';
                        return (
                          <div
                            key={model.key}
                            className={`vb-model-leader-row${isTopOne ? ' is-top-one' : ''}`}
                          >
                            <div className="vb-hatched-bar-top">
                              <div className="vb-model-name-wrap">
                                <span className={`vb-model-rank${isTopOne ? ' is-top-one' : ''}`} aria-hidden="true">
                                  {String(idx + 1).padStart(2, '0')}
                                </span>
                                <span className="vb-model-name-mono" title={model.name}>
                                  {model.name}
                                </span>
                                <span className="vb-model-src-tag">
                                  {shortProviderTag(model.providerName)}
                                </span>
                              </div>
                              <span className="vb-hatched-bar-val">
                                {formatVibeTokens(model.tokens, locale)}
                              </span>
                            </div>
                            <div className="vb-hatched-track">
                              <div
                                className={`vb-hatched-fill${isTopOne ? ' is-accent' : ''}`}
                                style={{ transform: `scaleX(${Math.max(0, Math.min(100, widthPct)) / 100})` }}
                              />
                            </div>
                            <div className="vb-hatched-bar-sub">
                              <span>
                                {t('home.overviewRow.input', { tokens: formatVibeTokens(model.inputTokens, locale) })}
                                {model.cachedTokens > 0
                                  ? ` · ${t('home.overviewRow.cache', { tokens: formatVibeTokens(model.cachedTokens, locale) })}`
                                  : ''}
                                {hitStr}
                              </span>
                              <span>{t('home.overviewRow.requests', { count: model.requests.toLocaleString('en-US') })}</span>
                            </div>
                          </div>
                        );
                      })
                    ) : (
                      <div className="vb-empty-state">
                        <span>{snapshot.loading ? t('home.overviewRow.loading') : t('home.overviewRow.empty')}</span>
                      </div>
                    )}
                  </div>
                </article>

                <article className="vb-card">
                  <div className="vb-card-head">
                    <h2 className="vb-card-title">{t('home.overviewRow.heatAndAssistants')}</h2>
                    <button
                      type="button"
                      className="vb-link-btn"
                      onClick={handleOpenAnnualHeatmap}
                    >
                      {t('home.overviewRow.annualHeatmap')}
                    </button>
                  </div>

                  <div className="vb-mini-heat-block">
                    {snapshot.isQuotaOnly ? (
                      <div className="vb-empty-state">
                        <span>{t('home.overviewRow.quotaOnlyHeatEmpty')}</span>
                        <button type="button" className="vb-link-btn" onClick={handleSelectAll}>
                          {t('home.overviewRow.switchToAll')}
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="vb-heat-strip-scroll" data-openbitfun-scene="personal-overview" data-openbitfun-part="activity">
                          <div className="vb-heat-strip" aria-label={t('home.overviewRow.heatStripAria')}>
                            {recentHeatDays.map((day) => {
                              const isOut = day.inRange === false;
                              const ratio = isOut ? 0 : day.total / maxRecentHeat;
                              const lv: 0 | 1 | 2 | 3 | 4 =
                                isOut || day.total <= 0 ? 0 : ratio < 0.2 ? 1 : ratio < 0.45 ? 2 : ratio < 0.72 ? 3 : 4;
                              return (
                                <span
                                  key={day.date}
                                  className={`vb-heat-cell is-lv-${lv}${isOut ? ' is-out' : ''}`}
                                  title={`${day.date} · ${
                                    isOut
                                      ? t('home.overviewRow.notQueried')
                                      : day.total > 0
                                        ? formatVibeTokens(day.total, locale)
                                        : t('home.overviewRow.restDay')
                                  }`}
                                />
                              );
                            })}
                          </div>
                        </div>

                        {sortedAgents.length > 0 ? (
                          <div className="vb-agent-chips-wrap" data-openbitfun-scene="personal-overview" data-openbitfun-part="agents">
                            <div className="vb-agent-chips-head">
                              <span>
                                {selectedSource.kind === 'channel'
                                  ? t('home.overviewRow.channelAssistants')
                                  : t('home.overviewRow.filterAssistants')}
                              </span>
                              <span>
                                {ready && snapshot.annualActivityReady
                                  ? t('home.gauge.streakFoot', { count: snapshot.currentStreak })
                                  : snapshot.annualStatus === 'failed' || snapshot.annualStatus === 'unsupported'
                                    ? t('home.kpi.annualUnavailable')
                                    : t('home.kpi.annualLoading')}
                              </span>
                            </div>
                            <div className="vb-agent-chips">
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
                                return (
                                  <button
                                    key={agent.id}
                                    type="button"
                                    className={`vb-agent-chip${isSelected ? ' is-active' : ''}`}
                                    data-testid={`flint-home-agent-${agent.id}`}
                                    aria-pressed={isSelected}
                                    title={agent.name}
                                    onClick={() => handleSelectAgent(agent.id)}
                                  >
                                      <span className="vb-agent-chip-avatar">
                                        <AssistantAvatar
                                          size={24}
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
                                      <span className="vb-agent-chip-copy">
                                        <span className="vb-agent-chip-name">{agent.name}</span>
                                        <span className="vb-agent-chip-val">{valText}</span>
                                      </span>
                                  </button>
                                );
                              })}
                              {hiddenAgentCount > 0 || showAllAgents ? (
                                <button
                                  type="button"
                                  className="vb-agent-chip vb-agent-chip-more"
                                  onClick={() => setShowAllAgents((v) => !v)}
                                >
                                  {showAllAgents
                                    ? t('home.overviewRow.collapse')
                                    : t('home.overviewRow.more', { count: hiddenAgentCount })}
                                </button>
                              ) : null}
                            </div>
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>
                </article>
              </section>
            </main>
          ) : null}

          {/* TAB 2: MODELS & POOLS */}
          {activeTab === 'models' ? (
            <div
              id="vb-panel-models"
              role="tabpanel"
              aria-labelledby="vb-tab-models"
              className="vb-tabpanel-fill"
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
              className="vb-tabpanel-fill"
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
