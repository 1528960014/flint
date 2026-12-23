import type {
  FlowChatState,
  FlowItem,
  FlowTextItem,
  FlowToolItem,
  Session,
} from '../types/flow-chat';
import { getEffectiveToolName, projectEffectiveToolItem } from './toolInvocationIdentity';
import { sessionLineageLifecycleForSession, type SessionLineageLifecycle } from './sessionLineage';

export interface SubagentCardTelemetry {
  stepCount: number;
  searchCount: number;
  readCount: number;
  editCount: number;
  liveActivity: string;
  resultSnippet: string;
  finalMarkdown: string;
  errorSummary: string;
  startedAtMs: number | null;
  endedAtMs: number | null;
}

export interface SubagentSiblingEntry {
  sessionId: string;
  parentToolCallId?: string;
  title: string;
  subagentType?: string;
  agentType?: string;
  lifecycle: SessionLineageLifecycle;
}

export interface SubagentSiblingBatch {
  batchKey: string;
  siblings: SubagentSiblingEntry[];
}

export const EMPTY_SUBAGENT_TELEMETRY: SubagentCardTelemetry = {
  stepCount: 0,
  searchCount: 0,
  readCount: 0,
  editCount: 0,
  liveActivity: '',
  resultSnippet: '',
  finalMarkdown: '',
  errorSummary: '',
  startedAtMs: null,
  endedAtMs: null,
};

const SEARCH_TOOLS = new Set([
  'WebSearch',
  'Grep',
  'Glob',
  'memory_search',
  'search_web',
]);

const READ_TOOLS = new Set([
  'Read',
  'LS',
  'WebFetch',
  'ReadPdf',
  'InspectImage',
  'view_image',
]);

const EDIT_TOOLS = new Set([
  'Write',
  'Edit',
  'Delete',
]);

const IGNORED_PROTOCOL_TOOLS = new Set([
  'GetToolSpec',
  'CallDeferredTool',
  'ListModels',
]);

function readNonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function basename(filePath: string): string {
  const parts = filePath.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || filePath;
}

function stripMarkdownToPlainText(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Extracts a concise, human-readable single-line task title from description/prompt.
 */
export function extractSubagentTaskTitle(
  description?: string,
  fallbackPrompt?: string,
  maxChars = 72,
): string {
  const source = readNonEmptyString(description) || readNonEmptyString(fallbackPrompt);
  if (!source || source === 'Not provided') {
    return '';
  }

  const firstLine = source
    .split(/\r?\n/)
    .map((line) => stripMarkdownToPlainText(line))
    .find((line) => line.length > 0) ?? '';

  if (!firstLine) {
    return '';
  }

  // Stop at the first strong sentence boundary if the first line is a paragraph.
  const sentenceMatch = firstLine.match(/^(.{8,72}?)(?:[。！？；]|[!?](?:\s|$))/);
  const candidate = sentenceMatch ? sentenceMatch[1].trim() : firstLine;
  return truncateText(candidate, maxChars);
}

/**
 * Compacts verbose provider model IDs into crisp badges that never degrade into "gp...".
 */
export function formatCompactModelName(rawModel?: string): string {
  const trimmed = readNonEmptyString(rawModel);
  if (!trimmed) {
    return '';
  }

  // Strip provider prefix like "openai/", "anthropic/", "google/", "models/".
  const slashIndex = trimmed.lastIndexOf('/');
  let name = slashIndex >= 0 && slashIndex < trimmed.length - 1
    ? trimmed.slice(slashIndex + 1)
    : trimmed;

  // Strip noisy trailing build/date tags like "-20250929", "-preview", "-latest".
  name = name
    .replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/i, '')
    .replace(/-(?:preview|latest)$/i, '');

  return name.trim() || trimmed;
}

/**
 * Formats a concise human-readable ticker string for a single tool invocation inside a subagent.
 */
export function describeSubagentToolActivity(
  item: FlowToolItem,
  t?: (key: string, options?: Record<string, unknown>) => string,
): string {
  const effective = projectEffectiveToolItem(item);
  const name = getEffectiveToolName(effective);
  const input = readRecord(effective.partialParams ?? effective.toolCall?.input);
  const label = (key: string, fallback: string) => {
    if (!t) return fallback;
    const translated = t(key, { defaultValue: fallback });
    return translated && translated !== key ? translated : fallback;
  };

  switch (name) {
    case 'WebSearch':
    case 'search_web': {
      const query = readNonEmptyString(input.search_term) || readNonEmptyString(input.query);
      const verb = label('turnCheckpoint.dealStrip.activitySearching', 'Searching');
      return query ? `${verb}: ${truncateText(query, 44)}` : verb;
    }
    case 'Grep': {
      const pattern = readNonEmptyString(input.pattern) || readNonEmptyString(input.query);
      const verb = label('turnCheckpoint.dealStrip.activitySearching', 'Searching');
      return pattern ? `${verb}: ${truncateText(pattern, 44)}` : verb;
    }
    case 'Glob': {
      const pattern = readNonEmptyString(input.glob_pattern) || readNonEmptyString(input.pattern);
      const verb = label('turnCheckpoint.dealStrip.activityFindingFiles', 'Finding files');
      return pattern ? `${verb}: ${truncateText(pattern, 44)}` : verb;
    }
    case 'Read':
    case 'ReadPdf': {
      const filePath = readNonEmptyString(input.file_path)
        || readNonEmptyString(input.target_file)
        || readNonEmptyString(input.path);
      const verb = label('turnCheckpoint.dealStrip.activityReading', 'Reading');
      return filePath ? `${verb} ${truncateText(basename(filePath), 38)}` : verb;
    }
    case 'LS': {
      const dir = readNonEmptyString(input.path) || readNonEmptyString(input.directory);
      const verb = label('turnCheckpoint.dealStrip.activityBrowsing', 'Browsing');
      return dir ? `${verb} ${truncateText(basename(dir), 38)}` : verb;
    }
    case 'WebFetch': {
      const url = readNonEmptyString(input.url);
      let host = url;
      try {
        host = new URL(url).hostname;
      } catch {
        // Ignore partial URLs while streaming
      }
      const verb = label('turnCheckpoint.dealStrip.activityFetching', 'Reading page');
      return host ? `${verb} ${truncateText(host, 38)}` : verb;
    }
    case 'InspectImage':
    case 'view_image': {
      const path = readNonEmptyString(input.path) || readNonEmptyString(input.image_path);
      const verb = label('turnCheckpoint.dealStrip.activityInspectingImage', 'Inspecting image');
      return path ? `${verb} ${truncateText(basename(path), 36)}` : verb;
    }
    case 'memory_search': {
      const query = readNonEmptyString(input.query);
      const verb = label('turnCheckpoint.dealStrip.activitySearchingMemory', 'Searching memory');
      return query ? `${verb}: ${truncateText(query, 40)}` : verb;
    }
    case 'ResearchNotebook': {
      return label('turnCheckpoint.dealStrip.activityWritingNotes', 'Updating research notebook');
    }
    case 'Edit':
    case 'Write': {
      const filePath = readNonEmptyString(input.file_path) || readNonEmptyString(input.path);
      const verb = label('turnCheckpoint.dealStrip.activityEditing', 'Editing');
      return filePath ? `${verb} ${truncateText(basename(filePath), 38)}` : verb;
    }
    case 'ExecCommand':
    case 'Bash': {
      const cmd = readNonEmptyString(input.command) || readNonEmptyString(input.cmd);
      const verb = label('turnCheckpoint.dealStrip.activityRunningCommand', 'Running');
      return cmd ? `${verb}: ${truncateText(cmd, 42)}` : verb;
    }
    default: {
      if (IGNORED_PROTOCOL_TOOLS.has(name)) {
        return '';
      }
      return name ? truncateText(name, 40) : '';
    }
  }
}

function extractResultTextFromToolResult(toolItem?: FlowToolItem): string {
  const result = toolItem?.toolResult?.result;
  if (typeof result === 'string') {
    return result.trim();
  }
  const record = readRecord(result);
  for (const key of ['summary', 'result', 'content', 'output', 'text', 'message']) {
    const val = readNonEmptyString(record[key]);
    if (val) {
      return val;
    }
  }
  return '';
}

/**
 * Derives rich Scheme-A telemetry, live activity ticker, and completion snippet
 * from a linked subagent session (with graceful fallback to the parent tool item).
 */
export function deriveSubagentCardTelemetry(
  session: Session | undefined,
  toolItem?: FlowToolItem,
  t?: (key: string, options?: Record<string, unknown>) => string,
): SubagentCardTelemetry {
  let stepCount = 0;
  let searchCount = 0;
  let readCount = 0;
  let editCount = 0;
  let lastActiveTool: FlowToolItem | undefined;
  let lastAnyTool: FlowToolItem | undefined;
  let lastThinkingActive = false;
  let finalMarkdown = '';
  let errorSummary = '';
  let startedAtMs: number | null = null;
  let endedAtMs: number | null = null;

  const turns = session?.dialogTurns ?? [];
  if (turns.length > 0) {
    const firstTurn = turns[0];
    const lastTurn = turns[turns.length - 1];
    startedAtMs = firstTurn.startTime ?? session?.createdAt ?? null;
    endedAtMs = lastTurn.endTime ?? null;
    if (lastTurn.error) {
      errorSummary = lastTurn.error.trim();
    }

    for (const turn of turns) {
      for (const round of turn.modelRounds) {
        for (const item of round.items) {
          if (item.type === 'tool') {
            const tool = item as FlowToolItem;
            const effectiveName = getEffectiveToolName(tool);
            if (!IGNORED_PROTOCOL_TOOLS.has(effectiveName)) {
              stepCount += 1;
              if (SEARCH_TOOLS.has(effectiveName)) searchCount += 1;
              else if (READ_TOOLS.has(effectiveName)) readCount += 1;
              else if (EDIT_TOOLS.has(effectiveName)) editCount += 1;
              lastAnyTool = tool;
              if (['preparing', 'streaming', 'running', 'waiting', 'pending_confirmation'].includes(tool.status)) {
                lastActiveTool = tool;
              }
            }
          } else if (item.type === 'text') {
            const textItem = item as FlowTextItem;
            if (typeof textItem.content === 'string' && textItem.content.trim()) {
              finalMarkdown = textItem.content.trim();
            }
          } else if (item.type === 'thinking') {
            if (item.isStreaming || item.status === 'streaming' || item.status === 'running') {
              lastThinkingActive = true;
            }
          }
        }
      }
    }
  }

  if (!startedAtMs && typeof toolItem?.startTime === 'number') {
    startedAtMs = toolItem.startTime;
  }
  if (!endedAtMs && typeof toolItem?.endTime === 'number') {
    endedAtMs = toolItem.endTime;
  }
  if (!finalMarkdown) {
    finalMarkdown = extractResultTextFromToolResult(toolItem);
  }
  if (!errorSummary && toolItem?.toolResult?.error) {
    errorSummary = toolItem.toolResult.error.trim();
  }

  let liveActivity = '';
  const tickerTool = lastActiveTool ?? lastAnyTool;
  if (tickerTool) {
    liveActivity = describeSubagentToolActivity(tickerTool, t);
  } else if (lastThinkingActive) {
    const thinkingFallback = 'Thinking…';
    const translated = t?.('turnCheckpoint.dealStrip.activityThinking', { defaultValue: thinkingFallback });
    liveActivity = translated && translated !== 'turnCheckpoint.dealStrip.activityThinking'
      ? translated
      : thinkingFallback;
  }

  const resultSnippet = finalMarkdown
    ? truncateText(stripMarkdownToPlainText(finalMarkdown), 140)
    : '';

  return {
    stepCount,
    searchCount,
    readCount,
    editCount,
    liveActivity,
    resultSnippet,
    finalMarkdown,
    errorSummary: errorSummary ? truncateText(errorSummary, 140) : '',
    startedAtMs,
    endedAtMs,
  };
}

export function areSubagentTelemetryEqual(
  a: SubagentCardTelemetry,
  b: SubagentCardTelemetry,
): boolean {
  return (
    a.stepCount === b.stepCount
    && a.searchCount === b.searchCount
    && a.readCount === b.readCount
    && a.editCount === b.editCount
    && a.liveActivity === b.liveActivity
    && a.resultSnippet === b.resultSnippet
    && a.finalMarkdown === b.finalMarkdown
    && a.errorSummary === b.errorSummary
    && a.startedAtMs === b.startedAtMs
    && a.endedAtMs === b.endedAtMs
  );
}

/**
 * Extracts the dispatch prompt & description for a child subagent session
 * by locating its originating tool call inside the parent session.
 */
export function findSubagentDispatchContext(
  parentSession: Session | undefined,
  childSession: Session | undefined,
): { title: string; prompt: string; turnId?: string } {
  if (!parentSession || !childSession) {
    return {
      title: childSession?.title?.trim() || '',
      prompt: '',
    };
  }

  const targetSessionId = childSession.sessionId;
  const targetToolCallId = childSession.parentToolCallId;
  const parentTurns = Array.isArray(parentSession.dialogTurns) ? parentSession.dialogTurns : [];

  for (const turn of parentTurns) {
    for (const round of turn.modelRounds ?? []) {
      for (const item of round.items) {
        if (item.type !== 'tool') continue;
        const tool = projectEffectiveToolItem(item as FlowToolItem);
        const input = readRecord(tool.partialParams ?? tool.toolCall?.input);
        const result = readRecord(tool.toolResult?.result);
        const matchesToolId = Boolean(
          targetToolCallId && (tool.id === targetToolCallId || tool.toolCall?.id === targetToolCallId),
        );
        const matchesSession = Boolean(
          tool.subagentSessionId === targetSessionId
          || result.child_session_id === targetSessionId
          || result.session_id === targetSessionId
          || input.session_id === targetSessionId,
        );
        if (!matchesToolId && !matchesSession) continue;

        const desc = readNonEmptyString(input.description) || readNonEmptyString(input.title);
        const prompt = readNonEmptyString(input.prompt)
          || readNonEmptyString(input.message)
          || readNonEmptyString(input.input);
        return {
          title: extractSubagentTaskTitle(desc, prompt) || childSession.title?.trim() || '',
          prompt: prompt || desc,
          turnId: turn.id,
        };
      }
    }
  }

  return {
    title: childSession.title?.trim() || '',
    prompt: '',
  };
}

function isLaunchToolItem(item: FlowItem): item is FlowToolItem {
  if (item.type !== 'tool') return false;
  const tool = projectEffectiveToolItem(item as FlowToolItem);
  if (tool.toolName === 'AgentSpawn' || tool.toolName === 'AgentFork') return true;
  if (tool.toolName !== 'Task' && tool.toolName !== 'LaunchReviewAgent') return false;
  const input = readRecord(tool.partialParams ?? tool.toolCall?.input);
  const action = readNonEmptyString(input.action).toLowerCase();
  return action !== 'send_input' && action !== 'cancel';
}

/**
 * Finds all sibling subagent sessions launched in the same parent turn as `currentChildSessionId`.
 * Returns a stable `batchKey` so all siblings share one Unified Subagent Inspector tab.
 */
export function findSiblingSubagentBatch(
  state: FlowChatState,
  parentSessionId: string | undefined,
  currentChildSessionId: string | undefined,
): SubagentSiblingBatch | null {
  if (!parentSessionId || !currentChildSessionId) {
    return null;
  }

  const parentSession = state.sessions.get(parentSessionId);
  const currentChild = state.sessions.get(currentChildSessionId);
  if (!parentSession) {
    return null;
  }

  const sessionsByParentToolId = new Map<string, Session>();
  for (const session of state.sessions.values()) {
    if (session.parentSessionId !== parentSessionId) continue;
    if (session.sessionKind && session.sessionKind !== 'subagent') continue;
    if (session.parentToolCallId) {
      sessionsByParentToolId.set(session.parentToolCallId, session);
    }
  }

  // Locate the parent turn containing the current child's launch tool call.
  const parentTurns = Array.isArray(parentSession.dialogTurns) ? parentSession.dialogTurns : [];
  for (const turn of parentTurns) {
    const turnSiblings: SubagentSiblingEntry[] = [];
    const seenSessionIds = new Set<string>();
    let containsCurrent = false;

    for (const round of turn.modelRounds ?? []) {
      for (const item of round.items) {
        if (!isLaunchToolItem(item)) continue;
        const tool = projectEffectiveToolItem(item);
        const input = readRecord(tool.partialParams ?? tool.toolCall?.input);
        const result = readRecord(tool.toolResult?.result);
        const childSession =
          (tool.subagentSessionId ? state.sessions.get(tool.subagentSessionId) : undefined)
          ?? (typeof result.child_session_id === 'string' ? state.sessions.get(result.child_session_id) : undefined)
          ?? (typeof result.session_id === 'string' ? state.sessions.get(result.session_id) : undefined)
          ?? (tool.toolCall?.id ? sessionsByParentToolId.get(tool.toolCall.id) : undefined)
          ?? sessionsByParentToolId.get(tool.id);

        const resolvedId = childSession?.sessionId
          || tool.subagentSessionId
          || readNonEmptyString(result.child_session_id)
          || readNonEmptyString(result.session_id);
        if (!resolvedId || seenSessionIds.has(resolvedId)) continue;
        seenSessionIds.add(resolvedId);

        if (resolvedId === currentChildSessionId) {
          containsCurrent = true;
        }

        const desc = readNonEmptyString(input.description) || readNonEmptyString(input.title);
        const prompt = readNonEmptyString(input.prompt) || readNonEmptyString(input.message);
        const subagentType = childSession?.subagentType
          || readNonEmptyString(input.subagent_type)
          || readNonEmptyString(input.agent)
          || readNonEmptyString(input.agent_type)
          || undefined;
        const agentType = childSession?.mode || childSession?.config?.agentType || subagentType;
        const title = extractSubagentTaskTitle(desc, prompt, 42)
          || childSession?.title?.trim()
          || subagentType
          || agentType
          || resolvedId;

        turnSiblings.push({
          sessionId: resolvedId,
          parentToolCallId: tool.toolCall?.id || tool.id,
          title,
          subagentType,
          agentType,
          lifecycle: childSession ? sessionLineageLifecycleForSession(childSession) : 'idle',
        });
      }
    }

    if (containsCurrent) {
      return {
        batchKey: `subagent-batch-${parentSessionId}-${turn.id}`,
        siblings: turnSiblings,
      };
    }
  }

  // Fallback: collect direct child subagent sessions attached to the same parent.
  if (currentChild) {
    const fallbackSiblings: SubagentSiblingEntry[] = [];
    for (const session of state.sessions.values()) {
      if (session.parentSessionId !== parentSessionId) continue;
      if (session.sessionKind !== 'subagent') continue;
      fallbackSiblings.push({
        sessionId: session.sessionId,
        parentToolCallId: session.parentToolCallId,
        title: session.title?.trim() || session.subagentType || session.mode || session.sessionId,
        subagentType: session.subagentType,
        agentType: session.mode || session.config?.agentType,
        lifecycle: sessionLineageLifecycleForSession(session),
      });
    }
    if (fallbackSiblings.length > 0) {
      return {
        batchKey: `subagent-batch-${parentSessionId}`,
        siblings: fallbackSiblings,
      };
    }
  }

  return null;
}

/**
 * Formats live or settled duration in crisp tabular-nums format.
 */
export function formatSubagentDuration(durationMs: number, isLive: boolean): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return '';
  }
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  if (isLive) {
    if (totalSeconds >= 3600) {
      const hours = Math.floor(totalSeconds / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      return `${hours}h ${minutes}m`;
    }
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes > 0) {
      return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    return `${Math.max(1, totalSeconds)}s`;
  }
  if (durationMs >= 60_000) {
    const minutes = Math.floor(durationMs / 60_000);
    const seconds = Math.round((durationMs % 60_000) / 1000);
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${Math.max(1, Math.round(durationMs / 1000))}s`;
}
