import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Card, Empty, Icon, IconButton, OverflowText, Tooltip, createOverlayPortal, useDismissibleLayer } from '@openbitfun/ui';
import { ChartPie, ExternalLink, Minus, Shrink } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import type { UsageContextBreakdown, UsageContextEstimate } from '@/infrastructure/api/service-api/SessionAPI';
import { useAnchoredPopoverPosition } from '@/shared/utils/useAnchoredPopoverPosition';
import { formatTokenCount, formatUsagePercent } from './usageReportUtils';
import { useUsageSeriesHighlight } from './useUsageSeriesHighlight';
import { useContextPreview } from './useContextPreview';
import { classifyPeerHostRefusal } from '@/infrastructure/peer-device/peerHostRefusal';
import {
  estimateSessionContextBreakdown,
  type ContextUsageSource,
} from '../../utils/tokenUsageDisplay';
import { flowChatStore } from '../../store/FlowChatStore';
import { usePrismSuite } from '@/features/prism-suite/usePrismSuite';
import { PrismDualWindowQuota } from '@/features/prism-suite/PrismContextVial';
import { AntigravityQuotaGrid } from '@/features/prism-suite/AntigravityQuotaGrid';
import './ContextUsagePopover.scss';

const CATEGORIES = [
  'systemPrompt', 'toolDefinitions', 'rules', 'skills', 'mcpTools',
  'subagentDefinitions', 'summarizedConversation', 'conversation',
] as const satisfies readonly (keyof UsageContextBreakdown)[];

const isCount = (value: number | undefined): value is number => (
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
);

function isNotImplementedEstimateReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return /not\s+implemented|acp|external\s+agent/i.test(reason);
}

/** Opening the overview is read-only; report and category actions are explicit. */
export function ContextUsagePopover({
  id, anchorRef, triggerRef, currentTokens, maxTokens, usageSource, loadContext, previewSession,
  compactDisabled = false, onCompact, onClose, onViewReport,
}: {
  id: string;
  anchorRef: RefObject<HTMLElement>;
  triggerRef: RefObject<HTMLButtonElement>;
  currentTokens: number;
  maxTokens: number;
  usageSource?: ContextUsageSource;
  loadContext?: () => Promise<UsageContextEstimate | undefined>;
  previewSession?: { sessionId: string; canvasSessionId?: string; workspaceId?: string };
  compactDisabled?: boolean;
  onCompact?: () => void;
  onClose: () => void;
  onViewReport: () => void;
}) {
  const { t } = useI18n('flow-chat');
  const { contextVialActive } = usePrismSuite();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [estimate, setEstimate] = useState<UsageContextEstimate>();
  const { previewLoading, previewContext } = useContextPreview({
    ...previewSession, reportSessionId: previewSession?.sessionId, estimate,
  });
  const context = estimate?.composition;
  const [status, setStatus] = useState<'loading' | 'ready' | 'error' | 'unsupported' | 'updateRequired'>(
    loadContext ? 'loading' : 'ready',
  );
  // Snapshot the loader on open: live token updates must not re-fetch the report.
  const loaderRef = useRef(loadContext);
  useEffect(() => {
    let current = true;
    if (loaderRef.current) {
      void loaderRef.current().then(value => {
        if (current) { setEstimate(value); setStatus(value ? 'ready' : 'unsupported'); }
      }, (error: unknown) => {
        if (!current) return;
        const message = error instanceof Error ? error.message : String(error);
        if (isNotImplementedEstimateReason(message)) {
          setEstimate({
            capturedAt: Date.now(),
            unavailableReason: message,
          });
          setStatus('ready');
          return;
        }
        // A peer host without the report is an expected state, not a load failure.
        const refusal = classifyPeerHostRefusal(error);
        setStatus(refusal ? (refusal.kind === 'updateRequired' ? 'updateRequired' : 'unsupported') : 'error');
      });
    }
    return () => { current = false; };
  }, []);

  const layout = useAnchoredPopoverPosition({
    open: true, anchorRef, popoverRef, preferredPlacement: 'top',
    matchAnchorWidth: true, gap: 8, layoutRevision: `${status}:${contextVialActive ? 'prism' : 'std'}`,
  });
  const close = () => { onClose(); triggerRef.current?.focus(); };
  useDismissibleLayer({
    enabled: true, layerRef: popoverRef, branchRefs: [triggerRef],
    onDismiss: reason => {
      if (reason === 'escape-key') close();
      else onClose();
    },
  });
  useEffect(() => { popoverRef.current?.focus(); }, []);

  const { sessionSnapshot, isAntigravitySession } = useMemo(() => {
    const sid = previewSession?.sessionId;
    const session = sid ? flowChatStore.getState().sessions.get(sid) : undefined;
    const snapshot = estimateSessionContextBreakdown(session);
    const candidates = [
      session?.config?.agentType,
      session?.mode,
      session?.config?.modelName,
      snapshot.modelName,
    ];
    const isAgy = candidates.some(value => {
      const normalized = value?.trim().toLowerCase() ?? '';
      return normalized === 'antigravity'
        || normalized === 'acp:antigravity'
        || normalized.startsWith('acp:antigravity:');
    });
    return { sessionSnapshot: snapshot, isAntigravitySession: isAgy };
  }, [previewSession?.sessionId]);

  const hasBreakdown = !!context && CATEGORIES.every(key => isCount(context[key]));
  const hasOnlyConversationBreakdown = hasBreakdown
    && !!context
    && context.conversation > 0
    && CATEGORIES.every(key => key === 'conversation' || context[key] === 0);
  const hasDetailedBreakdown = hasBreakdown
    && !(usageSource === 'acp_context' && hasOnlyConversationBreakdown);
  const total = hasDetailedBreakdown
    ? CATEGORIES.reduce((sum, key) => sum + context![key], 0)
    : undefined;
  const hasTotal = isCount(total);
  const safeCurrentTokens = Number.isFinite(currentTokens) ? Math.max(0, Math.round(currentTokens)) : 0;
  const safeMaxTokens = Number.isFinite(maxTokens) ? Math.max(0, Math.round(maxTokens)) : 0;
  const effectiveFallbackUsed = safeCurrentTokens > 0
    ? safeCurrentTokens
    : sessionSnapshot.totalEstimatedTokens;
  const useEstimatedFallback = !hasDetailedBreakdown
    && status !== 'loading'
    && safeMaxTokens > 0
    && (
      usageSource === 'acp_context'
      || isNotImplementedEstimateReason(estimate?.unavailableReason)
      || effectiveFallbackUsed > 0
      || status === 'unsupported'
    );
  const fallbackUnused = useEstimatedFallback ? Math.max(0, safeMaxTokens - effectiveFallbackUsed) : 0;
  const fallbackConversation = useEstimatedFallback
    ? Math.min(effectiveFallbackUsed, sessionSnapshot.conversationTokens + sessionSnapshot.thinkingTokens)
    : 0;
  const fallbackTools = useEstimatedFallback
    ? Math.min(Math.max(0, effectiveFallbackUsed - fallbackConversation), sessionSnapshot.toolTokens)
    : 0;
  const fallbackSystemOverhead = useEstimatedFallback
    ? Math.max(0, effectiveFallbackUsed - fallbackConversation - fallbackTools)
    : 0;

  // Older hosts may supply category counts without a capacity. Do not fabricate a denominator.
  const capacity = hasDetailedBreakdown && isCount(context?.contextWindow) && context!.contextWindow > 0
    ? context!.contextWindow
    : safeMaxTokens > 0
      ? safeMaxTokens
      : isCount(context?.contextWindow) && context!.contextWindow > 0
        ? context!.contextWindow
        : undefined;
  const used = hasTotal ? total : hasDetailedBreakdown ? undefined : effectiveFallbackUsed;
  const percentage = used !== undefined && capacity !== undefined ? used / capacity * 100 : undefined;
  const hasDistribution = hasTotal && capacity !== undefined && total <= capacity;
  const hasFallbackDistribution = useEstimatedFallback && effectiveFallbackUsed <= safeMaxTokens;
  const rows = CATEGORIES.filter(key => key !== 'summarizedConversation' || (context?.[key] ?? 0) > 0);
  const fallbackBreakdownRows = useEstimatedFallback
    ? [
        ...(fallbackSystemOverhead > 0
          ? [{ key: 'systemPrompt', label: t('usage.context.categories.systemPrompt'), value: fallbackSystemOverhead }]
          : []),
        ...(fallbackConversation > 0
          ? [{ key: 'conversation', label: t('usage.context.categories.conversation'), value: fallbackConversation }]
          : []),
        ...(fallbackTools > 0
          ? [{ key: 'toolDefinitions', label: t('usage.context.categories.toolDefinitions'), value: fallbackTools }]
          : []),
        ...(fallbackSystemOverhead === 0 && fallbackConversation === 0 && fallbackTools === 0
          ? [{ key: 'conversation', label: t('usage.context.estimatedUsed'), value: effectiveFallbackUsed }]
          : []),
        { key: 'unused', label: t('usage.context.unused'), value: fallbackUnused },
      ]
    : [];
  const chartRows = hasDistribution ? [
    ...rows.map(key => ({ key, value: context![key] })),
    { key: 'unused', value: capacity - total },
  ] : hasFallbackDistribution ? fallbackBreakdownRows.map(row => ({ key: row.key, value: row.value })) : [];
  const series = chartRows.map(row => ({ ...row, share: row.value / capacity! }));
  const { highlight } = useUsageSeriesHighlight(series);
  const safeUnavailableDescription = isNotImplementedEstimateReason(estimate?.unavailableReason)
    ? undefined
    : estimate?.unavailableReason;

  const vialRatios = useMemo<[number, number, number]>(() => {
    const cap = capacity ?? safeMaxTokens;
    if (!cap || cap <= 0) return [0, 0, 0];
    if (hasDetailedBreakdown && context) {
      const sys = context.systemPrompt + context.rules + context.skills + context.subagentDefinitions;
      const tools = context.toolDefinitions + context.mcpTools;
      const conv = context.conversation + context.summarizedConversation;
      return [sys / cap, conv / cap, tools / cap];
    }
    return [fallbackSystemOverhead / cap, fallbackConversation / cap, fallbackTools / cap];
  }, [capacity, context, fallbackConversation, fallbackSystemOverhead, fallbackTools, hasDetailedBreakdown, safeMaxTokens]);

  return createOverlayPortal(
    <Card ref={popoverRef} id={id} role="dialog" aria-label={t('usage.context.title')}
      tabIndex={-1} appearance="raised" radius="lg" className="context-usage-popover"
      data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="root"
      data-testid="context-usage-popover" data-openbitfun-native-webview-occlusion
      style={{ left: layout?.left ?? 0, top: layout?.top ?? 0, width: layout?.width,
        visibility: layout ? 'visible' : 'hidden' }}>
      <div className="context-usage-popover__header"
        data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="header">
        <Tooltip content={t('usage.context.estimateHelp')}>
          <span>{t('usage.context.title')}</span>
        </Tooltip>
        <div className="context-usage-popover__header-actions">
          {onCompact && (
            <Tooltip content={t('chatInput.compactAction')}>
              <IconButton size="xs" icon={<Icon glyph={Shrink} size="sm" />}
                aria-label={t('chatInput.compactAction')} onClick={onCompact}
                disabled={compactDisabled} data-testid="context-usage-compact" />
            </Tooltip>
          )}
          <Tooltip content={t('usage.context.viewReport')}>
            <IconButton size="xs" icon={<Icon glyph={ChartPie} size="sm" />}
              aria-label={t('usage.context.viewReport')} onClick={onViewReport}
              data-testid="context-usage-view-report" />
          </Tooltip>
          <Tooltip content={t('usage.context.collapse')}>
            <IconButton size="xs" icon={<Icon glyph={Minus} size="sm" />}
              aria-label={t('usage.context.collapse')} onClick={close} />
          </Tooltip>
        </div>
      </div>
      <div className="context-usage-popover__totals"
        data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="totals">
        <span>{percentage !== undefined
          ? t('usage.context.full', { value: formatUsagePercent(percentage, t) }) : t('usage.unavailable')}</span>
        <span>{t('usage.context.tokenCapacity', {
          used: used !== undefined ? t('usage.context.approximateTokens', { value: formatTokenCount(used, t) }) : t('usage.unavailable'),
          size: formatTokenCount(capacity, t),
        })}</span>
      </div>
      <div className={`context-usage-popover__body${useEstimatedFallback ? ' context-usage-popover__body--compact' : ''}`}
        data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="body">
        {(hasDistribution || hasFallbackDistribution) && <div className="context-usage-popover__bar" role="img"
          data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="bar"
          aria-label={t('usage.context.full', { value: formatUsagePercent(percentage!, t) })}>
          {series.filter(row => row.value > 0).map(row => (
            <span key={row.key} className={`context-usage-popover__segment context-usage-popover__series--${row.key}`}
              data-usage-category={row.key} style={{ flexGrow: row.value }} {...highlight(row)} />
          ))}
        </div>}
        {hasTotal ? <>
          <dl className="context-usage-popover__legend"
            data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="legend">
            {rows.map(key => <div key={key} className="context-usage-popover__row" data-usage-category={key}
              data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="item"
              tabIndex={0} {...highlight(series.find(row => row.key === key) ?? { key })}>
              <dt><span aria-hidden="true" className={`context-usage-popover__swatch context-usage-popover__series--${key}`} />
                <OverflowText>{t(`usage.context.categories.${key}`)}</OverflowText>
                {previewSession && key !== 'summarizedConversation' && key !== 'conversation' && (
                  <Tooltip content={t('usage.context.previewCategory', { category: t(`usage.context.categories.${key}`) })}>
                    <IconButton size="xs" className="context-usage-popover__preview" icon={<Icon glyph={ExternalLink} size="xs" />}
                      aria-label={t('usage.context.previewCategory', { category: t(`usage.context.categories.${key}`) })}
                      loading={previewLoading === key} disabled={previewLoading !== null && previewLoading !== key}
                      onClick={() => { void previewContext(key); }} />
                  </Tooltip>
                )}
              </dt>
              <dd>{formatTokenCount(context![key], t)}</dd>
            </div>)}
          </dl>
          {!hasDistribution && <p className="context-usage-popover__status" role="status">
            <span data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="status">
              {t(capacity === undefined ? 'usage.context.capacityUnavailable' : 'usage.context.exceedsCapacity')}
            </span>
          </p>}
        </> : useEstimatedFallback ? <>
          <dl className="context-usage-popover__legend"
            data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="legend"
            data-testid="context-usage-estimated-breakdown">
            {fallbackBreakdownRows.map(row => (
              <div key={row.key} className="context-usage-popover__row" data-usage-category={row.key}
                data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="item"
                tabIndex={0} {...highlight(series.find(item => item.key === row.key) ?? { key: row.key })}>
                <dt>
                  <span aria-hidden="true" className={`context-usage-popover__swatch context-usage-popover__series--${row.key}`} />
                  <OverflowText>{row.label}</OverflowText>
                </dt>
                <dd>{formatTokenCount(row.value, t)}</dd>
              </div>
            ))}
          </dl>
          <p className="context-usage-popover__status" role="status">
            <span data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="status">
              {t(hasFallbackDistribution ? 'usage.context.estimatedFallbackNote' : 'usage.context.exceedsCapacity')}
            </span>
          </p>
        </> : <div className="context-usage-popover__empty" role="status" aria-live="polite" aria-busy={status === 'loading'}>
          <Empty icon={<Icon glyph={ChartPie} />} imageSize="sm" title={
            <span data-openbitfun-product-component="context-usage-popover" data-openbitfun-product-part="status">
              {status === 'loading' ? t('usage.context.loading')
                : status === 'error' ? t('usage.context.loadFailed')
                  : status === 'unsupported' ? t('usage.context.unsupported')
                    : status === 'updateRequired' ? t('usage.context.updateRequired')
                      : t('usage.context.unavailable')}
            </span>
          } description={safeUnavailableDescription} />
        </div>}
        {contextVialActive ? (
          <PrismDualWindowQuota
            currentTokens={used ?? effectiveFallbackUsed}
            maxTokens={capacity ?? safeMaxTokens}
            ratios={vialRatios}
            turnsCount={sessionSnapshot.turnsCount}
            toolCallCount={sessionSnapshot.toolCallCount}
            modelName={sessionSnapshot.modelName}
            isAntigravitySession={isAntigravitySession}
          />
        ) : isAntigravitySession ? (
          <AntigravityQuotaGrid standalone />
        ) : null}
      </div>
    </Card>,
    getAppearanceOverlayHost(), undefined, { ownerRef: triggerRef },
  );
}
