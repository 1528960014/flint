/**
 * Session-level task progress projection for the adaptive composer dock.
 *
 * One authoritative projection per session, derived from chat-flow tool events
 * plus turn/todo state. Everything here is a pure function of the FlowChatStore
 * session data, so the projection stays correct after refresh/replay: session
 * history persists `toolCall.input` for every tool item.
 *
 * Sources of truth by mode:
 * - `autopilot`: milestones replayed from `ConfigureAutopilotGoal` (full
 *   definition) + `UpdateAutopilotMilestone` (status transitions) tool calls.
 *   When a milestone ledger exists it is the ONLY progress source — stale
 *   `TodoWrite` snapshots must never keep showing a fake `0/7` beside it.
 * - `standard`/`plan`/`review`/`research`: the latest non-empty `TodoWrite`
 *   snapshot plus deterministic per-mode tool counters.
 * - `freehand`: nothing by default; a bare pulse for long tool chains.
 *
 * Every aggregate is memoized per turn object (WeakMap), so live streaming
 * chunks only re-aggregate the single active turn; history turns stay cached.
 */

import type { AnyFlowItem, DialogTurn, TodoItem } from '../types/flow-chat';

export type SessionTaskModeId =
  | 'standard'
  | 'plan'
  | 'research'
  | 'review'
  | 'autopilot'
  | 'freehand';

/**
 * Dock/todo item status. `cancelled` items never pollute the effective
 * denominator; `failed` marks items abandoned by an errored/finished turn.
 */
export type SessionTaskItemStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface SessionTaskMilestone {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'blocked';
  note?: string;
  evidence?: string;
}

export interface SessionTaskTodoItem {
  id: string;
  content: string;
  status: SessionTaskItemStatus;
}

export interface SessionTaskAutopilotView {
  goal?: string;
  planPath?: string;
  verificationMode?: string;
  milestones: SessionTaskMilestone[];
  doneCount: number;
  totalCount: number;
  /** At least one blocked milestone → dock switches to the attention state. */
  blocked: boolean;
}

export interface SessionTaskTodoView {
  items: SessionTaskTodoItem[];
  /** Denominator excluding `cancelled` items. */
  effectiveTotal: number;
  completed: number;
  inProgress: number;
}

export interface SessionTaskPlanView {
  stage: 'research' | 'weighing' | 'persisted';
  researchedFileCount: number;
  searchQueryCount: number;
  questionCount: number;
  /** `.flint/plans/<slug>.md` from the latest successful SavePlan. */
  savedPlanPath?: string;
  savedPlanTitle?: string;
}

export interface SessionTaskReviewView {
  inspectedFileCount: number;
  searchCallCount: number;
  findings: { p0: number; p1: number; p2: number };
  /** critical>0 → blocked, otherwise pass; null before any report lands. */
  verdict: 'pass' | 'blocked' | null;
  /** `.flint/reviews/<slug>.md` from SaveReviewVerdict when saved. */
  savedReportPath?: string;
}

export interface SessionTaskResearchView {
  sourceCount: number;
  subagentCount: number;
  /** Structured evidence cards recorded in ResearchNotebook or completed AgentWait scouts. */
  evidenceCardCount: number;
  /** Latest IterResearch rolling synthesis round. */
  draftRound: number;
  /** True once at least one counter-evidence check or contradicting card is recorded. */
  counterChecked: boolean;
  /** Exported `.flint/reports/<slug>.md` path when available. */
  savedReportPath?: string;
}

export interface SessionTaskHeartbeat {
  activeToolName?: string;
  runningBgJobCount: number;
  /** Elapsed ms of the in-flight turn; absent when the session is idle. */
  elapsedMs?: number;
  turnInProgress: boolean;
}

export interface SessionTaskProgress {
  mode: SessionTaskModeId;
  /** False → the dock renders nothing and takes zero space. */
  visible: boolean;
  autopilot: SessionTaskAutopilotView | null;
  todo: SessionTaskTodoView | null;
  plan: SessionTaskPlanView | null;
  review: SessionTaskReviewView | null;
  research: SessionTaskResearchView | null;
  heartbeat: SessionTaskHeartbeat;
  /** Lightweight run pulse (standard ≥3 steps; freehand ≥5 steps or bg jobs). */
  pulse: { active: boolean; stepCount: number };
}

export interface DeriveSessionTaskProgressInput {
  mode: SessionTaskModeId;
  /** Chronological turns of one session (FlowChatStore `session.dialogTurns`). */
  turns: DialogTurn[];
  runningBgJobCount: number;
  nowMs: number;
}

/** Canonical (suffix) tool name for both native and `mcp__server__tool` forms. */
export function sessionTaskBaseToolName(toolName: string): string {
  if (toolName.startsWith('mcp__')) {
    const delimiter = toolName.indexOf('__', 'mcp__'.length);
    if (delimiter > 0 && delimiter < toolName.length - 2) {
      return toolName.slice(delimiter + 2);
    }
  }
  return toolName;
}

const CONFIGURE_GOAL_TOOL = 'ConfigureAutopilotGoal';
const UPDATE_MILESTONE_TOOL = 'UpdateAutopilotMilestone';
const SAVE_PLAN_TOOL = 'SavePlan';
const SAVE_REVIEW_VERDICT_TOOL = 'SaveReviewVerdict';
const SUBMIT_CODE_REVIEW_TOOL = 'submit_code_review';
const RESEARCH_NOTEBOOK_TOOL = 'ResearchNotebook';

const READ_TOOLS = new Set(['Read', 'ReadPdf', 'InspectImage']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob', 'LS', 'Ls', 'FileStats', 'GitInspect']);
const PLAN_RESEARCH_TOOLS = new Set([
  'Read', 'ReadPdf', 'InspectImage', 'Grep', 'Glob', 'LS', 'Ls', 'FileStats', 'GitInspect', 'WebFetch', 'WebSearch',
]);
const RESEARCH_SOURCE_TOOLS = new Set(['WebFetch', 'WebSearch', 'ReadPdf', 'InspectImage']);

const ACTIVE_TOOL_STATUSES = new Set(['running', 'streaming', 'preparing', 'receiving', 'analyzing']);
const TURN_IN_PROGRESS_STATUSES = new Set(['pending', 'image_analyzing', 'processing', 'finishing', 'cancelling']);
const TURN_TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'error']);

/** Milestone/todo/plan/review events aggregated from one turn, in order. */
interface AutopilotGoalEvent {
  kind: 'goal';
  goal?: string;
  planPath?: string;
  verificationMode?: string;
  milestones: SessionTaskMilestone[];
}

interface AutopilotUpdateEvent {
  kind: 'update';
  id: string;
  status: SessionTaskMilestone['status'];
  note?: string;
  evidence?: string;
}

interface SavePlanEvent {
  slug: string;
  title?: string;
}

interface ReviewReportEvent {
  p0: number;
  p1: number;
  p2: number;
  verdict?: 'pass' | 'blocked';
  savedReportPath?: string;
}

interface TurnAggregate {
  autopilotEvents: Array<AutopilotGoalEvent | AutopilotUpdateEvent>;
  savePlanEvents: SavePlanEvent[];
  reviewReportEvents: ReviewReportEvent[];
  readFilePaths: Set<string>;
  searchCallCount: number;
  planResearchCallCount: number;
  planQuestionCount: number;
  researchSourceCount: number;
  researchSubagentCount: number;
  researchEvidenceCardCount: number;
  researchNotebookEvidenceTotal?: number;
  researchDraftRound: number;
  researchCounterChecked: boolean;
  researchSavedReportPath?: string;
  toolStepCount: number;
  runningToolNames: string[];
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function readFilePath(input: Record<string, unknown>): string | undefined {
  return readString(input.file_path)
    ?? readString(input.filePath)
    ?? readString(input.path)
    ?? readString(input.source);
}

function parseResultRecord(result: unknown): Record<string, unknown> | null {
  if (result == null) return null;
  let data: unknown = result;
  if (typeof result === 'string') {
    try {
      data = JSON.parse(result);
    } catch {
      return null;
    }
  }
  return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
}

function readMilestoneStatus(value: unknown): SessionTaskMilestone['status'] | undefined {
  switch (value) {
    case 'pending':
    case 'in_progress':
    case 'done':
    case 'blocked':
      return value;
    default:
      return undefined;
  }
}

/** Accept both camelCase (backend contract) and snake_case spellings. */
function readMilestonePatch(input: Record<string, unknown>): AutopilotUpdateEvent | null {
  const id = readString(input.id);
  const status = readMilestoneStatus(input.status);
  if (!id || !status) return null;
  return {
    kind: 'update',
    id,
    status,
    note: readString(input.note),
    evidence: readString(input.evidence),
  };
}

function readGoalEvent(
  input: Record<string, unknown>,
  resultObj?: Record<string, unknown> | null,
): AutopilotGoalEvent | null {
  const rawMilestones = Array.isArray(input.milestones) && input.milestones.length > 0
    ? input.milestones
    : Array.isArray(resultObj?.milestones)
      ? resultObj.milestones
      : null;
  if (!rawMilestones) return null;
  const milestones: SessionTaskMilestone[] = [];
  for (const raw of rawMilestones) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const id = readString(record.id);
    const title = readString(record.title);
    if (!id || !title) continue;
    milestones.push({
      id,
      title,
      status: readMilestoneStatus(record.status) ?? 'pending',
      note: readString(record.note),
      evidence: readString(record.evidence),
    });
  }
  if (milestones.length === 0) return null;
  return {
    kind: 'goal',
    goal: readString(input.goal) ?? readString(resultObj?.goal),
    planPath: readString(input.planPath) ?? readString(resultObj?.planPath),
    verificationMode: readString(input.verificationMode) ?? readString(resultObj?.verificationMode),
    milestones,
  };
}

function readReviewReport(
  toolItem: { toolResult?: { result?: unknown; success?: boolean } },
  input?: Record<string, unknown>,
): ReviewReportEvent | null {
  if (toolItem.toolResult && toolItem.toolResult.success === false) return null;
  const record = parseResultRecord(toolItem.toolResult?.result);
  if (record && typeof record.p0 === 'number') {
    const p0 = Number(record.p0) || 0;
    const p1 = Number(record.p1) || 0;
    const p2 = Number(record.p2) || 0;
    const rawVerdict = readString(record.verdict)?.toLowerCase();
    const verdict: 'pass' | 'blocked' = p0 > 0 || rawVerdict === 'blocked' ? 'blocked' : 'pass';
    return {
      p0,
      p1,
      p2,
      verdict,
      savedReportPath: readString(record.path),
    };
  }
  if (record && Array.isArray(record.issues)) {
    const event: ReviewReportEvent = { p0: 0, p1: 0, p2: 0, savedReportPath: readString(record.path) };
    for (const issue of record.issues) {
      if (!issue || typeof issue !== 'object') continue;
      const severity = (issue as Record<string, unknown>).severity;
      if (severity === 'critical' || severity === 'p0') event.p0 += 1;
      else if (severity === 'high' || severity === 'p1') event.p1 += 1;
      else if (severity === 'medium' || severity === 'p2') event.p2 += 1;
    }
    return event;
  }
  // Fallback while SaveReviewVerdict toolCall is still running or returned plain text
  if (input && Array.isArray(input.findings)) {
    const event: ReviewReportEvent = { p0: 0, p1: 0, p2: 0 };
    for (const f of input.findings) {
      if (!f || typeof f !== 'object') continue;
      const sev = readString((f as Record<string, unknown>).severity)?.toLowerCase();
      if (sev === 'p0' || sev === 'critical' || sev === 'blocker') event.p0 += 1;
      else if (sev === 'p1' || sev === 'high' || sev === 'major') event.p1 += 1;
      else if (sev === 'p2' || sev === 'medium' || sev === 'moderate') event.p2 += 1;
    }
    const slug = readString(input.slug);
    if (slug) event.savedReportPath = `.flint/reviews/${slug}.md`;
    const rawVerdict = readString(input.verdict)?.toLowerCase();
    event.verdict = event.p0 > 0 || rawVerdict === 'blocked' ? 'blocked' : 'pass';
    return event;
  }
  return null;
}

function isToolItem(item: AnyFlowItem): item is AnyFlowItem & {
  type: 'tool';
  toolName: string;
  toolCall?: { input?: unknown };
  toolResult?: { result?: unknown; success?: boolean };
  status: AnyFlowItem['status'];
} {
  return item.type === 'tool';
}

function aggregateTurn(turn: DialogTurn): TurnAggregate {
  const aggregate: TurnAggregate = {
    autopilotEvents: [],
    savePlanEvents: [],
    reviewReportEvents: [],
    readFilePaths: new Set(),
    searchCallCount: 0,
    planResearchCallCount: 0,
    planQuestionCount: 0,
    researchSourceCount: 0,
    researchSubagentCount: 0,
    researchEvidenceCardCount: 0,
    researchDraftRound: 0,
    researchCounterChecked: false,
    toolStepCount: 0,
    runningToolNames: [],
  };

  for (const round of turn.modelRounds ?? []) {
    const roundItems = round.attempts?.length
      ? round.attempts.flatMap((attempt) => attempt.items ?? [])
      : round.items ?? [];
    for (const item of roundItems) {
      if (!isToolItem(item)) continue;
      const toolName = sessionTaskBaseToolName(item.toolName);
      const input = (item.toolCall?.input ?? {}) as Record<string, unknown>;
      const succeeded = item.toolResult ? item.toolResult.success === true : undefined;

      aggregate.toolStepCount += 1;
      if (ACTIVE_TOOL_STATUSES.has(item.status)) {
        aggregate.runningToolNames.push(toolName);
      }

      if (toolName === CONFIGURE_GOAL_TOOL) {
        // Failed/rejected configure calls must not reset replayed state.
        if (succeeded !== false) {
          const goalEvent = readGoalEvent(input, parseResultRecord(item.toolResult?.result));
          if (goalEvent) aggregate.autopilotEvents.push(goalEvent);
        }
      } else if (toolName === UPDATE_MILESTONE_TOOL) {
        if (succeeded !== false) {
          const patch = readMilestonePatch(input);
          if (patch) aggregate.autopilotEvents.push(patch);
        }
      } else if (toolName === SAVE_PLAN_TOOL) {
        const slug = readString(input.slug);
        if (slug && succeeded !== false) {
          aggregate.savePlanEvents.push({ slug, title: readString(input.title) });
        }
      } else if (toolName === SAVE_REVIEW_VERDICT_TOOL || toolName === SUBMIT_CODE_REVIEW_TOOL) {
        const report = readReviewReport(item, toolName === SAVE_REVIEW_VERDICT_TOOL ? input : undefined);
        if (report) aggregate.reviewReportEvents.push(report);
      } else if (toolName === RESEARCH_NOTEBOOK_TOOL) {
        if (succeeded !== false) {
          const action = readString(input.action);
          const resultObj = parseResultRecord(item.toolResult?.result);
          if (action === 'add_evidence') {
            const total = typeof resultObj?.total === 'number'
              ? resultObj.total
              : Array.isArray(input.cards)
                ? input.cards.length
                : 0;
            if (total > 0) {
              aggregate.researchNotebookEvidenceTotal = Math.max(
                aggregate.researchNotebookEvidenceTotal ?? 0,
                total,
              );
            }
          } else if (action === 'fold_draft') {
            const iter = typeof resultObj?.iteration === 'number'
              ? resultObj.iteration
              : aggregate.researchDraftRound + 1;
            aggregate.researchDraftRound = Math.max(aggregate.researchDraftRound, iter);
            if (resultObj?.counterChecked === true
              || (Array.isArray(input.counter_evidence) && input.counter_evidence.length > 0)) {
              aggregate.researchCounterChecked = true;
            }
          } else if (action === 'export_report') {
            const rp = readString(resultObj?.reportPath)
              ?? (readString(input.filename) ? `.flint/reports/${readString(input.filename)}.md` : undefined);
            if (rp) aggregate.researchSavedReportPath = rp;
            if (resultObj?.counterChecked === true) aggregate.researchCounterChecked = true;
          }
        }
      } else if (toolName === 'AskUserQuestion') {
        aggregate.planQuestionCount += 1;
      } else if (toolName === 'AgentSpawn' || toolName === 'AgentFork') {
        aggregate.researchSubagentCount += 1;
      } else if (toolName === 'AgentWait') {
        if (succeeded === true) aggregate.researchEvidenceCardCount += 1;
      }

      if (READ_TOOLS.has(toolName)) {
        const filePath = readFilePath(input);
        if (filePath) aggregate.readFilePaths.add(filePath);
      }
      if (SEARCH_TOOLS.has(toolName)) {
        aggregate.searchCallCount += 1;
      }
      if (PLAN_RESEARCH_TOOLS.has(toolName)) {
        aggregate.planResearchCallCount += 1;
      }
      if (RESEARCH_SOURCE_TOOLS.has(toolName)) {
        aggregate.researchSourceCount += 1;
      }
    }
  }

  return aggregate;
}

const turnAggregateCache = new WeakMap<DialogTurn, TurnAggregate>();

function turnAggregate(turn: DialogTurn): TurnAggregate {
  let cached = turnAggregateCache.get(turn);
  if (!cached) {
    cached = aggregateTurn(turn);
    turnAggregateCache.set(turn, cached);
  }
  return cached;
}

/** Replay milestone events chronologically; the latest successful goal wins. */
export function replayAutopilotMilestones(
  events: Array<AutopilotGoalEvent | AutopilotUpdateEvent>,
): { goal?: string; planPath?: string; verificationMode?: string; milestones: SessionTaskMilestone[] } {
  let goal: string | undefined;
  let planPath: string | undefined;
  let verificationMode: string | undefined;
  let milestones: SessionTaskMilestone[] = [];
  for (const event of events) {
    if (event.kind === 'goal') {
      goal = event.goal ?? goal;
      planPath = event.planPath ?? planPath;
      verificationMode = event.verificationMode ?? verificationMode;
      milestones = event.milestones.map((milestone) => ({ ...milestone }));
    } else {
      const target = milestones.find((milestone) => milestone.id === event.id);
      if (target) {
        target.status = event.status;
        if (event.note !== undefined) target.note = event.note;
        if (event.evidence !== undefined) target.evidence = event.evidence;
      }
    }
  }
  return { goal, planPath, verificationMode, milestones };
}

function projectTodo(
  turn: DialogTurn | undefined,
): SessionTaskTodoView | null {
  const todos: TodoItem[] | undefined = turn?.todos;
  if (!todos || todos.length === 0 || !turn) return null;

  const terminal = TURN_TERMINAL_STATUSES.has(turn.status) ? turn.status : undefined;
  const items: SessionTaskTodoItem[] = todos.map((todo) => {
    if (terminal && todo.status === 'in_progress') {
      // Terminal-state sweep: never leave an item spinning after the turn ends.
      return {
        id: todo.id,
        content: todo.content,
        status: terminal === 'cancelled' ? 'cancelled' : 'failed',
      };
    }
    if (terminal === 'cancelled' && todo.status === 'pending') {
      return { id: todo.id, content: todo.content, status: 'cancelled' };
    }
    return {
      id: todo.id,
      content: todo.content,
      status: todo.status as SessionTaskItemStatus,
    };
  });

  const effective = items.filter((item) => item.status !== 'cancelled');
  return {
    items,
    effectiveTotal: effective.length,
    completed: effective.filter((item) => item.status === 'completed').length,
    inProgress: effective.filter((item) => item.status === 'in_progress').length,
  };
}

function projectPlan(aggregates: TurnAggregate[]): SessionTaskPlanView | null {
  let researchedFileCount = 0;
  let searchQueryCount = 0;
  let questionCount = 0;
  let planResearchCallCount = 0;
  let savedPlanPath: string | undefined;
  let savedPlanTitle: string | undefined;
  for (const aggregate of aggregates) {
    researchedFileCount += aggregate.readFilePaths.size;
    searchQueryCount += aggregate.searchCallCount;
    questionCount += aggregate.planQuestionCount;
    planResearchCallCount += aggregate.planResearchCallCount;
    const lastSave = aggregate.savePlanEvents[aggregate.savePlanEvents.length - 1];
    if (lastSave) {
      savedPlanPath = `.flint/plans/${lastSave.slug}.md`;
      savedPlanTitle = lastSave.title;
    }
  }
  if (planResearchCallCount === 0 && questionCount === 0 && !savedPlanPath) return null;

  const stage: SessionTaskPlanView['stage'] = savedPlanPath
    ? 'persisted'
    : questionCount > 0
      ? 'weighing'
      : 'research';
  return { stage, researchedFileCount, searchQueryCount, questionCount, savedPlanPath, savedPlanTitle };
}

function projectReview(aggregates: TurnAggregate[]): SessionTaskReviewView | null {
  let inspectedFileCount = 0;
  let searchCallCount = 0;
  const findings = { p0: 0, p1: 0, p2: 0 };
  let verdict: SessionTaskReviewView['verdict'] = null;
  let savedReportPath: string | undefined;
  for (const aggregate of aggregates) {
    inspectedFileCount += aggregate.readFilePaths.size;
    searchCallCount += aggregate.searchCallCount;
    for (const report of aggregate.reviewReportEvents) {
      findings.p0 += report.p0;
      findings.p1 += report.p1;
      findings.p2 += report.p2;
      // The latest successful report carries the verdict.
      verdict = report.verdict ?? (report.p0 > 0 ? 'blocked' : 'pass');
      if (report.savedReportPath) savedReportPath = report.savedReportPath;
    }
  }
  if (inspectedFileCount === 0 && searchCallCount === 0 && verdict === null) return null;
  return { inspectedFileCount, searchCallCount, findings, verdict, savedReportPath };
}

function projectResearch(aggregates: TurnAggregate[]): SessionTaskResearchView | null {
  let sourceCount = 0;
  let subagentCount = 0;
  let waitEvidenceCount = 0;
  let notebookEvidenceMax = 0;
  let draftRound = 0;
  let counterChecked = false;
  let savedReportPath: string | undefined;
  for (const aggregate of aggregates) {
    sourceCount += aggregate.researchSourceCount;
    subagentCount += aggregate.researchSubagentCount;
    waitEvidenceCount += aggregate.researchEvidenceCardCount;
    if (aggregate.researchNotebookEvidenceTotal !== undefined) {
      notebookEvidenceMax = Math.max(notebookEvidenceMax, aggregate.researchNotebookEvidenceTotal);
    }
    draftRound = Math.max(draftRound, aggregate.researchDraftRound);
    if (aggregate.researchCounterChecked) counterChecked = true;
    if (aggregate.researchSavedReportPath) savedReportPath = aggregate.researchSavedReportPath;
  }
  const evidenceCardCount = Math.max(notebookEvidenceMax, waitEvidenceCount);
  if (
    sourceCount === 0
    && subagentCount === 0
    && evidenceCardCount === 0
    && draftRound === 0
    && !savedReportPath
  ) {
    return null;
  }
  return {
    sourceCount,
    subagentCount,
    evidenceCardCount,
    draftRound,
    counterChecked,
    savedReportPath,
  };
}

/**
 * Derive the session-level progress projection. Cheap for streaming: each turn
 * aggregate is memoized on the turn object identity.
 */
export function deriveSessionTaskProgress(
  input: DeriveSessionTaskProgressInput,
): SessionTaskProgress {
  const { mode, turns, runningBgJobCount, nowMs } = input;

  let stepCount = 0;
  let activeToolName: string | undefined;
  const aggregates: TurnAggregate[] = [];
  for (const turn of turns) {
    const aggregate = turnAggregate(turn);
    aggregates.push(aggregate);
    stepCount += aggregate.toolStepCount;
    if (aggregate.runningToolNames.length > 0) {
      activeToolName = aggregate.runningToolNames[aggregate.runningToolNames.length - 1];
    }
  }

  const latestTurn = turns[turns.length - 1];
  const turnInProgress = latestTurn !== undefined && TURN_IN_PROGRESS_STATUSES.has(latestTurn.status);
  const latestTodoTurn = [...turns].reverse().find((turn) => turn.todos && turn.todos.length > 0);
  const todo = mode === 'autopilot' ? null : projectTodo(latestTodoTurn);

  // Autopilot dual-track dedup: with a milestone ledger present, TodoWrite
  // snapshots are demoted and the ledger is the only progress source.
  const autopilotEvents = mode === 'autopilot'
    ? aggregates.flatMap((aggregate) => aggregate.autopilotEvents)
    : [];
  const replayed = replayAutopilotMilestones(autopilotEvents);
  const hasMilestones = replayed.milestones.length > 0;
  const autopilot: SessionTaskAutopilotView | null = mode === 'autopilot' && hasMilestones
    ? {
      goal: replayed.goal,
      planPath: replayed.planPath,
      verificationMode: replayed.verificationMode,
      milestones: replayed.milestones,
      doneCount: replayed.milestones.filter((milestone) => milestone.status === 'done').length,
      totalCount: replayed.milestones.length,
      blocked: replayed.milestones.some((milestone) => milestone.status === 'blocked'),
    }
    : null;

  const plan = mode === 'plan' ? projectPlan(aggregates) : null;
  const review = mode === 'review' ? projectReview(aggregates) : null;
  const research = mode === 'research' ? projectResearch(aggregates) : null;

  const heartbeat: SessionTaskHeartbeat = {
    activeToolName,
    runningBgJobCount,
    elapsedMs: turnInProgress && latestTurn ? Math.max(0, nowMs - latestTurn.startTime) : undefined,
    turnInProgress,
  };

  const pulseThreshold = mode === 'freehand' ? 5 : 3;
  const pulseActive = turnInProgress
    && (stepCount >= pulseThreshold
      || (mode === 'freehand' && runningBgJobCount > 0));

  const visible = (() => {
    switch (mode) {
      case 'autopilot':
        return autopilot !== null || turnInProgress;
      case 'standard':
        return todo !== null || (turnInProgress && stepCount >= 3);
      case 'plan':
        return todo !== null || plan !== null;
      case 'review':
      case 'research':
        return todo !== null || review !== null || research !== null;
      case 'freehand':
        return turnInProgress && (stepCount >= 5 || runningBgJobCount > 0);
      default:
        return false;
    }
  })();

  return {
    mode,
    visible,
    autopilot,
    todo,
    plan,
    review,
    research,
    heartbeat,
    pulse: { active: pulseActive, stepCount },
  };
}
