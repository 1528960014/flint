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

export function extractSessionTitleContext(
  session: Pick<Session, 'dialogTurns'>,
): { userMessage: string; assistantReply?: string } | null {
  const turns = session.dialogTurns ?? [];
  if (turns.length === 0) return null;

  const userParts: string[] = [];
  const assistantParts: string[] = [];

  for (const turn of turns.slice(0, 2)) {
    const userText = (turn.userMessage?.content ?? '').trim();
    const persistedImages = (turn.userMessage?.metadata as { images?: unknown[] } | undefined)?.images;
    if (userText) {
      userParts.push(userText);
    } else if (turn.userMessage?.hasImages || (Array.isArray(persistedImages) && persistedImages.length > 0)) {
      userParts.push('[Image]');
    }
    const assistantText = collectTurnAssistantText(turn);
    if (assistantText) {
      assistantParts.push(assistantText);
    }
  }

  const userMessage = userParts.join('\n').trim();
  const assistantReply = assistantParts.join('\n').trim() || undefined;
  if (!userMessage && !assistantReply) return null;

  return {
    userMessage: userMessage || '[Image]',
    assistantReply,
  };
}

export function extractPersistedTurnsTitleContext(
  turns: DialogTurnData[],
): { userMessage: string; assistantReply?: string } | null {
  if (!turns || turns.length === 0) return null;

  const userParts: string[] = [];
  const assistantParts: string[] = [];

  for (const turn of turns.slice(0, 2)) {
    const userText = (turn.userMessage?.content ?? '').trim();
    const persistedImages = (turn.userMessage?.metadata as { images?: unknown[] } | undefined)?.images;
    if (userText) {
      userParts.push(userText);
    } else if (Array.isArray(persistedImages) && persistedImages.length > 0) {
      userParts.push('[Image]');
    }
    for (const round of turn.modelRounds ?? []) {
      for (const textItem of round.textItems ?? []) {
        const content = (textItem.content ?? '').trim();
        if (content) assistantParts.push(content);
      }
    }
  }

  const userMessage = userParts.join('\n').trim();
  const assistantReply = assistantParts.join('\n').trim() || undefined;
  if (!userMessage && !assistantReply) return null;

  return {
    userMessage: userMessage || '[Image]',
    assistantReply,
  };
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
  userMessage: string,
  hasImages: boolean = false,
): void {
  if (!isAutoTitleEnabled()) return;

  const trimmed = userMessage.trim();
  if ((!trimmed && hasImages) || isLowSignalTitleInput(trimmed)) {
    pendingContextualTitleSessions.add(sessionId);
    return;
  }

  if (inflightTitleSessions.has(sessionId)) return;
  const store = FlowChatStore.getInstance();
  const session = store.getState().sessions.get(sessionId);
  if (!session) return;

  const expectedTitle = session.title;
  inflightTitleSessions.add(sessionId);

  void agentAPI
    .generateSessionTitle(sessionId, trimmed, DEFAULT_TITLE_MAX_LENGTH, {
      ...getTitleRequestWorkspaceOptions(session),
    })
    .then((generatedTitle) => {
      const normalized = generatedTitle?.trim();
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
  if (!session) return;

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
      const normalized = generatedTitle?.trim();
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
    const normalized = generatedTitle?.trim();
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
