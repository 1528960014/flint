import { ArrowUp, CornerUpLeft, ListPlus, Paperclip, Square, StepForward } from 'lucide-react';
import { useSceneSlots } from '@/domains/contracts/sceneSlots';
import { Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { SharedElement } from '@/ui/motion';
import { ComposerOrigin } from './composerFlight';
import { getDesktopHostBridge } from '@/daemon-sdk';
import { cancelActiveTurn, sendChatMessage } from '@/domains/chat-engine';
import { cancelAcpTurn } from '@/domains/chat-engine/composerControls';
import { updateComposer } from '@/domains/chat-engine/composerDraft';
import { loadTurnQueue, submitFollowUp } from '@/domains/chat-engine/turnQueue';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { Checkbox, BorderBeam, Textarea, Separator, Button, cn } from '@/ui';
import { AttachmentStrip } from './AttachmentStrip';
import { captureToDraft, transferredFiles } from './captureAttachments';
import { ComposerEffortSurface } from './ComposerEffortSurface';
import { ContextCapsule } from './ContextCapsule';
import { QueueStrip } from './QueueStrip';
import { ModelSelector } from './ModelSelector';
import { useComposerRouting } from './useComposerRouting';

export interface ChatInputProps {
  sessionId: string;
  workspaceId?: string | null;
  workspacePath?: string | null;
  disabled?: boolean;
}

// Also isolate transient control state when hosted outside ChatScene.
export function ChatInput(props: ChatInputProps) {
  return <Composer key={JSON.stringify([props.sessionId, props.workspaceId, props.workspacePath])} {...props} />;
}

function Composer({ sessionId, workspaceId, workspacePath, disabled = false }: ChatInputProps) {
  const { voice: Voice } = useSceneSlots();
  const composer = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const editorId = useId();
  const focusEditor = useCallback(() => textarea.current?.focus({ preventScroll: true }), []);
  const origin = useContext(ComposerOrigin);
  const sending = useRef(false);
  const composing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [changingModel, setChangingModel] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const [acceptedCopies, setAcceptedCopies] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const { draft, model, modelId, mode, clientId, supportsTier } = useComposerRouting(sessionId, workspaceId);
  const sendOnEnter = useSettingsConfigStore(s => s.sendOnEnter);
  const { phase, queue, usage, lastId } = useChatStreamStore(useShallow(s => {
    const slice = s.sessionsById[sessionId];
    return { phase: slice?.phase, queue: slice?.queue, usage: slice?.usage, lastId: slice?.turnIds.at(-1) };
  }));
  const lastUser = useChatStreamStore(s => lastId ? s.itemsById[s.turnsById[lastId]?.userItemId ?? ''] : undefined);
  const loading = useChatStreamStore(s => !!s.loadingBySession[sessionId]);
  const rewinding = useChatInteractionStore(s => s.rewinding || s.rewindTarget?.sessionId === sessionId);
  const streaming = phase === 'streaming' || phase === 'waiting_approval' || phase === 'waiting_question';
  const hasDraft = !!(draft.text || draft.snapshots?.length || draft.attachmentPaths.length);
  const locked = disabled || rewinding;
  const assetsKey = draft.snapshots?.filter(f => f.kind === 'asset').map(f => f.id).join(':') ?? '';
  const allowWorkspaceCopies = !!workspacePath && draft.permissionMode !== 'read_only' && !!assetsKey && acceptedCopies === assetsKey;
  const canSubmit = (!assetsKey || allowWorkspaceCopies) && !locked && !busy && !changingModel && !draft.captureToken && !loading &&
    !!(draft.text.trim() || draft.snapshots?.length || draft.attachmentPaths.length);
  const scope = { sessionId, workspaceId: workspaceId ?? undefined, workspacePath: workspacePath ?? undefined };

  useEffect(() => {
    if (disabled) return;
    const controller = new AbortController();
    void loadTurnQueue(sessionId, controller.signal).catch(e => {
      if (!controller.signal.aborted) setError('队列读取失败：' + String(e));
    });
    return () => controller.abort();
  }, [sessionId, disabled]);

  // Chromium sizes intrinsic content without a layout read per key. Older
  // hosts measure only on actual text/width changes; CSS owns min/max bounds.
  useLayoutEffect(() => {
    const node = textarea.current;
    if (!node || globalThis.CSS?.supports?.('field-sizing', 'content')) return;
    const resize = () => { node.style.height = 'auto'; node.style.height = node.scrollHeight + 'px'; };
    resize();
    let width = node.clientWidth;
    const ro = typeof ResizeObserver !== 'undefined' && new ResizeObserver(() => {
      if (width !== node.clientWidth) { width = node.clientWidth; resize(); }
    });
    if (ro) ro.observe(node);
    return () => { if (ro) ro.disconnect(); };
  }, [draft.text]);
  useEffect(() => () => { if (origin?.current?.sessionId === sessionId) origin.current = null; }, [origin, sessionId]);

  const submit = async (action: 'send' | 'queue' | 'steer') => {
    if (!canSubmit || sending.current || (action === 'send' ? streaming : !streaming)) return;
    const input = { ...scope, content: draft.text, attachmentPaths: [...draft.attachmentPaths], snapshots: draft.snapshots,
      modelId, mode, clientId, allowWorkspaceCopies, reasoningEffort: draft.reasoningEffort, permissionMode: draft.permissionMode,
      serviceTier: supportsTier ? draft.serviceTier : undefined };
    sending.current = true; setBusy(true); setError(''); setNotice('');
    try {
      if (action === 'send') {
        const field = textarea.current;
        if (field && origin) origin.current = { sessionId, doc: field.ownerDocument,
          rect: field.getBoundingClientRect(), previousTurn: lastId };
        if (await sendChatMessage(input)) setAcceptedCopies('');
        else if (origin?.current?.sessionId === sessionId) origin.current = null;
      }
      else {
        const item = await submitFollowUp(input, action);
        if (item) {
          setAcceptedCopies('');
          setNotice(item.status === 'pending' ? '已加入队列' : '会话已接收消息');
        }
      }
    } catch (e) { setError(String(e)); }
    finally { sending.current = false; setBusy(false); }
  };
  const stop = async () => {
    if (locked || busy || sending.current) return;
    sending.current = true; setBusy(true); setError('');
    try {
      if (clientId) await cancelAcpTurn({ ...scope, clientId }, lastId);
      else await cancelActiveTurn(sessionId, lastId);
    } catch (e) { setError(String(e)); }
    finally { sending.current = false; setBusy(false); }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat || e.key !== 'Enter') return;
    if (sendOnEnter ? !e.shiftKey : e.ctrlKey || e.metaKey) {
      e.preventDefault();
      void submit(streaming ? 'queue' : 'send');
    }
  };
  const add = (files: File[]) => {
    if (locked || !files.length) return;
    setError('');
    void captureToDraft(sessionId, files).catch(e => setError(String(e)));
  };
  const editLast = () => {
    if (!lastUser || hasDraft || streaming || locked || busy || draft.captureToken) return;
    const receipt = (useChatInteractionStore.getState().draftsBySession[sessionId] as
      import('@/domains/chat-engine/composerDraft').ComposerDraft | undefined)?.lastSubmission;
    const saved = receipt?.turnId === lastId ? receipt : undefined;
    updateComposer(sessionId, () => ({ text: saved?.content ?? lastUser.text, attachmentPaths: [...saved?.attachmentPaths ?? []], snapshots: saved?.snapshots }));
    setNotice(saved ? '已复制上一轮输入。再次发送会创建新回合。' : '已复制历史文字；如需原附件请重新添加。再次发送不会删除历史。');
    textarea.current?.focus();
  };
  const dialog = getDesktopHostBridge()?.dialog;
  return <div ref={composer} className="max-h-[55%] shrink-0 overflow-y-auto bg-transparent px-4 pb-4 pt-2">
    <ComposerEffortSurface className="mx-auto w-full max-w-3xl rounded-2xl">
    <BorderBeam data-chat-composer="" data-chat-drop={dragging && !locked || undefined} aria-label={dragging && !locked ? '松开以添加附件' : undefined} className={cn('w-full rounded-2xl border-[length:var(--flint-hairline)] border-control-edge bg-[var(--flint-composer-bg)] p-3 shadow-[var(--flint-composer-shadow)] transition-[border-color,box-shadow] duration-[var(--flint-duration-fast)] focus-within:border-control-hover',
      dragging && 'border-accent bg-accent/5')}
      onDragEnter={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); dragDepth.current++; setDragging(!locked); } }}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) {
        e.preventDefault(); e.dataTransfer.dropEffect = locked ? 'none' : 'copy'; setDragging(!locked);
      } }}
      onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); }}
      onDrop={e => {
        dragDepth.current = 0; setDragging(false);
        const files = transferredFiles(e.dataTransfer);
        if (files.length || e.dataTransfer.types?.includes('Files')) { e.preventDefault(); add(files); }
      }}
      onPaste={e => {
        const files = transferredFiles(e.clipboardData);
        if (files.length) { e.preventDefault(); add(files); }
      }}>
      {queue && <QueueStrip sessionId={sessionId} rows={queue} disabled={locked} clientId={clientId} />}
      {notice && <p role="status" className="px-1 text-xs text-text-muted">{notice}</p>}
      {error && <p role="alert" className="break-words px-1 text-xs text-danger">{error}</p>}
      {draft.captureToken && <p role="status" className="text-xs text-text-muted">正在读取附件快照…</p>}
      <AttachmentStrip draft={draft} sessionId={sessionId} disabled={locked} focusEditor={focusEditor} />
      {assetsKey && <label className="mb-2 flex items-start gap-2 text-xs text-text-muted">
        <Checkbox aria-label="允许保存附件副本" checked={allowWorkspaceCopies} disabled={locked || !workspacePath || draft.permissionMode === 'read_only'}
          onCheckedChange={checked => setAcceptedCopies(checked ? assetsKey : '')} />
        {workspacePath && draft.permissionMode !== 'read_only' ? '发送时把二进制或较大文件的副本保存到当前工作区 chat-attachments/，供工具读取；副本不会自动删除。' :
          '当前没有可写的工作区。请移除此附件，或改用工作区路径引用。'}
      </label>}
      <SharedElement layoutId={editorId} layout="position">
      <Textarea ref={textarea} aria-label="消息草稿" resize="none" rows={2} value={draft.text} disabled={locked}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onChange={e => useChatInteractionStore.getState().setDraftText(sessionId, e.target.value)} onKeyDown={onKey}
        placeholder={streaming ? '生成中：输入下一条消息，加入队列或立即插队…' : sendOnEnter ? '向 Flint 提问，Enter 发送，Shift+Enter 换行…' : '向 Flint 提问，Ctrl+Enter 发送，Enter 换行…'}
        className="[field-sizing:content] w-full max-h-44 min-h-[52px] overflow-y-auto border-0 bg-transparent px-2 py-1 leading-relaxed" />
      </SharedElement>
      <div className="mt-1 flex flex-wrap items-center gap-1">
        {Voice && workspaceId && !disabled && <Suspense fallback={null}><Voice composerRef={composer}
          sessionId={sessionId} workspaceId={workspaceId} disabled={locked || busy || loading || changingModel} /></Suspense>}
        <input ref={picker} hidden type="file" multiple aria-label="选择附件" onChange={e => { add(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        <Button variant="ghost" size="icon" className="size-7 rounded-lg" disabled={locked || !!draft.captureToken} onClick={() => picker.current?.click()}
          title="附加文件快照，也可拖入或粘贴" aria-label="附加文件上下文"><Paperclip className="size-4" /></Button>
        {dialog && <Button variant="ghost" size="sm" className="h-7 px-2 text-meta" disabled={locked} title="引用文件路径；发送时文件可能已改变"
          onClick={() => { void dialog.open({ multiple: true, directory: false }).then(paths => {
            for (const path of Array.isArray(paths) ? paths : paths ? [paths] : []) useChatInteractionStore.getState().addDraftAttachment(sessionId, path);
          }).catch(e => setError(String(e))); }}>路径引用</Button>}
        {disabled ? <span className="text-xs text-text-muted">只读会话</span> :
          <ModelSelector {...scope} disabled={locked || streaming || busy || loading} onBusyChange={setChangingModel} />}
      </div>
      <Separator className="my-2 opacity-75" />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" size="sm" disabled={locked || hasDraft || streaming || busy || !!draft.captureToken || !lastUser?.text} onClick={editLast}
          title={hasDraft ? '请先发送或清空当前草稿' : '复制上一轮到输入框，不回退历史'}>
          <CornerUpLeft className="size-3.5" />编辑上一轮</Button>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <ContextCapsule usage={usage ?? null} modelLimit={clientId ? undefined : model?.contextWindow} />
          {streaming ? <>
            <Button variant="secondary" size="sm" disabled={!canSubmit} onClick={() => void submit('queue')}><ListPlus className="size-3.5" />排队</Button>
            <Button variant="secondary" size="sm" disabled={!canSubmit} onClick={() => void submit('steer')}><StepForward className="size-3.5" />插队</Button>
            <Button variant="danger" size="sm" disabled={locked || busy} onClick={() => void stop()} aria-label="中断当前生成"><Square className="size-3 fill-current" />停止</Button>
          </> : <Button variant="primary" size="icon" data-effort-send="" className="size-8 rounded-full" disabled={!canSubmit} onClick={() => void submit('send')} aria-label="发送消息">
            <ArrowUp className="size-4" /></Button>}
        </div>
      </div>
    </BorderBeam>
    </ComposerEffortSurface>
  </div>;
}
