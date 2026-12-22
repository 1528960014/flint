import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Cloud, Reply, Send, Square, X, Zap } from 'lucide-react';
import { Button, Textarea } from '@openbitfun/ui';
import type { MentionTarget, MountedAgentInfo } from './types';
import {
  computeMentionTrigger,
  filterMentionTargets,
  type CollabReplyPreview,
  type CollabTranslate,
} from './collabRoomFormat';
import {
  isDotWebhookAgent,
  resolveMountedDotRole,
  translateDotRolePreset,
  type DotSubscriptionUiState,
} from './collabDotHelpers';

export interface CollabComposerProps {
  value: string;
  mentions: MentionTarget[];
  mountedAgents: MountedAgentInfo[];
  sending: boolean;
  canSubmit: boolean;
  isAgentBusy?: boolean;
  replyTarget: CollabReplyPreview | null;
  /** Optional room-level default responder targeted when no explicit @mention is set. */
  defaultResponder?: MountedAgentInfo | null;
  /** Optional live Dot subscription state keyed by `roomAgentId`. */
  dotHealthByAgentId?: Record<string, DotSubscriptionUiState>;
  t: CollabTranslate;
  onChange: (value: string) => void;
  onToggleMention: (agent: MountedAgentInfo) => void;
  /** Sync a target picked from the @ popup into the mentions list. */
  onMentionPicked: (agent: MountedAgentInfo) => void;
  onClearDefaultResponder?: () => void;
  onCancelReply: () => void;
  onStopAgents?: () => void;
  onSubmit: (e: React.FormEvent) => void;
}

export const CollabComposer: React.FC<CollabComposerProps> = ({
  value,
  mentions,
  mountedAgents,
  sending,
  canSubmit,
  isAgentBusy = false,
  replyTarget,
  defaultResponder = null,
  dotHealthByAgentId,
  t,
  onChange,
  onToggleMention,
  onMentionPicked,
  onClearDefaultResponder,
  onCancelReply,
  onStopAgents,
  onSubmit,
}) => {
  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [trigger, setTrigger] = useState<ReturnType<typeof computeMentionTrigger>>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const options = useMemo(
    () => (trigger ? filterMentionTargets(mountedAgents, trigger.query) : []),
    [trigger, mountedAgents],
  );
  const activeIdx = Math.min(activeIndex, Math.max(0, options.length - 1));

  // Focus the island when a quote-reply is armed so typing can start at once.
  const replyTargetRef = useRef(replyTarget);
  replyTargetRef.current = replyTarget;
  const replyTargetEventId = replyTarget?.eventId ?? null;
  useEffect(() => {
    if (replyTargetEventId && replyTargetRef.current) textareaRef.current?.focus();
  }, [replyTargetEventId]);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const nextValue = e.target.value;
      const caret = e.target.selectionStart ?? nextValue.length;
      onChange(nextValue);
      setTrigger(computeMentionTrigger(nextValue, caret));
      setActiveIndex(0);
    },
    [onChange],
  );

  const refreshMentionTriggerFromCaret = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const caret = el.selectionStart ?? value.length;
    setTrigger(computeMentionTrigger(value, caret));
  }, [value]);

  const insertMentionText = useCallback(
    (agent: MountedAgentInfo) => {
      const el = textareaRef.current;
      const caret = el ? (el.selectionStart ?? value.length) : value.length;
      const activeTrigger = computeMentionTrigger(value, caret);
      const insertion = "@" + agent.displayName + " ";
      const nextValue = activeTrigger
        ? value.slice(0, activeTrigger.triggerStart) + insertion + value.slice(caret)
        : value + insertion;
      const nextCaret = (activeTrigger ? activeTrigger.triggerStart : value.length) + insertion.length;
      onChange(nextValue);
      onMentionPicked(agent);
      setTrigger(null);
      setActiveIndex(0);
      window.setTimeout(() => {
        const node = textareaRef.current;
        if (!node) return;
        node.focus();
        node.setSelectionRange(nextCaret, nextCaret);
      }, 0);
    },
    [value, onChange, onMentionPicked],
  );

  const submitViaForm = useCallback(() => {
    formRef.current?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      const nativeEvt = e.nativeEvent as KeyboardEvent & { keyCode?: number };
      // The IME owns Enter/Tab/Esc while composing (candidate confirmation
      // must never send). The design-system Textarea already stops these
      // upstream; this guard is defense-in-depth per the lane contract.
      if (nativeEvt.isComposing || nativeEvt.keyCode === 229) return;
      if (trigger) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setActiveIndex(options.length > 0 ? (activeIdx + 1) % options.length : 0);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setActiveIndex(options.length > 0 ? (activeIdx - 1 + options.length) % options.length : 0);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setTrigger(null);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          const picked = options[activeIdx];
          if (picked) insertMentionText(picked);
          return;
        }
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submitViaForm();
      }
      // Shift+Enter keeps the native newline behavior.
    },
    [trigger, options, activeIdx, insertMentionText, submitViaForm],
  );

  return (
    <form
      ref={formRef}
      className="collab-room__composer"
      data-testid="collab-composer"
      onSubmit={onSubmit}
    >
      {replyTarget && (
        <div className="collab-room__reply-banner" data-testid="collab-composer-reply-banner">
          <Reply size={11} />
          <span className="collab-room__reply-banner-label">
            {t("collabRoom.composer.replyBannerLabel")}
          </span>
          {!replyTarget.missing && (
            <span className="collab-room__reply-banner-target">{replyTarget.senderLabel}</span>
          )}
          <span className="collab-room__reply-banner-excerpt">{replyTarget.excerpt}</span>
          <button
            type="button"
            className="collab-room__action-btn"
            data-testid="collab-composer-cancel-reply"
            aria-label={t("collabRoom.composer.cancelReply")}
            onClick={onCancelReply}
          >
            <X size={12} />
          </button>
        </div>
      )}
      {mountedAgents.length > 0 && (
        <div className="collab-room__mentions-bar" data-testid="collab-mention-chips">
          <span className="collab-room__kv-label">{t("collabRoom.mentionAgents")}</span>
          {mountedAgents.map(agent => {
            const active = mentions.some(m => m.roomAgentId === agent.roomAgentId);
            const isDot = isDotWebhookAgent(agent);
            const isDefault = defaultResponder?.roomAgentId === agent.roomAgentId;
            const dotHealth = isDot ? dotHealthByAgentId?.[agent.roomAgentId] : undefined;
            return (
              <button
                key={agent.roomAgentId}
                type="button"
                className={[
                  "collab-room__mention-chip",
                  isDot ? "collab-room__mention-chip--dot" : "collab-room__mention-chip--local",
                  active ? "collab-room__mention-chip--selected" : "",
                  isDefault ? "collab-room__mention-chip--default" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onClick={() => onToggleMention(agent)}
              >
                {dotHealth && (
                  <span
                    className={`collab-room__health-dot is-${dotHealth}`}
                    aria-hidden="true"
                  />
                )}
                {isDot ? <Cloud size={11} aria-hidden="true" /> : <Bot size={11} aria-hidden="true" />}
                <span>@{agent.displayName}</span>
                {isDot && (
                  <>
                    <span className="collab-room__dot-tag">{t("collabRoom.dot.externalBadge")}</span>
                    <span className="collab-room__dot-role-chip">
                      {translateDotRolePreset(resolveMountedDotRole(agent), t)}
                    </span>
                  </>
                )}
              </button>
            );
          })}
        </div>
      )}
      <div className="collab-room__composer-island">
        {trigger && options.length > 0 && (
          <div
            className="collab-room__mention-popup"
            role="listbox"
            aria-label={t("collabRoom.composer.mentionPopupAria")}
            data-testid="collab-mention-popup"
          >
            <div className="collab-room__mention-popup-head" aria-hidden="true">
              <span>{t("collabRoom.composer.mentionPopupTitle")}</span>
              <span className="collab-room__mention-popup-hint">
                {t("collabRoom.composer.mentionPopupHint")}
              </span>
            </div>
            {options.map((agent, index) => {
              const isDot = isDotWebhookAgent(agent);
              return (
                <button
                  key={agent.roomAgentId}
                  type="button"
                  role="option"
                  aria-selected={index === activeIdx}
                  title={agent.roomAgentId}
                  className={[
                    "collab-room__mention-option",
                    index === activeIdx ? "collab-room__mention-option--selected" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  data-testid="collab-mention-option"
                  onMouseDown={e => {
                    e.preventDefault();
                    insertMentionText(agent);
                  }}
                  onMouseEnter={() => setActiveIndex(index)}
                >
                  <span
                    className={[
                      "collab-room__mention-option-icon",
                      isDot ? "collab-room__mention-option-icon--dot" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    aria-hidden="true"
                  >
                    {isDot ? <Cloud size={12} /> : <Bot size={12} />}
                  </span>
                  <span className="collab-room__mention-option-name">@{agent.displayName}</span>
                  {isDot && (
                    <>
                      <span className="collab-room__dot-tag">{t("collabRoom.dot.externalBadge")}</span>
                      <span className="collab-room__dot-role-chip">
                        {translateDotRolePreset(resolveMountedDotRole(agent), t)}
                      </span>
                    </>
                  )}
                </button>
              );
            })}
          </div>
        )}
        {trigger && options.length === 0 && (
          <div
            className="collab-room__mention-popup collab-room__mention-popup--empty"
            data-testid="collab-mention-empty"
          >
            {t("collabRoom.composer.mentionNoMatch")}
          </div>
        )}
        <Textarea
          ref={textareaRef}
          value={value}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onClick={refreshMentionTriggerFromCaret}
          onKeyUp={e => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
              refreshMentionTriggerFromCaret();
            }
          }}
          placeholder={
            defaultResponder
              ? t("collabRoom.composer.placeholderWithDefault", { name: defaultResponder.displayName })
              : t("collabRoom.composerPlaceholder")
          }
          aria-label={t("collabRoom.composerAria")}
          rows={2}
          autoResize
          resize="none"
          className="collab-room__composer-textarea"
          data-testid="collab-composer-input"
        />
        <div className="collab-room__composer-footer">
          <div className="collab-room__composer-meta">
            {defaultResponder ? (
              <span
                className="collab-room__default-responder-pill"
                data-testid="collab-default-responder-pill"
              >
                <Zap size={11} aria-hidden="true" />
                <span>
                  {t("collabRoom.composer.defaultResponderLabel", {
                    name: defaultResponder.displayName,
                  })}
                </span>
                {onClearDefaultResponder && (
                  <button
                    type="button"
                    className="collab-room__default-responder-clear"
                    aria-label={t("collabRoom.composer.clearDefaultResponder")}
                    onClick={onClearDefaultResponder}
                  >
                    <X size={10} aria-hidden="true" />
                  </button>
                )}
              </span>
            ) : (
              <span className="collab-room__composer-hint">{t("collabRoom.composer.keyHint")}</span>
            )}
          </div>
          <div className="collab-room__composer-actions">
            {isAgentBusy && onStopAgents && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="collab-composer-stop"
                onClick={onStopAgents}
              >
                <Square size={12} aria-hidden="true" />
                <span>{t("collabRoom.actions.stopAgent")}</span>
              </Button>
            )}
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={sending || !canSubmit || value.trim().length === 0}
            >
              <Send size={14} />
              <span>{t("collabRoom.actions.send")}</span>
            </Button>
          </div>
        </div>
      </div>
    </form>
  );
};

