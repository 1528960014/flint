/**
 * Contextual & ACP-aware session title generation.
 *
 * Bridges two gaps in session naming:
 * 1. ACP sessions (Antigravity, Oh My Pi, Claude Code, Codex, etc.) bypass the
 *    native coordinator's `start_dialog_turn`, so their titles previously stayed
 *    stuck on the 20-char optimistic truncation forever.
 * 2. Low-signal openings (greetings like "你好哇，在？", bare URLs, image-only
 *    messages, or ultra-short prompts) need the assistant's reply (or turn 2)
 *    before a meaningful, searchable title can be synthesized.
 */

import { agentAPI } from '@/infrastructure/api/service-api/AgentAPI';
import { sessionAPI } from '@/infrastructure/api/service-api/SessionAPI';
import { aiExperienceConfigService } from '@/infrastructure/config/services/AIExperienceConfigService';
import type { DialogTurnData } from '@/shared/types/session-history';
import { createLogger } from '@/shared/utils/logger';
import { FlowChatStore } from '../store/FlowChatStore';
import type { DialogTurn, Session } from '../types/flow-chat';
import { sessionOwningWorkspaceId } from '../utils/sessionOrdering';
import { sessionProjectWorkspacePath } from '../utils/sessionWorkspace';
import { isDefaultSessionTitle } from '../utils/sessionTitle';
import { resolvePersistedUserMessageText } from '../utils/userInputText';

const log = createLogger('sessionTitleAutoGenerator');

const DEFAULT_TITLE_MAX_LENGTH = 24;

/** Sessions whose first user turn was low-signal and should be refined once a reply arrives. */
const pendingContextualTitleSessions = new Set<string>();
/** Sessions that already received an automatic contextual title refinement. */
const refinedSessionIds = new Set<string>();
/** Sessions currently running an AI title generation call (prevents duplicate concurrent RPCs). */
const inflightTitleSessions = new Set<string>();

const GREETING_PATTERNS = [
  /^(你好|您好|哈喽|嗨|在吗|在不在|在[？?]|早安|早上好|下午好|晚上好|你好哇|你好呀|hello|hi|hey|yo|ping|test|测试)[!！?？。.,，\s~～]*$/i,
  /^(你好|您好|哈喽|嗨|hello|hi|hey)[，,\s]*(在吗|在不在|在[？?]|帮我|请问|有个问题)[!！?？。.,，\s~～]*$/i,
];

const BARE_URL_PATTERN = /^https?:\/\/\S+$/i;
const BARE_PATH_PATTERN = /^["']?([a-zA-Z]:\\|\/Users\/|\/home\/|\/var\/|\/tmp\/)[^\n]*["']?$/;

/**
 * Returns true when the opening message (or current placeholder title) does not
 * carry enough semantic intent for a good searchable conversation title.
 */
export function isLowSignalTitleInput(raw: string | null | undefined): boolean {
  const text = (raw ?? '').trim();
  if (!text) return true;
  if (text === '[Image]' || text === '[图片]' || text === 'New Session' || text === '新会话') {
    return true;
  }
  if (BARE_URL_PATTERN.test(text) || BARE_PATH_PATTERN.test(text)) {
    return true;
  }
  if (GREETING_PATTERNS.some((pattern) => pattern.test(text))) {
    return true;
  }
  const stripped = text.replace(/[\s\p{P}\p{S}]/gu, '');
  if (stripped.length <= 5) {
    return true;
  }
  return false;
}

function collectTurnAssistantText(turn: DialogTurn): string {
  const chunks: string[] = [];
  for (const round of turn.modelRounds ?? []) {
    for (const item of round.items ?? []) {
      if (item.type === 'text' && typeof (item as { content?: unknown }).content === 'string') {
        const text = (item as { content: string }).content.trim();
        if (text) chunks.push(text);
      }
    }
  }
  return chunks.join('\n').trim();
}

type TitleUserMessage = {
  content?: unknown;
  contentBlocks?: unknown; // Daemon's lossless copy of a structured user message.
  metadata?: Record<string, unknown>;
  images?: unknown;
  attachments?: unknown;
};

const IMAGE_ONLY = Symbol('image-only user message');

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function hasImageReference(value: unknown): boolean {
  const image = record(value);
  if (!image) return false;
  const mime = image.mimeType ?? image.mime_type;
  if (mime != null && (typeof mime !== 'string' || !mime.startsWith('image/'))) return false;
  const source = record(image.source);
  return [image.imagePath, image.image_path, image.dataUrl, image.data_url, image.image_url, image.imageUrl]
    .some(ref => {
      const url = typeof ref === 'string' ? ref : record(ref)?.url;
      return typeof url === 'string' && !!url.trim() && (!url.startsWith('data:') || url.startsWith('data:image/'));
    })
    || (typeof mime === 'string' && typeof image.id === 'string' && !!image.id.trim())
    || (typeof source?.media_type === 'string' && source.media_type.startsWith('image/')
      && typeof source.data === 'string' && !!source.data.trim());
}

/** Read only authored text and verified image references. A tool result may have
 * its own content/text fields; never descend into it or stringify a wire object. */
function userTitlePart(message: TitleUserMessage | undefined): string | typeof IMAGE_ONLY | undefined {
  if (!message) return;
  const raw = typeof message.content === 'string' && message.content.trim()
    ? message.content : message.contentBlocks ?? message.content;
  const envelope = record(raw);
  if (envelope?.role != null && envelope.role !== 'user') return;
  const content = envelope && (envelope.type == null || envelope.type === 'message') && 'content' in envelope
    ? envelope.content : raw;
  const blocks = Array.isArray(content) ? content : content == null ? [] : [content];
  const text: string[] = [];
  let hasImage = false;
  let hasOther = false;
  for (const block of blocks) {
    const part = record(block);
    const userPart = part?.role == null || part.role === 'user';
    const authored = typeof block === 'string' ? block
      : userPart && (part?.type == null || part.type === 'text' || part.type === 'input_text') ? part?.text : undefined;
    if (typeof authored === 'string') {
      if (authored.trim()) text.push(authored.trim());
    } else if (userPart && (part?.type === 'input_image' || part?.type === 'image_url' || part?.type === 'image')
      && hasImageReference(part)) {
      hasImage = true;
    } else {
      hasOther = true;
    }
  }

  const userText = resolvePersistedUserMessageText(text.join('\n'), message.metadata).trim();
  if (userText) return userText;
  for (const items of [message.images, message.metadata?.images, message.attachments, message.metadata?.attachments]) {
    if (items == null) continue;
    if (!Array.isArray(items) || !items.every(hasImageReference)) return;
    if (items.length) hasImage = true;
  }
  if (hasImage && !hasOther) return IMAGE_ONLY;
}

function extractTitleContext<T extends { kind?: string; userMessage?: TitleUserMessage }>(
  turns: readonly T[],
  assistantText: (turn: T) => string,
): { userMessage: string; assistantReply?: string } | null {
  const userParts: string[] = [];
  const replies: string[] = [];
  let imageOnly = false;
  for (const turn of turns.slice(0, 2)) {
    if (turn.kind && turn.kind !== 'user_dialog') continue;
    const part = userTitlePart(turn.userMessage);
    if (part === IMAGE_ONLY) imageOnly = true;
    else if (part) userParts.push(part);
    const reply = assistantText(turn);
    if (reply) replies.push(reply);
  }
  // Older hosts take the first line as the title: never prefix real text with an image marker.
  const userMessage = userParts.length ? userParts.join('\n') : imageOnly ? '[Image]' : '';
  return userMessage ? { userMessage, assistantReply: replies.join('\n') || undefined } : null;
}

export function extractSessionTitleContext(session: Pick<Session, 'dialogTurns'>) {
  return extractTitleContext(session.dialogTurns ?? [], collectTurnAssistantText);
}

export function extractPersistedTurnsTitleContext(turns: DialogTurnData[]) {
  return extractTitleContext(turns ?? [], turn => (turn.modelRounds ?? [])
    .flatMap(round => (round.textItems ?? []).map(item => typeof item.content === 'string' ? item.content.trim() : ''))
    .filter(Boolean).join('\n'));
}

function isAutoTitleEnabled(): boolean {
  try {
    return aiExperienceConfigService.getSettings().enable_session_title_generation !== false;
  } catch {
    return true;
  }
}

function getTitleRequestWorkspaceOptions(session: Session) {
  return {
    workspaceId: sessionOwningWorkspaceId(session),
    workspacePath: sessionProjectWorkspacePath(session),
    remoteConnectionId: session.remoteConnectionId,
    remoteSshHost: session.remoteSshHost,
  };
}

// An older host can echo the image-only placeholder even for authored text.
// Never replace that text with a transport marker; real image-only turns keep their fallback.
function titleFromReceipt(receipt: string | null | undefined, userMessage: string): string | null {
  const title = receipt?.trim();
  if (!title || ((title === '[Image]' || title === '[图片]') &&
      userMessage !== '[Image]' && userMessage !== '[图片]')) return null;
  return title;
}

function wasManuallyRenamed(session: Session | undefined, expectedTitle: string | undefined): boolean {
  if (!session) return true;
  if (session.titleStatus === 'generated' && expectedTitle && session.title && session.title !== expectedTitle) {
    return true;
  }
  return false;
}

/**
 * Trigger async AI title generation for an ACP session's first message.
 * Native sessions already trigger title generation inside backend `start_dialog_turn`.
 */
export function triggerAcpFirstTurnTitleGeneration(
  sessionId: string,
  userMessage: unknown,
  hasImages: boolean = false,
): void {
  if (!isAutoTitleEnabled()) return;
  const store = FlowChatStore.getInstance();
  const session = store.getState().sessions.get(sessionId);
  if (!session || session.sessionKind === 'subagent') return;

  const part = userTitlePart({ content: userMessage });
  const trimmed = typeof part === 'string' ? part : '';
  if ((!trimmed && hasImages) || isLowSignalTitleInput(trimmed)) {
    pendingContextualTitleSessions.add(sessionId);
    return;
  }

  if (inflightTitleSessions.has(sessionId)) return;

  const expectedTitle = session.title;
  inflightTitleSessions.add(sessionId);

  void agentAPI
    .generateSessionTitle(sessionId, trimmed, DEFAULT_TITLE_MAX_LENGTH, {
      ...getTitleRequestWorkspaceOptions(session),
    })
    .then((generatedTitle) => {
      const normalized = titleFromReceipt(generatedTitle, trimmed);
      if (!normalized) return;
      const latest = store.getState().sessions.get(sessionId);
      if (wasManuallyRenamed(latest, expectedTitle)) return;
      return store.updateSessionTitle(sessionId, normalized, 'generated');
    })
    .catch((error) => {
      log.debug('ACP first-turn AI session title generation skipped/failed', {
        sessionId,
        error,
      });
    })
    .finally(() => {
      inflightTitleSessions.delete(sessionId);
    });
}

/**
 * After turn 1 or turn 2 completes, refine low-signal or placeholder titles
 * using both user messages and assistant replies.
 */
export function maybeRefineSessionTitleOnTurnComplete(sessionId: string): void {
  if (!isAutoTitleEnabled()) return;
  if (refinedSessionIds.has(sessionId) || inflightTitleSessions.has(sessionId)) return;

  const store = FlowChatStore.getInstance();
  const session = store.getState().sessions.get(sessionId);
  if (!session || session.sessionKind === 'subagent') return;

  const turnCount = session.dialogTurns.length;
  if (turnCount === 0 || turnCount > 2) return;

  const currentTitle = (session.title ?? '').trim();
  const isPendingContextual = pendingContextualTitleSessions.has(sessionId);
  const titleStillWeak =
    isPendingContextual ||
    session.titleStatus === 'generating' ||
    isDefaultSessionTitle(session) ||
    isLowSignalTitleInput(currentTitle);

  if (!titleStillWeak) return;

  const snippet = extractSessionTitleContext(session);
  if (!snippet) return;

  // If turn 1 was a bare greeting and assistant only replied with a greeting,
  // wait for turn 2 unless turn 2 just completed or reply is substantial.
  const replyLength = snippet.assistantReply?.replace(/\s+/g, '').length ?? 0;
  if (turnCount === 1 && isLowSignalTitleInput(snippet.userMessage) && replyLength < 40) {
    pendingContextualTitleSessions.add(sessionId);
    return;
  }

  pendingContextualTitleSessions.delete(sessionId);
  refinedSessionIds.add(sessionId);
  inflightTitleSessions.add(sessionId);
  const expectedTitle = session.title;

  void agentAPI
    .generateSessionTitle(sessionId, snippet.userMessage, DEFAULT_TITLE_MAX_LENGTH, {
      assistantReply: snippet.assistantReply,
      ...getTitleRequestWorkspaceOptions(session),
    })
    .then((generatedTitle) => {
      const normalized = titleFromReceipt(generatedTitle, snippet.userMessage);
      if (!normalized) return;
      const latest = store.getState().sessions.get(sessionId);
      if (wasManuallyRenamed(latest, expectedTitle)) return;
      return store.updateSessionTitle(sessionId, normalized, 'generated');
    })
    .catch((error) => {
      log.debug('Contextual session title refinement skipped/failed', {
        sessionId,
        error,
      });
    })
    .finally(() => {
      inflightTitleSessions.delete(sessionId);
    });
}

/**
 * Explicit user-triggered "AI 重新命名" for any session (loaded or historical).
 */
export async function regenerateSessionTitleWithAI(sessionId: string): Promise<string | null> {
  const store = FlowChatStore.getInstance();
  const session = store.getState().sessions.get(sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  let snippet = extractSessionTitleContext(session);
  if (!snippet) {
    const owningWorkspaceId = sessionOwningWorkspaceId(session);
    if (owningWorkspaceId) {
      const persistedTurns = await sessionAPI.loadSessionTurns(sessionId, owningWorkspaceId);
      snippet = extractPersistedTurnsTitleContext(persistedTurns ?? []);
    }
  }

  if (!snippet) {
    return null;
  }

  inflightTitleSessions.add(sessionId);
  try {
    const generatedTitle = await agentAPI.generateSessionTitle(
      sessionId,
      snippet.userMessage,
      DEFAULT_TITLE_MAX_LENGTH,
      {
        assistantReply: snippet.assistantReply,
        forceAi: true,
        ...getTitleRequestWorkspaceOptions(session),
      },
    );
    const normalized = titleFromReceipt(generatedTitle, snippet.userMessage);
    if (!normalized) return null;
    refinedSessionIds.add(sessionId);
    pendingContextualTitleSessions.delete(sessionId);
    await store.updateSessionTitle(sessionId, normalized, 'generated');
    return normalized;
  } finally {
    inflightTitleSessions.delete(sessionId);
  }
}

/** Test-only reset helper. */
export function resetSessionTitleAutoGeneratorState(): void {
  pendingContextualTitleSessions.clear();
  refinedSessionIds.clear();
  inflightTitleSessions.clear();
}
