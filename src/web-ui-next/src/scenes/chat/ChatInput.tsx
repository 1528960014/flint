import { ArrowUp, Paperclip, Square, X } from 'lucide-react';
import { useCallback, useRef, type KeyboardEvent } from 'react';
import { cancelActiveTurn, sendChatMessage } from '@/domains/chat-engine';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { Button } from '@/ui';
import { ModelSelector } from './ModelSelector';

export interface ChatInputProps {
  sessionId: string;
  workspaceId?: string | null;
  workspacePath?: string | null;
  disabled?: boolean;
}

const EMPTY_ATTACHMENTS: readonly string[] = [];

export function ChatInput({
  sessionId,
  workspaceId,
  workspacePath,
  disabled = false,
}: ChatInputProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const draftText = useChatInteractionStore(
    state => state.draftsBySession[sessionId]?.text ?? '',
  );
  const attachments = useChatInteractionStore(
    state => state.draftsBySession[sessionId]?.attachmentPaths ?? EMPTY_ATTACHMENTS,
  );
  const modelId = useChatInteractionStore(
    state => state.draftsBySession[sessionId]?.modelId,
  );
  const mode = useChatInteractionStore(
    state => state.draftsBySession[sessionId]?.mode,
  );
  const permissionMode = useChatInteractionStore(
    state => state.draftsBySession[sessionId]?.permissionMode,
  );
  const reasoningEffort = useChatInteractionStore(
    state => state.draftsBySession[sessionId]?.reasoningEffort,
  );
  const setDraftText = useChatInteractionStore(state => state.setDraftText);
  const addDraftAttachment = useChatInteractionStore(state => state.addDraftAttachment);
  const removeDraftAttachment = useChatInteractionStore(state => state.removeDraftAttachment);

  const sendOnEnter = useSettingsConfigStore(state => state.sendOnEnter);
  const defaultModelId = useSettingsConfigStore(state => state.defaultModelId);

  const phase = useChatStreamStore(
    state => state.sessionsById[sessionId]?.phase ?? 'idle',
  );
  const usage = useChatStreamStore(state => state.sessionsById[sessionId]?.usage ?? null);

  const isStreaming = phase === 'streaming';
  const canSend =
    !disabled && !isStreaming && (draftText.trim().length > 0 || attachments.length > 0);

  const handleSend = useCallback(() => {
    if (!canSend) return;
    void sendChatMessage({
      sessionId,
      content: draftText,
      workspaceId,
      workspacePath,
      modelId: modelId ?? defaultModelId ?? undefined,
      mode,
      permissionMode,
      reasoningEffort,
      attachmentPaths: [...attachments],
    });
  }, [
    attachments,
    canSend,
    defaultModelId,
    draftText,
    mode,
    modelId,
    permissionMode,
    reasoningEffort,
    sessionId,
    workspaceId,
    workspacePath,
  ]);

  const handleStop = useCallback(() => {
    void cancelActiveTurn(sessionId).catch(() => {});
  }, [sessionId]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    const shouldSend = sendOnEnter
      ? event.key === 'Enter' && !event.shiftKey
      : event.key === 'Enter' && (event.ctrlKey || event.metaKey);
    if (shouldSend) {
      event.preventDefault();
      handleSend();
    }
  };

  const handleQuickAttach = (): void => {
    const candidate = workspacePath ? `${workspacePath}/README.md` : 'README.md';
    addDraftAttachment(sessionId, candidate);
    textareaRef.current?.focus();
  };

  return (
    <div className="shrink-0 border-t-[length:var(--flint-hairline)] border-border bg-canvas px-5 py-3">
      <div className="mx-auto w-full max-w-3xl rounded-2xl border-[length:var(--flint-hairline)] border-border bg-surface p-2.5 shadow-sm focus-within:border-border-strong">
        {attachments.length > 0 ? (
          <div className="mb-2 flex flex-wrap items-center gap-1.5 px-1">
            {attachments.map(filePath => (
              <span
                key={filePath}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-elevated px-2 py-0.5 font-mono text-[11px] text-text-muted"
              >
                <span className="max-w-[200px] truncate" title={filePath}>
                  {filePath}
                </span>
                <button
                  type="button"
                  aria-label={`移除附件 ${filePath}`}
                  onClick={() => removeDraftAttachment(sessionId, filePath)}
                  className="inline-flex border-0 bg-transparent p-0 text-text-muted hover:text-text cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          rows={2}
          disabled={disabled}
          value={draftText}
          onChange={event => setDraftText(sessionId, event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            sendOnEnter
              ? '向 Flint 提问，Enter 发送，Shift+Enter 换行…'
              : '向 Flint 提问，Ctrl+Enter 发送，Enter 换行…'
          }
          className="max-h-44 min-h-[52px] w-full resize-none border-0 bg-transparent px-1.5 py-1 text-sm leading-relaxed text-text placeholder:text-text-muted/70 outline-none"
        />

        <div className="mt-1.5 flex items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              disabled={disabled}
              onClick={handleQuickAttach}
              title="附加文件上下文"
              aria-label="附加文件上下文"
            >
              <Paperclip className="h-3.5 w-3.5" />
            </Button>
            <ModelSelector sessionId={sessionId} disabled={disabled || isStreaming} />
          </div>

          <div className="flex items-center gap-2">
            {usage ? (
              <span className="font-mono text-[11px] text-text-muted">
                {(usage.inputTokens + usage.outputTokens).toLocaleString()} tok
              </span>
            ) : null}
            {isStreaming ? (
              <Button
                variant="danger"
                size="sm"
                onClick={handleStop}
                aria-label="中断当前生成"
              >
                <Square className="h-3 w-3 fill-current" />
                <span>停止</span>
              </Button>
            ) : (
              <Button
                variant="primary"
                size="icon"
                className="h-7 w-7 rounded-full"
                disabled={!canSend}
                onClick={handleSend}
                aria-label="发送消息"
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
