import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Check,
  ChevronDown,
  Cloud,
  Copy,
  Info,
  Lock,
  MessageSquare,
  Reply,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import { StatusPill } from '@openbitfun/ui';
import { MarkdownRenderer } from '@/infrastructure/markdown/MarkdownRenderer';
import type {
  CollabArtifactDiffResponse,
  CollabLiveAgentActivity,
  CollabTimelineItem,
  MemberRecord,
  MountedAgentInfo,
} from './types';
import {
  asChatData,
  buildReplyPreview,
  dayKey,
  findBusyAgent,
  formatDayDivider,
  formatMessageTime,
  resolveMessageIdentity,
  shouldMergeWithPrevious,
  type CollabReplyPreview,
  type CollabTranslate,
} from './collabRoomFormat';
import {
  getMentionableAgents,
  isDotWebhookAgent,
  resolveMountedDotRole,
  translateDotRolePreset,
} from './collabDotHelpers';
import {
  isPhase2TimelineKind,
  parseArtifactRefData,
  parseAutopilotControlData,
  parseHandoffAckData,
  parseHandoffDispatchData,
  parseItemOpData,
  type ArtifactRefData,
  type AutopilotControlData,
  type HandoffAckData,
  type HandoffDispatchData,
  type ItemOpData,
} from './collabPhase2Helpers';
import { CollabArtifactCard } from './CollabArtifactCard';
import {
  CollabHandoffAckCard,
  CollabHandoffDispatchCard,
} from './CollabHandoffCard';

// Distance from the container bottom edge that still counts as stuck-to-bottom.
const SCROLL_STICK_THRESHOLD_PX = 48;
const HIGHLIGHT_DURATION_MS = 1600;
const COPIED_DURATION_MS = 1400;

export interface CollabMessageListProps {
  items: CollabTimelineItem[];
  members: MemberRecord[];
  localDeviceId: string;
  mountedAgents: MountedAgentInfo[];
  liveActivities?: CollabLiveAgentActivity[];
  dotProgressNote?: string | null;
  t: CollabTranslate;
  onReply: (item: CollabTimelineItem) => void;
  onCancelAgent?: (roomAgentId: string) => void;
  onDismissActivityError?: (roomAgentId: string) => void;
  roomName?: string;
  /** Phase 2: lazy `collab_get_artifact_diff` fetch behind the artifact card. */
  onGetArtifactDiff?: (eventId: string) => Promise<CollabArtifactDiffResponse | null>;
  /** Phase 2: checkout an artifact branch/commit into an isolated worktree. */
  onCheckoutArtifact?: (eventId: string) => void;
  /** Phase 2: checkout in-flight flag shared across artifact cards. */
  checkoutBusy?: boolean;
}

interface CollabMessageRowVm {
  item: CollabTimelineItem;
  chat: ReturnType<typeof asChatData> | null;
  mergedWithPrevious: boolean;
  dayDividerLabel: string | null;
  timeLabel: string;
  replyPreview: CollabReplyPreview | null;
  identity: ReturnType<typeof resolveMessageIdentity> | null;
  /** Phase 2 typed payloads (exactly one is set when `kind` is a Phase 2 kind). */
  artifactRef: ArtifactRefData | null;
  itemOp: ItemOpData | null;
  handoffDispatch: HandoffDispatchData | null;
  handoffAck: HandoffAckData | null;
  autopilotControl: AutopilotControlData | null;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

interface CollabMessageRowProps {
  vm: CollabMessageRowVm;
  t: CollabTranslate;
  highlighted: boolean;
  copied: boolean;
  registerRow: (eventId: string, el: HTMLElement | null) => void;
  onCopy: (eventId: string, bodyMarkdown: string) => void;
  onReply: (item: CollabTimelineItem) => void;
  onJumpToMessage: (eventId: string) => void;
}

const CollabMessageRow = React.memo<CollabMessageRowProps>(({
  vm,
  t,
  highlighted,
  copied,
  registerRow,
  onCopy,
  onReply,
  onJumpToMessage,
}) => {
  const { item, chat, identity } = vm;
  if (item.degraded || !chat || !identity) {
    return (
      <article
        ref={el => registerRow(item.eventId, el)}
        data-event-id={item.eventId}
        data-testid="collab-message-row"
        className="collab-room__message-row collab-room__message-row--degraded"
      >
        <p className="collab-room__subhead">
          {t("collabRoom.degradedEvent", { kind: item.kind })}
        </p>
      </article>
    );
  }
  const { mergedWithPrevious, timeLabel, replyPreview } = vm;
  if (chat.senderRole === 'system') {
    return (
      <article
        ref={el => registerRow(item.eventId, el)}
        data-event-id={item.eventId}
        data-testid="collab-message-row"
        className="collab-room__message-row collab-room__message-row--system"
      >
        <div className="collab-room__system-pill" data-testid="collab-message-body">
          <Info size={12} aria-hidden="true" />
          <span className="collab-room__system-text">{chat.bodyMarkdown}</span>
          <span className="collab-room__message-time">{timeLabel}</span>
        </div>
      </article>
    );
  }
  const { isAgent, isSelf, senderLabel, avatarText, verifiedAgent } = identity;
  const isDotAgent = Boolean(verifiedAgent && isDotWebhookAgent(verifiedAgent));
  const dotRoleLabel = verifiedAgent && isDotAgent
    ? translateDotRolePreset(resolveMountedDotRole(verifiedAgent), t)
    : '';
  const roleTagMeta = verifiedAgent && verifiedAgent.roleTags.length > 0
    ? verifiedAgent.roleTags.join(' · ')
    : '';
  const rowClasses = [
    "collab-room__message-row",
    isAgent ? "collab-room__message-row--agent" : "",
    isDotAgent ? "collab-room__message-row--dot" : "",
    isSelf ? "collab-room__message-row--self" : "",
    !isAgent && !isSelf ? "collab-room__message-row--peer" : "",
    mergedWithPrevious ? "collab-room__message-row--merged" : "",
    highlighted ? "collab-room__message-row--highlighted" : "",
  ].filter(Boolean).join(' ');
  const avatarClasses = [
    "collab-room__avatar",
    isAgent ? "collab-room__avatar--agent" : "",
    isDotAgent ? "collab-room__avatar--dot" : "",
    isSelf ? "collab-room__avatar--self" : "",
  ].filter(Boolean).join(' ');
  return (
    <article
      ref={el => registerRow(item.eventId, el)}
      data-event-id={item.eventId}
      data-testid="collab-message-row"
      className={rowClasses}
    >
      {mergedWithPrevious ? (
        <span className="collab-room__avatar collab-room__avatar--ghost" aria-hidden="true" />
      ) : (
        <span className={avatarClasses} aria-hidden="true">
          {isAgent ? (isDotAgent ? <Cloud size={13} /> : <Bot size={13} />) : <span>{avatarText}</span>}
        </span>
      )}
      <div className="collab-room__message-main">
        {!mergedWithPrevious && (
          <div className="collab-room__message-head">
            <span className="collab-room__message-author">{senderLabel}</span>
            {isSelf && (
              <span className="collab-room__message-self-badge">
                {t("collabRoom.message.selfBadge")}
              </span>
            )}
            {isAgent && (
              <StatusPill tone="info">
                {isDotAgent ? t("collabRoom.dot.externalBadge") : t("collabRoom.agentBadge")}
              </StatusPill>
            )}
            {isDotAgent && dotRoleLabel && (
              <span className="collab-room__dot-role-chip">{dotRoleLabel}</span>
            )}
            {verifiedAgent && (
              <span className="collab-room__message-agentmeta">
                <span>{verifiedAgent.engineType}</span>
                {roleTagMeta ? <span>{' · '}{roleTagMeta}</span> : null}
              </span>
            )}
            <span className="collab-room__message-time">{timeLabel}</span>
          </div>
        )}
        {replyPreview && (
          <button
            type="button"
            className="collab-room__reply-quote"
            data-testid="collab-reply-quote"
            onClick={() => onJumpToMessage(replyPreview.eventId)}
            disabled={replyPreview.missing}
            aria-label={
              replyPreview.missing
                ? t("collabRoom.message.replyMissing")
                : t("collabRoom.message.jumpToMessage")
            }
          >
            <Reply size={11} aria-hidden="true" />
            {!replyPreview.missing && (
              <span className="collab-room__reply-quote-label">{replyPreview.senderLabel}</span>
            )}
            <span className="collab-room__reply-quote-excerpt">{replyPreview.excerpt}</span>
          </button>
        )}
        <div className="collab-room__message-body" data-testid="collab-message-body">
          <MarkdownRenderer
            content={chat.bodyMarkdown}
            className="collab-room__message-markdown"
          />
        </div>
      </div>
      <div className="collab-room__message-actions">
        <button
          type="button"
          className="collab-room__action-btn"
          data-testid="collab-message-copy"
          aria-label={copied ? t("collabRoom.actions.copied") : t("collabRoom.message.copyMarkdown")}
          onClick={() => onCopy(item.eventId, chat.bodyMarkdown)}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
        <button
          type="button"
          className="collab-room__action-btn"
          data-testid="collab-message-reply"
          aria-label={t("collabRoom.message.reply")}
          onClick={() => onReply(item)}
        >
          <Reply size={12} />
        </button>
      </div>
    </article>
  );
});

CollabMessageRow.displayName = 'CollabMessageRow';

/**
 * Conversation-grade message flow for the encrypted collab room: real
 * Markdown bodies, avatars + timestamps, day separators, 5-minute same-sender
 * merging, hover actions (copy / quote-reply), reply previews that jump and
 * highlight their target, a soft agent-busy indicator, and stick-to-bottom
 * scrolling that never fights the user while reviewing history.
 */
export const CollabMessageList: React.FC<CollabMessageListProps> = ({
  items,
  members,
  localDeviceId,
  mountedAgents,
  liveActivities = [],
  dotProgressNote,
  t,
  onReply,
  onCancelAgent,
  onDismissActivityError,
  roomName,
  onGetArtifactDiff,
  onCheckoutArtifact,
  checkoutBusy = false,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const [showJumpPill, setShowJumpPill] = useState(false);
  const [highlightEventId, setHighlightEventId] = useState<string | null>(null);
  const [copiedEventId, setCopiedEventId] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const highlightTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  const rows = useMemo<CollabMessageRowVm[]>(() => {
    const byEventId = new Map(items.map(item => [item.eventId, item as CollabTimelineItem]));
    const now = Date.now();
    let previousDay = "";
    return items.map((item, index) => {
      const hasPayload = Boolean(item && item.payload && typeof item.payload === 'object');
      const rawData = hasPayload ? item.payload.data : undefined;
      const chat = item.degraded || !hasPayload || !rawData ? null : asChatData(rawData);
      const identity = chat ? resolveMessageIdentity(item, chat, members, localDeviceId) : null;
      const previous = index > 0 ? items[index - 1] : null;
      const prevHasPayload = Boolean(previous && previous.payload && typeof previous.payload === 'object');
      const previousChat = previous && !previous.degraded && prevHasPayload ? asChatData(previous.payload.data) : null;
      const currentDay = dayKey(item.receivedAt);
      const dayDividerLabel = currentDay !== previousDay
        ? formatDayDivider(item.receivedAt, now, t)
        : null;
      const mergedWithPrevious = previous && !dayDividerLabel
        ? shouldMergeWithPrevious(previous, previousChat, item, chat)
        : false;
      previousDay = currentDay;
      const phase2Data =
        !item.degraded && hasPayload && isPhase2TimelineKind(item.kind)
          ? {
              artifactRef:
                item.kind === 'artifact.ref' ? parseArtifactRefData(rawData) : null,
              itemOp: item.kind === 'item.op' ? parseItemOpData(rawData) : null,
              handoffDispatch:
                item.kind === 'handoff.dispatch'
                  ? parseHandoffDispatchData(rawData)
                  : null,
              handoffAck: item.kind === 'handoff.ack' ? parseHandoffAckData(rawData) : null,
              autopilotControl:
                item.kind === 'autopilot.control'
                  ? parseAutopilotControlData(rawData)
                  : null,
            }
          : {
              artifactRef: null,
              itemOp: null,
              handoffDispatch: null,
              handoffAck: null,
              autopilotControl: null,
            };
      return {
        item,
        chat,
        mergedWithPrevious,
        dayDividerLabel,
        timeLabel: formatMessageTime(item.receivedAt),
        replyPreview: chat
          ? buildReplyPreview(
              chat,
              eventId => byEventId.get(eventId),
              members,
              localDeviceId,
              t,
            )
          : null,
        identity,
        ...phase2Data,
      };
    });
  }, [items, members, localDeviceId, t]);

  // Latest ack per handoff, merged into dispatch cards for a live status chip.
  const ackByHandoffId = useMemo(() => {
    const map = new Map<string, { status: NonNullable<CollabMessageRowVm['handoffAck']>['status']; note: string | null }>();
    for (const item of items) {
      if (item.degraded || item.kind !== 'handoff.ack' || !item.payload) continue;
      const ack = parseHandoffAckData(item.payload.data);
      if (ack) map.set(ack.handoffId, { status: ack.status, note: ack.note });
    }
    return map;
  }, [items]);

  const lastEventId = items.length > 0 ? items[items.length - 1].eventId : '';
  const liveScrollSignature = useMemo(
    () =>
      liveActivities
        .map(a => `${a.roomAgentId}:${a.status}:${a.streamText.length}:${a.toolName ?? ''}`)
        .join('|') + (dotProgressNote ?? ''),
    [liveActivities, dotProgressNote],
  );

  // Stick to bottom on new arrivals or live streaming chunks ONLY while the
  // user is already at the bottom; never break at the 200-item window ceiling.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !atBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [lastEventId, items.length, liveScrollSignature]);

  useEffect(() => () => {
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance <= SCROLL_STICK_THRESHOLD_PX;
    atBottomRef.current = atBottom;
    setShowJumpPill(!atBottom);
  }, []);

  const handleJumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Smooth scrolling where supported (and jsdom-safe fallback otherwise).
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    atBottomRef.current = true;
    setShowJumpPill(false);
  }, []);

  const handleJumpToMessage = useCallback((eventId: string) => {
    const row = rowRefs.current.get(eventId);
    if (!row) return;
    if (typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    }
    setHighlightEventId(eventId);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightEventId(null), HIGHLIGHT_DURATION_MS);
  }, []);

  const handleCopyMessage = useCallback((eventId: string, bodyMarkdown: string) => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clipboard) return;
    void clipboard.writeText(bodyMarkdown).then(() => {
      setCopiedEventId(eventId);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopiedEventId(null), COPIED_DURATION_MS);
    }).catch(() => {
      // Clipboard rejection keeps the previous state; no private toast channel.
    });
  }, []);

  const registerRow = useCallback((eventId: string, el: HTMLElement | null) => {
    if (el) rowRefs.current.set(eventId, el);
    else rowRefs.current.delete(eventId);
  }, []);

  const busyAgent = useMemo(() => findBusyAgent(mountedAgents), [mountedAgents]);
  const activeLiveActivities = useMemo(
    () =>
      liveActivities.filter(
        a => a.status === 'thinking' || a.status === 'streaming' || a.status === 'tool',
      ),
    [liveActivities],
  );
  const errorLiveActivities = useMemo(
    () => liveActivities.filter(a => a.status === 'error' && Boolean(a.error)),
    [liveActivities],
  );

  const liveActivityBlock = (
    <>
      {activeLiveActivities.map(activity => (
        <article
          key={`live-${activity.roomAgentId}`}
          className="collab-room__message-row collab-room__message-row--agent collab-room__live-stream-card"
          data-testid="collab-agent-thinking"
          role="status"
        >
          <span className="collab-room__avatar collab-room__avatar--agent" aria-hidden="true">
            <Bot size={13} />
          </span>
          <div className="collab-room__message-main">
            <div className="collab-room__message-head collab-room__live-head">
              <span className="collab-room__message-author">{activity.displayName}</span>
              <span className="collab-room__thinking-dots" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
              {activity.status === 'tool' && activity.toolName ? (
                <span className="collab-room__tool-badge">
                  <Wrench size={11} aria-hidden="true" />
                  <span>{t("collabRoom.timeline.agentTool", { tool: activity.toolName })}</span>
                </span>
              ) : (
                <span className="collab-room__message-time">
                  {t("collabRoom.timeline.agentThinking", { name: activity.displayName })}
                </span>
              )}
              {onCancelAgent && (
                <button
                  type="button"
                  className="collab-room__stop-btn"
                  data-testid={`collab-stop-agent-${activity.roomAgentId}`}
                  onClick={() => onCancelAgent(activity.roomAgentId)}
                >
                  <Square size={10} aria-hidden="true" />
                  <span>{t("collabRoom.actions.stopAgent")}</span>
                </button>
              )}
            </div>
            {activity.streamText && (
              <div className="collab-room__message-body" data-testid="collab-live-stream-body">
                <MarkdownRenderer
                  content={activity.streamText}
                  className="collab-room__message-markdown"
                />
              </div>
            )}
          </div>
        </article>
      ))}
      {activeLiveActivities.length === 0 && busyAgent && (
        <div
          className="collab-room__thinking-indicator"
          data-testid="collab-agent-thinking"
          role="status"
        >
          <span className="collab-room__thinking-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span>
            {t("collabRoom.timeline.agentThinking", { name: busyAgent.displayName })}
          </span>
          {onCancelAgent && (
            <button
              type="button"
              className="collab-room__stop-btn"
              data-testid={`collab-stop-agent-${busyAgent.roomAgentId}`}
              onClick={() => onCancelAgent(busyAgent.roomAgentId)}
            >
              <Square size={10} aria-hidden="true" />
              <span>{t("collabRoom.actions.stopAgent")}</span>
            </button>
          )}
        </div>
      )}
      {dotProgressNote && (
        <div className="collab-room__thinking-indicator collab-room__dot-progress-pill" role="status">
          <Cloud size={12} aria-hidden="true" />
          <span>{dotProgressNote}</span>
        </div>
      )}
      {errorLiveActivities.map(activity => (
        <div
          key={`live-err-${activity.roomAgentId}`}
          className="collab-room__live-error-card"
          data-testid="collab-agent-error"
          role="alert"
        >
          <AlertCircle size={13} aria-hidden="true" />
          <span className="collab-room__live-error-text">
            <strong>{activity.displayName}</strong>: {activity.error}
          </span>
          {onDismissActivityError && (
            <button
              type="button"
              className="collab-room__action-btn"
              aria-label={t("collabRoom.actions.dismiss")}
              onClick={() => onDismissActivityError(activity.roomAgentId)}
            >
              <X size={12} />
            </button>
          )}
        </div>
      ))}
    </>
  );

  if (items.length === 0) {
    const mentionable = getMentionableAgents(mountedAgents);
    return (
      <div
        className="collab-room__scroll collab-room__timeline"
        data-testid="collab-room-timeline"
      >
        <div className="collab-room__scroll-inner collab-room__scroll-inner--empty">
          <div className="collab-room__empty">
            <div className="collab-room__empty-card" data-testid="collab-empty-timeline-card">
              <span className="collab-room__empty-icon" aria-hidden="true">
                <MessageSquare size={18} />
              </span>
              <h3 className="collab-room__empty-title">
                {roomName || t("collabRoom.emptyTimelineCard.title")}
              </h3>
              <p className="collab-room__empty-desc">{t("collabRoom.emptyTimeline")}</p>
              <p className="collab-room__empty-hint">
                {mentionable.length > 0
                  ? t("collabRoom.emptyTimelineCard.hintWithAgents")
                  : t("collabRoom.emptyTimelineCard.hintNoAgents")}
              </p>
              <div className="collab-room__empty-badges">
                <span className="collab-room__badge">
                  <Lock size={11} aria-hidden="true" />
                  <span>{t("collabRoom.inspector.e2eeBadge")}</span>
                </span>
                {mentionable.slice(0, 4).map(agent => {
                  const isDot = isDotWebhookAgent(agent);
                  return (
                    <span
                      key={agent.roomAgentId}
                      className={`collab-room__badge ${isDot ? 'collab-room__badge--dot' : 'collab-room__badge--accent'}`}
                    >
                      {isDot ? <Cloud size={11} aria-hidden="true" /> : <Bot size={11} aria-hidden="true" />}
                      <span>@{agent.displayName}</span>
                    </span>
                  );
                })}
              </div>
            </div>
          </div>
          {liveActivityBlock}
        </div>
      </div>
    );
  }

  const renderPhase2Row = (vm: CollabMessageRowVm): React.ReactNode | null => {
    if (vm.item.degraded || !isPhase2TimelineKind(vm.item.kind)) return null;
    if (vm.artifactRef) {
      return (
        <CollabArtifactCard
          key={vm.item.eventId}
          eventId={vm.item.eventId}
          artifact={vm.artifactRef}
          t={t}
          onGetDiff={onGetArtifactDiff}
          onCheckout={onCheckoutArtifact}
          checkoutBusy={checkoutBusy}
        />
      );
    }
    if (vm.handoffDispatch) {
      const ack = ackByHandoffId.get(vm.handoffDispatch.handoffId) ?? null;
      return (
        <CollabHandoffDispatchCard
          key={vm.item.eventId}
          handoff={vm.handoffDispatch}
          ackStatus={ack?.status ?? null}
          ackNote={ack?.note ?? null}
          t={t}
        />
      );
    }
    if (vm.handoffAck) {
      return (
        <CollabHandoffAckCard
          key={vm.item.eventId}
          handoffId={vm.handoffAck.handoffId}
          status={vm.handoffAck.status}
          note={vm.handoffAck.note}
          t={t}
        />
      );
    }
    if (vm.itemOp) {
      return (
        <div
          key={vm.item.eventId}
          className="collab-room__system-strip"
          data-testid={`collab-item-op-${vm.itemOp.itemId}`}
          role="status"
        >
          <Info size={11} aria-hidden="true" />
          <span>
            {t('collabRoom.items.systemStrip', {
              action: t(`collabRoom.items.action.${vm.itemOp.action}`),
              title: vm.itemOp.title ?? vm.itemOp.itemId,
            })}
          </span>
          {vm.itemOp.status && (
            <span className="collab-room__system-strip-chip">
              {t(`collabRoom.items.status.${vm.itemOp.status}`)}
            </span>
          )}
          {vm.itemOp.note && (
            <span className="collab-room__system-strip-note">{vm.itemOp.note}</span>
          )}
        </div>
      );
    }
    if (vm.autopilotControl) {
      return (
        <div
          key={vm.item.eventId}
          className="collab-room__system-strip"
          data-testid="collab-autopilot-strip"
          role="status"
        >
          <Info size={11} aria-hidden="true" />
          <span>
            {t('collabRoom.autopilot.systemStrip', {
              action: t(`collabRoom.autopilot.actions.${vm.autopilotControl.action}`),
              goal: vm.autopilotControl.goal ?? '',
            })}
          </span>
        </div>
      );
    }
    return null;
  };

  return (
    <div
      ref={scrollRef}
      className="collab-room__scroll collab-room__timeline"
      data-testid="collab-room-timeline"
      onScroll={handleScroll}
    >
      <div className="collab-room__scroll-inner">
        {rows.map(vm => {
          const phase2Node = renderPhase2Row(vm);
          if (phase2Node) {
            return (
              <React.Fragment key={vm.item.eventId}>
                {vm.dayDividerLabel && (
                  <div
                    className="collab-room__day-divider"
                    role="separator"
                    data-testid="collab-day-divider"
                  >
                    <span className="collab-room__day-divider-pill">{vm.dayDividerLabel}</span>
                  </div>
                )}
                {phase2Node}
              </React.Fragment>
            );
          }
          return (
            <React.Fragment key={vm.item.eventId}>
              {vm.dayDividerLabel && (
                <div
                  className="collab-room__day-divider"
                  role="separator"
                  data-testid="collab-day-divider"
                >
                  <span className="collab-room__day-divider-pill">{vm.dayDividerLabel}</span>
                </div>
              )}
              <CollabMessageRow
                vm={vm}
                t={t}
                highlighted={vm.item.eventId === highlightEventId}
                copied={vm.item.eventId === copiedEventId}
                registerRow={registerRow}
                onCopy={handleCopyMessage}
                onReply={onReply}
                onJumpToMessage={handleJumpToMessage}
              />
            </React.Fragment>
          );
        })}
        {liveActivityBlock}
      </div>
      {showJumpPill && (
        <button
          type="button"
          className="collab-room__scroll-bottom"
          data-testid="collab-scroll-bottom"
          onClick={handleJumpToBottom}
        >
          <ChevronDown size={12} />
          <span>{t("collabRoom.timeline.scrollToBottom")}</span>
        </button>
      )}
    </div>
  );
};

