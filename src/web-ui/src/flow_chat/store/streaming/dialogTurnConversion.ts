import { isExternalSessionEcosystem } from '@/shared/types/external-session';
import type { AnyFlowItem, DialogTurn, FlowToolItem, ModelRound } from '../../types/flow-chat';
import { sealPublishedFigures } from '@/tools/visualize/writeSnapshot';
import {
  normalizeRecoveredRoundStatus,
  normalizeRecoveredTextStatus,
  normalizeRecoveredThinkingStatus,
  normalizeRecoveredToolStatus,
  normalizeRecoveredTurnFinishReason,
  normalizeRecoveredTurnStatus,
} from '../../utils/dialogTurnStability';
import { resolveThreadGoalUserMessageDisplay } from '../../utils/threadGoalDisplay';
import { cleanRemoteUserInput } from '../../utils/userInputText';
import {
  mergeModelRoundAttemptDiagnostics,
  normalizePersistedToolInterruptionReason,
  synchronizeRoundAttempts,
} from './roundAttempts';
import {
  normalizeLiveItemStatus,
  normalizeLiveRoundStatus,
  normalizeLiveTurnStatus,
} from './streamReconciliation';
import { recordFlowChatDiagnostic } from '../../services/flowChatDiagnosticsBridge';

/**
 * Hard UI-memory guardrails for persisted historical tool payloads.
 *
 * Real-world assistant sessions (e.g. `view_image`, `RunCode`, web scrapes) can
 * persist single turns >90 MB filled with raw base64 images or multi-megabyte
 * tool stdout. Hydrating those verbatim into React / Zustand state saturates V8
 * heap and freezes the renderer on session switch. Truncating settled tool
 * strings at hydration keeps UI memory bounded without touching disk storage.
 */
export const MAX_PERSISTED_TOOL_STRING_CHARS = 128 * 1024; // 128 KB per tool result/input string
export const MAX_PERSISTED_DATA_URI_CHARS = 64 * 1024;     // 64 KB cap for inline base64 data URIs in tool payloads
const PERSISTED_TOOL_STRING_HEAD_CHARS = 64 * 1024;
const PERSISTED_TOOL_STRING_TAIL_CHARS = 16 * 1024;
const MAX_SANITIZE_DEPTH = 6;

interface SanitizeStats {
  truncatedFields: number;
  strippedBytes: number;
}

function isLargeBase64LikeString(value: string): boolean {
  if (value.length <= MAX_PERSISTED_DATA_URI_CHARS) return false;
  if (value.startsWith('data:image/') || value.startsWith('data:application/') || value.startsWith('data:audio/') || value.startsWith('data:video/')) {
    return true;
  }
  // Pure raw base64 blobs (e.g. view_image image_base64 / data fields > 128KB without whitespace).
  // Sample head, middle, and tail and require base64-like character diversity so repeated characters
  // or long single-line logs/hex strings still preserve head + tail context instead of being dropped.
  if (value.length > MAX_PERSISTED_TOOL_STRING_CHARS) {
    const mid = Math.floor(value.length / 2);
    const head = value.slice(0, 256);
    const middle = value.slice(mid, mid + 256);
    const tail = value.slice(-256);
    const base64Alphabet = /^[A-Za-z0-9+/=_-]+$/;
    if (base64Alphabet.test(head) && base64Alphabet.test(middle) && base64Alphabet.test(tail)) {
      const hasUpper = /[A-Z]/.test(head);
      const hasLower = /[a-z]/.test(head);
      const hasDigit = /[0-9]/.test(head);
      const distinctChars = new Set(head).size;
      if (hasUpper && hasLower && hasDigit && distinctChars >= 24) {
        return true;
      }
    }
  }
  return false;
}

function truncateOversizedPersistedString(value: string, stats: SanitizeStats): string {
  if (isLargeBase64LikeString(value)) {
    const approxKb = Math.round(value.length / 1024);
    stats.truncatedFields += 1;
    stats.strippedBytes += value.length;
    return `[Binary/Base64 payload omitted from UI memory (~${approxKb} KB) to prevent renderer freeze]`;
  }
  if (value.length <= MAX_PERSISTED_TOOL_STRING_CHARS) {
    return value;
  }
  const omittedChars = value.length - PERSISTED_TOOL_STRING_HEAD_CHARS - PERSISTED_TOOL_STRING_TAIL_CHARS;
  stats.truncatedFields += 1;
  stats.strippedBytes += omittedChars;
  return (
    `${value.slice(0, PERSISTED_TOOL_STRING_HEAD_CHARS)}\n` +
    `... [${Math.round(omittedChars / 1024)} KB omitted from UI memory for performance] ...\n` +
    `${value.slice(value.length - PERSISTED_TOOL_STRING_TAIL_CHARS)}`
  );
}

export function sanitizePersistedToolPayload<T>(
  value: T,
  stats: SanitizeStats = { truncatedFields: 0, strippedBytes: 0 },
  depth = 0,
): T {
  if (value === null || value === undefined || depth > MAX_SANITIZE_DEPTH) {
    return value;
  }
  if (typeof value === 'string') {
    const next = truncateOversizedPersistedString(value, stats);
    return next as unknown as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map(entry => {
      const next = sanitizePersistedToolPayload(entry, stats, depth + 1);
      if (next !== entry) changed = true;
      return next;
    });
    return (changed ? mapped : value) as unknown as T;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    let changed = false;
    let clone: Record<string, unknown> | null = null;
    for (const key of Object.keys(record)) {
      const orig = record[key];
      const next = sanitizePersistedToolPayload(orig, stats, depth + 1);
      if (next !== orig) {
        if (!changed) {
          clone = { ...record };
          changed = true;
        }
        clone![key] = next;
      }
    }
    return (changed && clone ? clone : value) as T;
  }
  return value;
}

/**
 * Heal legacy ACP transcripts where a long-running tool (e.g. `schedule`
 * or background command) started in round N and completed in round N+k,
 * leaving a stale shadow entry with the same tool ID in round N.
 */
export function healDuplicateToolEntriesAcrossRounds(hydratedRounds: ModelRound[]): void {
  const firstToolOwner = new Map<string, { roundIndex: number; itemIndex: number }>();
  const touchedRounds = new Set<number>();

  for (let roundIdx = 0; roundIdx < hydratedRounds.length; roundIdx += 1) {
    const round = hydratedRounds[roundIdx];
    const keptItems: AnyFlowItem[] = [];
    let roundChanged = false;

    for (const item of round.items) {
      if (item.type !== 'tool') {
        keptItems.push(item);
        continue;
      }
      const toolId = item.id || item.toolCall?.id;
      if (!toolId) {
        keptItems.push(item);
        continue;
      }
      const owner = firstToolOwner.get(toolId);
      if (!owner) {
        firstToolOwner.set(toolId, { roundIndex: roundIdx, itemIndex: keptItems.length });
        keptItems.push(item);
        continue;
      }
      // Merge later duplicate's terminal/richer state into the original item
      const targetRound = hydratedRounds[owner.roundIndex];
      const prevItem = targetRound.items[owner.itemIndex];
      if (prevItem && prevItem.type === 'tool') {
        const hasUsefulInput = (input: unknown): boolean =>
          input !== null &&
          input !== undefined &&
          (typeof input !== 'object' || Object.keys(input as Record<string, unknown>).length > 0);
        const prevHasResult = prevItem.toolResult !== undefined && prevItem.toolResult !== null;
        const nextHasResult = item.toolResult !== undefined && item.toolResult !== null;
        const adoptOutcome =
          (nextHasResult && (!prevHasResult || item.toolResult?.success === true)) ||
          (!prevHasResult && !nextHasResult && prevItem.status !== 'completed' && item.status === 'completed');
        const mergedTool: FlowToolItem = {
          ...prevItem,
          toolCall: {
            ...prevItem.toolCall,
            input: hasUsefulInput(prevItem.toolCall?.input) ? prevItem.toolCall.input : item.toolCall?.input,
          },
          ...(adoptOutcome
            ? {
                toolResult: item.toolResult ?? prevItem.toolResult,
                status: item.status,
                endTime: item.endTime ?? prevItem.endTime,
                durationMs: item.durationMs ?? prevItem.durationMs,
                interruptionReason:
                  item.status === 'completed'
                    ? undefined
                    : (item.interruptionReason ?? prevItem.interruptionReason),
              }
            : {}),
        };
        targetRound.items[owner.itemIndex] = mergedTool;
        touchedRounds.add(owner.roundIndex);
      }
      roundChanged = true;
    }

    if (roundChanged) {
      round.items = keptItems;
      touchedRounds.add(roundIdx);
    }
  }

  for (const roundIdx of touchedRounds) {
    hydratedRounds[roundIdx] = synchronizeRoundAttempts(hydratedRounds[roundIdx]);
  }
}

/**
 * Convert persisted `DialogTurnData` records into FlowChat `DialogTurn` view models.
 */
export function convertPersistedTurnsToDialogTurns(
  turns: any[],
  options?: {
    activeTurnId?: string;
    onPersistedTurn?: (turn: DialogTurn) => void;
  },
): DialogTurn[] {
  const sanitizeStats: SanitizeStats = { truncatedFields: 0, strippedBytes: 0 };
  const convertedTurns = turns.map((turn) => {
    const isLiveTurn = options?.activeTurnId === turn.turnId;
    const metadata = turn.userMessage.metadata;
    const metaImages = metadata?.images;
    const hasImages = Array.isArray(metaImages) && metaImages.length > 0;
    const images = hasImages
      ? metaImages.map((img: any, index: number) => ({
          id: img.id || img.name || `img-${Date.now()}-${index}`,
          name: img.name || 'image',
          dataUrl: img.data_url ?? img.dataUrl,
          imagePath: img.image_path ?? img.imagePath,
          mimeType: img.mime_type ?? img.mimeType,
        }))
      : undefined;

    const rawDisplay =
      metadata?.localCommandKind === 'usage_report' ||
      metadata?.threadGoalKickoff ||
      metadata?.threadGoalObjectiveUpdated ||
      metadata?.threadGoalContinuation
        ? turn.userMessage.content
        : metadata?.original_text || cleanRemoteUserInput(turn.userMessage.content);
    const displayContent = resolveThreadGoalUserMessageDisplay(
      rawDisplay,
      metadata as Record<string, unknown> | undefined,
    );
    const normalizedTurnStatus = isLiveTurn
      ? normalizeLiveTurnStatus(turn.status)
      : normalizeRecoveredTurnStatus(turn.status, { error: undefined });
    const persistedFinishReason =
      typeof turn.finishReason === 'string'
        ? turn.finishReason
        : typeof turn.finish_reason === 'string'
          ? turn.finish_reason
          : undefined;
    const rawTokenUsage = turn.tokenUsage ?? turn.token_usage;

    const hydratedRounds: ModelRound[] = turn.modelRounds.map((round: any) => {
      const normalizedRoundStatus = isLiveTurn
        ? normalizeLiveRoundStatus(round.status, normalizedTurnStatus)
        : normalizeRecoveredRoundStatus(round.status, normalizedTurnStatus);
      const flatItems = [
        ...round.textItems.map((text: any) => ({
          id: text.id,
          type: 'text' as const,
          content: text.content,
          isStreaming: isLiveTurn ? text.isStreaming === true : false,
          isMarkdown: text.isMarkdown !== undefined ? text.isMarkdown : true,
          timestamp: text.timestamp,
          status: isLiveTurn
            ? normalizeLiveItemStatus(
                text.status,
                text.isStreaming === true ? 'streaming' : 'completed',
              )
            : normalizeRecoveredTextStatus(text.status, normalizedTurnStatus),
          orderIndex: text.orderIndex,
          subagentSessionId: text.subagentSessionId,
          attemptId: text.attemptId,
          attemptIndex: text.attemptIndex,
        })),
        ...round.toolItems.map((tool: any) => {
          const safeToolCall = isLiveTurn ? tool.toolCall : sanitizePersistedToolPayload(tool.toolCall, sanitizeStats);
          const safeToolResult = isLiveTurn ? tool.toolResult : sanitizePersistedToolPayload(tool.toolResult, sanitizeStats);
          return {
            id: tool.id,
            type: 'tool' as const,
            toolName: tool.toolName,
            importedSource: isExternalSessionEcosystem(metadata?.importedFrom)
              ? metadata.importedFrom
              : undefined,
            toolCall: safeToolCall,
            interruptionReason: normalizePersistedToolInterruptionReason(
              tool.interruptionReason,
              tool.status,
            ),
            toolResult: safeToolResult,
            aiIntent: tool.aiIntent,
            requiresConfirmation: tool.requiresConfirmation,
            userConfirmed: tool.userConfirmed,
            acpPermission: tool.acpPermission,
          startTime: tool.startTime,
          endTime: tool.endTime,
          durationMs: tool.durationMs,
          queueWaitMs: tool.queueWaitMs,
          preflightMs: tool.preflightMs,
          confirmationWaitMs: tool.confirmationWaitMs,
          executionMs: tool.executionMs,
          timestamp: tool.startTime,
          status: isLiveTurn
            ? tool.toolResult
              ? tool.toolResult.success
                ? 'completed'
                : 'error'
              : normalizeLiveItemStatus(tool.status, 'running')
            : normalizeRecoveredToolStatus(
                tool.status,
                normalizedTurnStatus,
                tool.toolResult,
              ),
          orderIndex: tool.orderIndex,
          subagentSessionId: tool.subagentSessionId,
          subagentDialogTurnId: tool.subagentDialogTurnId,
          subagentModelId: tool.subagentModelId,
          subagentModelDisplayName: tool.subagentModelDisplayName,
          attemptId: tool.attemptId,
            attemptIndex: tool.attemptIndex,
          };
        }),
        ...(round.thinkingItems || []).map((thinking: any) => ({
          id: thinking.id,
          type: 'thinking' as const,
          content: thinking.content,
          isStreaming: isLiveTurn ? thinking.isStreaming === true : false,
          isCollapsed: isLiveTurn
            ? (thinking.isCollapsed ?? thinking.isStreaming !== true)
            : (thinking.isCollapsed ?? true),
          timestamp: thinking.timestamp,
          status: isLiveTurn
            ? normalizeLiveItemStatus(
                thinking.status,
                thinking.isStreaming === true ? 'streaming' : 'completed',
              )
            : normalizeRecoveredThinkingStatus(thinking.status, normalizedTurnStatus),
          orderIndex: thinking.orderIndex,
          subagentSessionId: thinking.subagentSessionId,
          attemptId: thinking.attemptId,
          attemptIndex: thinking.attemptIndex,
        })),
      ].sort((a: any, b: any) => {
        const aIndex = a.orderIndex !== undefined ? a.orderIndex : a.timestamp || 0;
        const bIndex = b.orderIndex !== undefined ? b.orderIndex : b.timestamp || 0;
        return aIndex - bIndex;
      });

      return mergeModelRoundAttemptDiagnostics(
        synchronizeRoundAttempts({
          id: round.id,
          index: round.roundIndex ?? 0,
          roundGroupId: round.roundGroupId,
          renderHints: round.renderHints,
          items: flatItems,
          isStreaming:
            isLiveTurn &&
            (normalizedRoundStatus === 'pending' ||
              normalizedRoundStatus === 'streaming' ||
              normalizedRoundStatus === 'pending_confirmation'),
          isComplete:
            normalizedRoundStatus !== 'pending' &&
            normalizedRoundStatus !== 'streaming' &&
            normalizedRoundStatus !== 'pending_confirmation',
          status: normalizedRoundStatus,
          startTime: round.startTime ?? round.timestamp,
          endTime: round.endTime,
          durationMs: round.durationMs,
          providerId: round.providerId,
          modelConfigId: round.modelConfigId,
          effectiveModelName: round.effectiveModelName,
          routing: round.routing,
          firstChunkMs: round.firstChunkMs,
          firstVisibleOutputMs: round.firstVisibleOutputMs,
          streamDurationMs: round.streamDurationMs,
          ttftMs: round.ttftMs,
          attemptCount: round.attemptCount,
          attemptDiagnostics: round.attemptDiagnostics,
          failureCategory: round.failureCategory,
          tokenDetails: round.tokenDetails,
        }),
        round.attemptDiagnostics,
      );
    });

    healDuplicateToolEntriesAcrossRounds(hydratedRounds);

    const rawPublishedFigures =
      turn.publishedFigures
      ?? (turn as { published_figures?: DialogTurn['publishedFigures'] }).published_figures;
    const converted = {
      id: turn.turnId,
      publishedFigures: sealPublishedFigures(rawPublishedFigures),
      sessionId: turn.sessionId,
      kind: turn.kind || 'user_dialog',
      agentType: turn.agentType,
      userMessage: {
        id: turn.userMessage.id,
        type: 'user' as const,
        content: displayContent,
        timestamp: turn.userMessage.timestamp,
        hasImages,
        metadata,
        images,
      },
      modelRounds: hydratedRounds,
      timestamp: turn.timestamp,
      status: normalizedTurnStatus,
      finishReason: isLiveTurn
        ? persistedFinishReason
        : normalizeRecoveredTurnFinishReason(turn.status, persistedFinishReason),
      recovery: turn.recovery,
      recoveryEpoch: turn.recoveryEpoch,
      hasFinalResponse:
        typeof turn.hasFinalResponse === 'boolean'
          ? turn.hasFinalResponse
          : typeof turn.has_final_response === 'boolean'
            ? turn.has_final_response
            : undefined,
      error: typeof turn.error === 'string' ? turn.error : undefined,
      errorDetail: turn.errorDetail ?? turn.error_detail,
      startTime: turn.startTime,
      endTime: turn.endTime,
      tokenUsage: rawTokenUsage
        ? {
            inputTokens: rawTokenUsage.inputTokens ?? rawTokenUsage.input_tokens,
            outputTokens: rawTokenUsage.outputTokens ?? rawTokenUsage.output_tokens,
            cachedTokens: rawTokenUsage.cachedTokens ?? rawTokenUsage.cached_tokens,
            totalTokens: rawTokenUsage.totalTokens ?? rawTokenUsage.total_tokens,
            timestamp: rawTokenUsage.timestamp,
          }
        : undefined,
      storageTurnIndex: turn.turnIndex,
      backendTurnIndex: turn.turnIndex,
    } as DialogTurn;
    if (!isLiveTurn) {
      options?.onPersistedTurn?.(converted);
    }
    return converted;
  });
  if (sanitizeStats.truncatedFields > 0) {
    recordFlowChatDiagnostic('persisted_tool_payload_sanitized', {
      turnCount: convertedTurns.length,
      truncatedFields: sanitizeStats.truncatedFields,
      strippedKB: Math.round(sanitizeStats.strippedBytes / 1024),
    }, { forceWarn: sanitizeStats.strippedBytes >= 512 * 1024 });
  }
  return convertedTurns;
}
