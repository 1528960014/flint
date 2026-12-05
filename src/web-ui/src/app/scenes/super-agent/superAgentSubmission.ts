import type {
  ContextItem,
  ImageContext,
  SessionReferenceContext,
} from '@/shared/types/context';
import { formatContextForPrompt } from '@/shared/utils/contextPrompt';
import {
  isConversationExcerpt,
  withConversationExcerptFallback,
} from '@/shared/utils/conversationExcerpt';
import {
  FLOWCHAT_MESSAGE_SUBMITTED_EVENT,
  type FlowChatMessageSubmittedRequest,
} from '@/flow_chat/events/flowchatNavigation';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { isAcpFlowSession } from '@/flow_chat/utils/acpSession';
import {
  composerPresentationSessionReferences,
  withConversationExcerpts,
  type ComposerPresentation,
} from '@/flow_chat/utils/composerPresentation';
import { buildImagePayload, stripImageContextTags } from '@/flow_chat/utils/imagePayload';

export type SuperAgentSendMessageOptions = NonNullable<
  Parameters<typeof flowChatManager.sendMessage>[5]
>;

export interface PrepareSuperAgentSubmissionInput {
  sessionId: string;
  rawText: string;
  displayOverride?: string;
  contexts?: readonly ContextItem[];
  composerPresentation?: ComposerPresentation | null;
  transformModelText?: (modelText: string) => string;
  transformDisplayText?: (displayText: string) => string;
}

export interface PreparedSuperAgentSubmission {
  modelMessage: string;
  displayMessage: string;
  options: SuperAgentSendMessageOptions;
}

/**
 * Assemble model text, display text, image attachments, and metadata for
 * Super Agent chat panes (Chief & Live) so they follow the same contract as
 * `useMessageSender` and never drop pasted/attached images or `@` contexts.
 */
export async function prepareSuperAgentSubmission(
  input: PrepareSuperAgentSubmissionInput,
): Promise<PreparedSuperAgentSubmission | null> {
  const contexts = input.contexts ? [...input.contexts] : [];
  const trimmed = input.rawText.trim();
  if (!trimmed && contexts.length === 0) {
    return null;
  }

  const baseDisplay = (input.displayOverride ?? trimmed).trim();
  const displayWithTransform = input.transformDisplayText
    ? input.transformDisplayText(baseDisplay)
    : baseDisplay;

  const hasExcerpts = contexts.some(isConversationExcerpt);
  const presentation = hasExcerpts
    ? withConversationExcerpts(
        input.composerPresentation,
        contexts,
        displayWithTransform || trimmed,
      )
    : input.composerPresentation ?? null;

  const imageContexts = contexts.filter(
    (ctx): ctx is ImageContext => ctx.type === 'image',
  );
  const session = flowChatStore.getState().sessions.get(input.sessionId);
  const imagePayload = await buildImagePayload(imageContexts, {
    requireInline: isAcpFlowSession(session),
  });

  const presentationSessionReferences = presentation
    ? composerPresentationSessionReferences(presentation)
    : [];
  const sessionReferenceContexts =
    presentationSessionReferences.length > 0
      ? presentationSessionReferences
      : contexts.filter(
          (ctx): ctx is SessionReferenceContext => ctx.type === 'session-reference',
        );
  const sessionReferences = sessionReferenceContexts.map((ctx) => ({
    sessionId: ctx.sessionId,
    ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
    workspacePath: ctx.workspacePath,
    remoteConnectionId: ctx.remoteConnectionId,
    remoteSshHost: ctx.remoteSshHost,
  }));

  const userMessageMetadata =
    presentation || sessionReferences.length > 0
      ? {
          ...(presentation ? { composerPresentation: presentation } : {}),
          ...(sessionReferences.length > 0 ? { sessionReferences } : {}),
        }
      : undefined;

  // Strip inline `#img:<name>` markers from model-facing text; pixels travel
  // via `imageContexts` while displayText keeps inline pills intact.
  const aiTrimmedMessage = stripImageContextTags(trimmed);
  const fullContextSection = contexts
    .filter((ctx) => ctx.type !== 'session-reference')
    .map(formatContextForPrompt)
    .filter(Boolean)
    .join('\n');

  const combinedModelText = fullContextSection
    ? aiTrimmedMessage
      ? `${fullContextSection}\n\n${aiTrimmedMessage}`
      : fullContextSection
    : aiTrimmedMessage;

  const modelMessage = input.transformModelText
    ? input.transformModelText(combinedModelText)
    : combinedModelText;

  const displayMessage = withConversationExcerptFallback(
    displayWithTransform,
    contexts,
  );

  const options: SuperAgentSendMessageOptions = {
    ...(imagePayload ?? {}),
    pendingQueueDraft: {
      value: displayWithTransform,
      contexts,
      pendingLargePastes: {},
    },
    foregroundSubmission: true,
    ...(userMessageMetadata ? { userMessageMetadata } : {}),
  };

  return {
    modelMessage,
    displayMessage,
    options,
  };
}

export function announceSuperAgentMessageSubmitted(sessionId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<FlowChatMessageSubmittedRequest>(
      FLOWCHAT_MESSAGE_SUBMITTED_EVENT,
      { detail: { sessionId } },
    ),
  );
}
