// Host controller for Spark PPT Live v2.
// Preserves full topic session isolation, history restoration, 5-image imageContexts,
// Hi bubble claimComposer sync, progressive file reading, and mixed native PPTX export.

import { translate as t } from '../i18n.js';
import { installOpenBitFunBackendAdapter, PPT_DESIGN_SKILL_KEY } from '../openbitfun-backend-adapter.js';
import {
  createDeckImageReader,
  createDeckProjectSeed,
  persistDeckProjectSeed,
  readDeckProjectContract,
  readDeckProjectOutline,
  readDeckSlideFile,
} from '../deck-project-contract.js';
import { exportDeckProjectPptx } from '../export-deck-browser.js';
import { exportEditablePptx, exportPdfFromBase64Pages, exportPngZipFromPages } from '../export-deck-host.js';
import { downloadBase64File, downloadHtmlDeck } from '../export-html.js';
import { prepareEditableSlides } from '../export-slide-browser.js';
import { createEmptyDeck, createEmptyGeneration, selectOrderedSlides, useDeckStore } from './store';
import type { DeckSnapshot, ExportFormat, HistoryItem, ImageContextItem, SlideNode } from './types';

type BackendRunRef = { sessionId: string; turnId: string };

let deckEpoch = 0;
let deckSessionInitialization: Promise<string | null> | null = null;
let topicChangeInFlight = false;
let promptSubmitGuard = false;
let backendRunInFlight = false;
let backendRuns: BackendRunRef[] = [];
let backendListenerInstalled = false;
let chatHookInstalled = false;
let pollTimer: number | null = null;
let pollInFlight = false;
let activeAttemptCleanup: (() => void) | null = null;

export function stopAllDeckPolling(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  pollInFlight = false;
}

function runtime(): Record<string, any> {
  return typeof window !== 'undefined' ? (window as any).app || {} : {};
}

function newDeckProject() {
  const runId = `project-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return { workspaceSubdir: `decks/${runId}`, runId };
}

function currentDeckProject() {
  const session = useDeckStore.getState().deck.agentSession;
  if (!session?.workspaceSubdir) return null;
  return {
    workspaceSubdir: session.workspaceSubdir,
    runId: session.runId || 'restored',
  };
}

function deckProjectDir(workspaceSubdir?: string): string {
  const host = runtime();
  const base = String(host.appDataDir || '').replace(/\/+$/, '');
  const sub = String(workspaceSubdir || '').replace(/^\/+/, '');
  return base && sub ? `${base}/${sub}` : sub;
}

export function pushAgentStreamEntry(role: 'status' | 'tool' | 'text' | 'error', title: string, detail?: string): void {
  useDeckStore.getState().pushStreamEntry({ role, title, detail });
}

async function clearFocusedDeckAgentSession(): Promise<void> {
  const chat = runtime().chat;
  if (!chat?.clearSession) return;
  try {
    await chat.clearSession();
  } catch {
    // Ignore transient host clear errors during topic reset.
  }
}

function isUnresolvableSessionError(error: unknown): boolean {
  const message = String((error as any)?.message || error || '');
  return /unknown\s+(?:spark|miniapp\s+agent)\s+session|unknown\s+session\s+for\s+this\s+spark|invalid\s+spark\s+session|workspace\s+mismatch/i.test(
    message,
  );
}

export async function ensureDeckAgentSession(): Promise<string | null> {
  const host = runtime();
  if (!host.backend?.ensureSession) return null;
  if (deckSessionInitialization) return deckSessionInitialization;

  const epoch = deckEpoch;
  const store = useDeckStore.getState();
  const existingSessionId = store.deck.agentSession.id || undefined;
  const project = currentDeckProject() || newDeckProject();

  const initPromise = (async () => {
    try {
      let activeProject = project;
      let result: any;
      let reboundFresh = false;
      try {
        result = await host.backend.ensureSession({
          sessionId: existingSessionId,
          appDataWorkspace: activeProject.workspaceSubdir,
        });
      } catch (firstError) {
        if (epoch !== deckEpoch) return null;
        if (!existingSessionId || !isUnresolvableSessionError(firstError)) {
          throw firstError;
        }
        // Historical session pointer came from an earlier runtime/device or was
        // purged on the host. Keep the saved deck and slides intact, and bind a
        // fresh valid Spark session to the same project workspace.
        if (/workspace\s+mismatch/i.test(String((firstError as any)?.message || firstError || ''))) {
          activeProject = newDeckProject();
        }
        host.log?.warn?.('PPT Live stale agent session rebound', {
          staleSessionId: existingSessionId,
          error: String(firstError),
        });
        result = await host.backend.ensureSession({
          sessionId: undefined,
          appDataWorkspace: activeProject.workspaceSubdir,
        });
        reboundFresh = true;
      }
      if (epoch !== deckEpoch) return null;
      const nextSessionId = String(result?.sessionId || '');
      if (!nextSessionId) {
        throw new Error('Missing sessionId from ensureSession');
      }
      if (!reboundFresh) {
        if (existingSessionId && result?.created && nextSessionId !== existingSessionId) {
          // Never silently replace a saved topic's historical session pointer!
          throw new Error('Historical session was unexpectedly replaced');
        }
      }
      useDeckStore.getState().setAgentSession({
        id: nextSessionId,
        workspaceSubdir: activeProject.workspaceSubdir,
        runId: activeProject.runId,
        skillKey: PPT_DESIGN_SKILL_KEY,
      });
      if (reboundFresh) {
        void useDeckStore.getState().persistNow('session-rebind', true);
      }
      await host.chat?.focusSession?.(nextSessionId);
      return nextSessionId;
    } catch (error) {
      if (epoch === deckEpoch) {
        useDeckStore.getState().setStatusMessage(t('topicSessionFailed'));
        useDeckStore.getState().showToast(t('topicSessionFailed'), 'warn');
        host.log?.error?.('PPT Live session bind failed', { error: String(error) });
      }
      throw error;
    } finally {
      if (deckSessionInitialization === initPromise) {
        deckSessionInitialization = null;
      }
    }
  })();

  deckSessionInitialization = initPromise;
  return initPromise;
}

export async function cancelTrackedBackendRuns(): Promise<void> {
  const host = runtime();
  const active = [...backendRuns];
  backendRuns = [];
  stopAllDeckPolling();
  if (activeAttemptCleanup) {
    const cleanup = activeAttemptCleanup;
    activeAttemptCleanup = null;
    cleanup();
  }
  for (const run of active) {
    try {
      await host.backend?.cancel?.(run.sessionId, run.turnId);
    } catch {
      // Ignore cancel errors on already-finished turns.
    }
  }
  useDeckStore.getState().setBusy(false);
  useDeckStore.getState().setGeneration({ active: false, current: 'cancelled', message: '已停止生成' });
}

export async function newDeck(): Promise<void> {
  if (topicChangeInFlight) return;
  topicChangeInFlight = true;
  try {
    const store = useDeckStore.getState();
    await store.persistNow('topic-switch', true);
    deckEpoch += 1;
    deckSessionInitialization = null;
    await cancelTrackedBackendRuns();
    await clearFocusedDeckAgentSession();

    const fresh = createEmptyDeck('未命名演示文稿');
    store.replaceDeck(fresh, { pushHistory: false, selectFirst: true });
    store.setViewMode('canvas');
    store.setHistoryOpen(false);
    store.setGeneration(createEmptyGeneration());
    store.setStatusMessage('已新建主题');
    await ensureDeckAgentSession().catch(() => null);
  } finally {
    topicChangeInFlight = false;
  }
}

export async function restoreHistoryItem(item: HistoryItem): Promise<void> {
  if (topicChangeInFlight) return;
  topicChangeInFlight = true;
  try {
    await useDeckStore.getState().persistNow('topic-switch', true);
    deckEpoch += 1;
    deckSessionInitialization = null;
    await cancelTrackedBackendRuns();
    await clearFocusedDeckAgentSession();

    useDeckStore.getState().replaceDeck(item.snapshot, { pushHistory: false, selectFirst: true });
    useDeckStore.getState().setHistoryOpen(false);
    useDeckStore.getState().setStatusMessage(`已恢复「${item.title}」`);
    useDeckStore.getState().showToast(`已恢复历史稿件：${item.title}`, 'info');
    if (item.snapshot.agentSession?.id) {
      await ensureDeckAgentSession().catch(() => null);
    }
  } finally {
    topicChangeInFlight = false;
  }
}

export function deleteHistoryItem(id: string): void {
  const store = useDeckStore.getState();
  store.setHistoryItems(store.historyItems.filter((item) => item.id !== id));
}

function createProjectReader(workspaceSubdir: string) {
  const host = runtime();
  const rootDir = deckProjectDir(workspaceSubdir);
  return async (relPath: string): Promise<string> => {
    if (!host.fs?.readFile) throw new Error('Host fs.readFile unavailable');
    const clean = String(relPath || '').replace(/^\/+/, '');
    const full = rootDir ? `${rootDir}/${clean}` : clean;
    const content = await host.fs.readFile(full);
    return typeof content === 'string' ? content : String(content ?? '');
  };
}

export async function tryReadDeckSlideFile(
  readFile: (path: string) => Promise<string>,
  slideId: string,
): Promise<{ node?: SlideNode; html?: string; format?: string } | null> {
  try {
    const file = await readDeckSlideFile(readFile, slideId, { schemaVersion: 2 });
    if (file?.node) return { node: file.node as SlideNode, html: file.html, format: file.format };
    if (file?.html) {
      return {
        node: { id: slideId, layout: 'custom-html', title: slideId, blocks: [], customHtml: file.html },
        html: file.html,
        format: 'html',
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function listProjectDirEntries(dirPath: string): Promise<Set<string> | null> {
  const host = runtime();
  if (!host.fs?.readdir || !dirPath) return null;
  try {
    const raw = await host.fs.readdir(dirPath);
    if (!Array.isArray(raw)) return null;
    const names = new Set<string>();
    for (const item of raw) {
      if (typeof item === 'string' && item) {
        names.add(item);
      } else if (item && typeof item === 'object' && typeof item.name === 'string' && item.name) {
        names.add(item.name);
      }
    }
    return names;
  } catch {
    return null;
  }
}

export async function readDeckFromProjectFiles(workspaceSubdir: string): Promise<DeckSnapshot | null> {
  const rootDir = deckProjectDir(workspaceSubdir);
  const rootEntries = await listProjectDirEntries(rootDir);
  if (rootEntries !== null && !rootEntries.has('project.json') && !rootEntries.has('slides')) {
    return null;
  }

  const readFile = createProjectReader(workspaceSubdir);
  const current = useDeckStore.getState().deck;

  // First check outline_ready state so outline review renders without waiting for slides.
  if (rootEntries === null || rootEntries.has('project.json')) {
    try {
      const outlinePlan = await readDeckProjectOutline(readFile);
      if (outlinePlan?.status === 'outline_ready') {
        return {
          ...current,
          title: outlinePlan.title || current.title,
          status: 'outline_ready',
          theme: outlinePlan.theme || current.theme,
          imageMode: outlinePlan.imageMode || current.imageMode,
          outline: outlinePlan.outline || [],
          slide_order: outlinePlan.slide_order || [],
          updatedAt: Date.now(),
        };
      }
    } catch {
      // Fall through to full contract read.
    }
  }

  try {
    const project = await readDeckProjectContract(readFile, { maxAttempts: 2, delayMs: 80 });
    const slides: SlideNode[] = project.slides.map((desc: any) => {
      if (desc.format === 'ir' && desc.node) {
        return desc.node as SlideNode;
      }
      return {
        id: desc.slideId,
        layout: 'custom-html',
        title: desc.outlineEntry?.title || desc.slideId,
        blocks: [],
        customHtml: desc.html || '',
        speakerNotes: desc.node?.speakerNotes || '',
      };
    });
    return {
      ...current,
      title: project.plan.title || current.title,
      status: project.plan.status === 'outline_ready' ? 'outline_ready' : 'complete',
      theme: project.plan.theme || current.theme,
      imageMode: project.plan.imageMode || current.imageMode,
      outline: project.plan.outline || current.outline,
      slide_order: project.plan.slide_order || slides.map((s) => s.id),
      slides,
      updatedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

export async function seedDeckProjectFiles(workspaceSubdir: string): Promise<void> {
  const host = runtime();
  if (!host.fs?.writeFile || !host.fs?.mkdir) return;
  const deck = useDeckStore.getState().deck;
  const dir = deckProjectDir(workspaceSubdir);
  const seed = createDeckProjectSeed({
    hasExistingDeck: deck.slides.length > 0,
    title: deck.title,
    language: deck.language,
    slides: deck.slides.map((s) => ({ ...s, html: s.customHtml || '' })),
  });
  await persistDeckProjectSeed(host.fs, dir, seed);
}

export async function persistConfirmedOutline(workspaceSubdir: string): Promise<void> {
  const host = runtime();
  if (!host.fs?.writeFile) return;
  const deck = useDeckStore.getState().deck;
  const rootDir = deckProjectDir(workspaceSubdir);
  const manifest = {
    schemaVersion: 2,
    id: deck.id,
    title: deck.title || '演示文稿',
    language: deck.language || 'zh-CN',
    aspectRatio: '16:9',
    status: 'outline_ready',
    theme: deck.theme,
    imageMode: deck.imageMode,
    outline: deck.outline,
    slide_order: deck.outline.map((c) => c.slide_id),
  };
  await host.fs.mkdir?.(rootDir, { recursive: true }).catch(() => undefined);
  await host.fs.writeFile(`${rootDir}/project.json`, `${JSON.stringify(manifest, null, 2)}\n`);
}

export async function resolveDeckRasterImage(src: string): Promise<string | null> {
  if (!src) return null;
  if (/^data:image\/(?:png|jpeg|webp);base64,/i.test(src)) return src;
  const cached = useDeckStore.getState().imageCache[src];
  if (cached) return cached;
  const host = runtime();
  const subdir = useDeckStore.getState().deck.agentSession.workspaceSubdir;
  if (!host.fs?.readFileBase64 || !subdir) return null;
  try {
    const reader = createDeckImageReader(host.fs, deckProjectDir(subdir));
    const dataUrl = await reader(src);
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
      useDeckStore.getState().cacheImage(src, dataUrl);
      return dataUrl;
    }
  } catch {
    return null;
  }
  return null;
}

function backendUsesFileProtocol(): boolean {
  return runtime().backend?.protocol === 'files';
}

export interface RunBackendOptions {
  mode?: 'outline_only' | 'from_outline' | 'full' | 'revise_slide' | 'revise_block';
  slideId?: string;
  blockId?: string;
  displayText?: string;
  imageContexts?: ImageContextItem[];
}

const NO_OUTPUT_MODEL_WARNING =
  '本轮 AI 未生成大纲或幻灯片文件，请检查当前默认模型是否支持原生工具调用（Tool Calling），或切换模型后重试。';

export type NormalizedBackendEventKind =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'tool'
  | 'text'
  | 'progress'
  | 'other';

export interface NormalizedBackendEvent {
  kind: NormalizedBackendEventKind;
  rawKind: string;
  sessionId: string;
  turnId: string;
  toolName?: string;
  toolPhase?: string;
  isFileWriteTool?: boolean;
  textSnippet?: string;
  errorMessage?: string;
}

export function normalizeBackendEvent(event: any): NormalizedBackendEvent | null {
  if (!event || typeof event !== 'object') return null;
  const rawKind = String(event.sourceEvent || event.type || event.event || '').trim();
  const sessionId = String(event.sessionId || event.session_id || '');
  const turnId = String(event.turnId || event.turn_id || '');

  if (
    rawKind === 'dialog-turn-completed'
    || rawKind === 'turn.completed'
    || rawKind === 'turn_completed'
    || rawKind === 'done'
  ) {
    if (event.success === false) {
      return {
        kind: 'failed',
        rawKind,
        sessionId,
        turnId,
        errorMessage: String(event.error || event.message || event.finishReason || 'Generation failed'),
      };
    }
    return { kind: 'completed', rawKind, sessionId, turnId };
  }

  if (
    rawKind === 'dialog-turn-failed'
    || rawKind === 'turn.failed'
    || rawKind === 'turn_failed'
    || rawKind === 'error'
  ) {
    return {
      kind: 'failed',
      rawKind,
      sessionId,
      turnId,
      errorMessage: String(event.error || event.message || 'Generation failed'),
    };
  }

  if (
    rawKind === 'dialog-turn-cancelled'
    || rawKind === 'dialog-turn-interrupted'
    || rawKind === 'turn.cancelled'
    || rawKind === 'turn_cancelled'
  ) {
    return { kind: 'cancelled', rawKind, sessionId, turnId };
  }

  if (
    rawKind === 'tool-event'
    || rawKind === 'tool.event'
    || rawKind === 'tool.started'
    || rawKind === 'tool_start'
    || rawKind === 'tool.completed'
    || rawKind === 'tool_end'
  ) {
    const toolObj = event.toolEvent && typeof event.toolEvent === 'object' ? event.toolEvent : null;
    const toolName = String(
      toolObj?.tool_name
      || toolObj?.toolName
      || event.toolName
      || event.tool_name
      || event.name
      || '工具调用',
    );
    const toolPhase = String(toolObj?.type || toolObj?.status || event.status || rawKind || '');
    const isFileWriteTool = /write|edit|create|patch|fs|bash|shell|exec/i.test(toolName);
    return {
      kind: 'tool',
      rawKind,
      sessionId,
      turnId,
      toolName,
      toolPhase,
      isFileWriteTool,
    };
  }

  if (rawKind === 'text-chunk' || rawKind === 'text.chunk') {
    const rawText = String(event.text ?? event.delta ?? event.chunk ?? event.content ?? '').trim();
    return {
      kind: 'text',
      rawKind,
      sessionId,
      turnId,
      textSnippet: rawText ? rawText.slice(0, 120) : undefined,
    };
  }

  if (
    rawKind === 'dialog-turn-started'
    || rawKind === 'model-round-started'
    || rawKind === 'model-round-completed'
  ) {
    return { kind: 'progress', rawKind, sessionId, turnId };
  }

  return { kind: 'other', rawKind, sessionId, turnId };
}

export async function runCoworkDeckGeneration(
  instruction: string,
  options: RunBackendOptions = {},
): Promise<void> {
  const host = runtime();
  if (!host.backend?.call) {
    useDeckStore.getState().showToast('当前环境未连接 Flint Agent 后端，可继续使用本地编辑与导出。', 'warn');
    return;
  }
  if (backendRunInFlight) {
    useDeckStore.getState().showToast(t('bubbleBusy'), 'warn');
    return;
  }

  backendRunInFlight = true;
  const epoch = deckEpoch;
  const store = useDeckStore.getState();
  const mode = options.mode || 'full';
  const deck = store.deck;
  const imageContexts = options.imageContexts ?? (deck.referenceImages.length ? deck.referenceImages : undefined);

  store.setBusy(true);
  store.setStatusMessage(mode === 'outline_only' ? '正在规划大纲…' : '正在生成幻灯片…');
  store.setGeneration({
    active: true,
    current: 'running',
    message: mode === 'outline_only' ? '正在规划结构化大纲…' : '正在协作生成页面…',
    progressDone: 0,
    progressTotal: deck.slideTarget || deck.outline.length || 0,
    steps: store.generation.steps.map((step, i) => ({
      ...step,
      status: i === 0 ? 'active' : 'pending',
    })),
  });
  pushAgentStreamEntry('status', mode === 'outline_only' ? '开始规划大纲' : '开始生成演示文稿', instruction);

  try {
    const sessionId = await ensureDeckAgentSession();
    if (epoch !== deckEpoch || !sessionId) return;
    const workspaceSubdir = useDeckStore.getState().deck.agentSession.workspaceSubdir;
    if (mode === 'from_outline' && workspaceSubdir) {
      await persistConfirmedOutline(workspaceSubdir).catch(() => undefined);
    }

    const requestInput: Record<string, any> = {
      schemaVersion: 2,
      mode,
      instruction,
      imageMode: useDeckStore.getState().deck.imageMode,
      theme: useDeckStore.getState().deck.theme,
      slideTarget: useDeckStore.getState().deck.slideTarget || undefined,
      slideId: options.slideId,
      blockId: options.blockId,
    };

    type AttemptOutcome = {
      outcome: 'completed' | 'cancelled';
      sessionId: string;
      turnId: string;
    };

    const runResult = await new Promise<AttemptOutcome>((resolve, reject) => {
      const attemptLimit = 2;
      let attempt = 0;

      const startAttempt = async () => {
        attempt += 1;
        const callPayload = {
          ...requestInput,
          continueAfterInterruption: attempt > 1,
        };
        const displayText = attempt === 1
          ? (options.displayText || requestInput.instruction)
          : t('generationRetryDisplayText', { attempt, max: attemptLimit });
        const idempotencyKey = `ppt-${Date.now()}-${attempt}`;

        let startedRun: BackendRunRef | null = null;
        let settled = false;
        let pollDelayMs = 2500;
        let lastTextStatusAt = 0;
        const earlyEvents: any[] = [];

        const pollProjectProgress = async (): Promise<boolean> => {
          if (settled || epoch !== deckEpoch || !workspaceSubdir || pollInFlight) return false;
          pollInFlight = true;
          let progressed = false;
          try {
            const rootDir = deckProjectDir(workspaceSubdir);
            const rootEntries = await listProjectDirEntries(rootDir);
            if (rootEntries !== null && !rootEntries.has('project.json') && !rootEntries.has('slides')) {
              return false;
            }
            const readFile = createProjectReader(workspaceSubdir);
            const live = useDeckStore.getState().deck;
            if (mode === 'outline_only') {
              if (rootEntries !== null && !rootEntries.has('project.json')) return false;
              try {
                const outline = await readDeckProjectOutline(readFile);
                if (outline?.outline?.length && epoch === deckEpoch) {
                  useDeckStore.getState().replaceDeck({
                    ...live,
                    title: outline.title || live.title,
                    status: 'outline_ready',
                    outline: outline.outline,
                    slide_order: outline.slide_order || outline.outline.map((c: any) => c.slide_id),
                  }, { selectFirst: false });
                  progressed = true;
                }
              } catch {
                // Ignore while file is being written.
              }
              return progressed;
            }

            // For slide generation, check project.json first if slide_order is still empty.
            let targetIds = live.slide_order.length ? live.slide_order : [];
            if (!targetIds.length && (rootEntries === null || rootEntries.has('project.json'))) {
              try {
                const outline = await readDeckProjectOutline(readFile);
                if (outline?.slide_order?.length && epoch === deckEpoch) {
                  targetIds = outline.slide_order;
                  useDeckStore.getState().replaceDeck({
                    ...live,
                    title: outline.title || live.title,
                    outline: outline.outline?.length ? outline.outline : live.outline,
                    slide_order: outline.slide_order,
                  }, { selectFirst: false });
                  progressed = true;
                }
              } catch {
                // Ignore partial writes.
              }
            }

            if (rootEntries !== null && !rootEntries.has('slides')) return progressed;
            const slideEntries = await listProjectDirEntries(`${rootDir}/slides`);
            if (slideEntries !== null && slideEntries.size === 0) return progressed;

            for (const sid of targetIds) {
              if (settled || epoch !== deckEpoch) break;
              if (slideEntries !== null && !slideEntries.has(`${sid}.json`) && !slideEntries.has(`${sid}.html`)) {
                continue;
              }
              const updated = await tryReadDeckSlideFile(readFile, sid);
              if (updated?.node && epoch === deckEpoch) {
                const currentDeck = useDeckStore.getState().deck;
                const exists = currentDeck.slides.some((s) => s.id === sid);
                const nextSlides = exists
                  ? currentDeck.slides.map((s) => (s.id === sid ? (updated.node as SlideNode) : s))
                  : [...currentDeck.slides, updated.node as SlideNode];
                useDeckStore.getState().replaceDeck({ ...currentDeck, slides: nextSlides }, { selectFirst: false });
                useDeckStore.getState().setGeneration({ progressDone: nextSlides.length });
                progressed = true;
              }
            }
          } finally {
            pollInFlight = false;
          }
          return progressed;
        };

        const scheduleNextPoll = (delayMs: number) => {
          if (settled || epoch !== deckEpoch || !backendUsesFileProtocol() || !workspaceSubdir) return;
          stopAllDeckPolling();
          pollTimer = window.setTimeout(async () => {
            pollTimer = null;
            if (settled || epoch !== deckEpoch) return;
            const progressed = await pollProjectProgress();
            pollDelayMs = progressed ? 2500 : Math.min(6000, Math.round(pollDelayMs * 1.35));
            scheduleNextPoll(pollDelayMs);
          }, delayMs);
        };

        const cleanupAttempt = () => {
          settled = true;
          host.backend.offEvent?.(handleEvent);
          stopAllDeckPolling();
          if (startedRun) {
            backendRuns = backendRuns.filter((r) => r.turnId !== startedRun!.turnId);
          }
          if (activeAttemptCleanup === abortAttempt) {
            activeAttemptCleanup = null;
          }
        };

        const abortAttempt = () => {
          if (settled) return;
          const ref = startedRun || { sessionId, turnId: idempotencyKey };
          cleanupAttempt();
          resolve({ outcome: 'cancelled', sessionId: ref.sessionId, turnId: ref.turnId });
        };

        const processNormalizedEvent = (normalized: NormalizedBackendEvent) => {
          if (settled) return;
          const expectedSessionId = startedRun?.sessionId || sessionId;
          if (normalized.sessionId && expectedSessionId && normalized.sessionId !== expectedSessionId) {
            if (normalized.kind === 'failed' || normalized.rawKind.includes('error')) {
              pushAgentStreamEntry('error', 'Unknown MiniApp agent session', normalized.sessionId);
            }
            return;
          }
          if (startedRun?.turnId && normalized.turnId && normalized.turnId !== startedRun.turnId) {
            return;
          }

          if (normalized.kind === 'tool') {
            const detail = normalized.toolPhase ? `${normalized.toolPhase}` : undefined;
            pushAgentStreamEntry('tool', normalized.toolName || '工具调用', detail);
            if (normalized.isFileWriteTool && backendUsesFileProtocol() && workspaceSubdir) {
              pollDelayMs = 2500;
              scheduleNextPoll(250);
            }
            return;
          }

          if (normalized.kind === 'text' && normalized.textSnippet) {
            const now = Date.now();
            if (now - lastTextStatusAt > 2500) {
              lastTextStatusAt = now;
              useDeckStore.getState().setGeneration({
                message: mode === 'outline_only' ? 'AI 正在组织大纲内容…' : 'AI 正在生成幻灯片内容…',
              });
            }
            return;
          }

          if (normalized.kind === 'completed') {
            const doneRef = startedRun || { sessionId: expectedSessionId, turnId: normalized.turnId || idempotencyKey };
            cleanupAttempt();
            resolve({ outcome: 'completed', sessionId: doneRef.sessionId, turnId: doneRef.turnId });
            return;
          }

          if (normalized.kind === 'failed') {
            cleanupAttempt();
            if (attempt < attemptLimit) {
              void startAttempt();
            } else {
              reject(new Error(normalized.errorMessage || 'Generation failed'));
            }
            return;
          }

          if (normalized.kind === 'cancelled') {
            const cancelRef = startedRun || { sessionId: expectedSessionId, turnId: normalized.turnId || idempotencyKey };
            cleanupAttempt();
            resolve({ outcome: 'cancelled', sessionId: cancelRef.sessionId, turnId: cancelRef.turnId });
          }
        };

        const handleEvent = (event: any) => {
          if (settled) return;
          const normalized = normalizeBackendEvent(event);
          if (!normalized) return;
          if (!startedRun) {
            if (normalized.sessionId && normalized.sessionId !== sessionId) {
              if (normalized.kind === 'failed' || normalized.rawKind.includes('error')) {
                pushAgentStreamEntry('error', 'Unknown MiniApp agent session', normalized.sessionId);
              }
              return;
            }
            if (earlyEvents.length < 64) earlyEvents.push(normalized);
            return;
          }
          processNormalizedEvent(normalized);
        };

        // Subscribe BEFORE invoking backend.call so fast terminal events never race ahead.
        activeAttemptCleanup = abortAttempt;
        host.backend.onEvent?.(handleEvent);

        try {
          const started = await host.backend.call('ppt.generate', callPayload, {
            idempotencyKey,
            sessionId,
            appDataWorkspace: workspaceSubdir,
            displayText: attempt === 1 ? (options.displayText || requestInput.instruction) : displayText,
            imageContexts,
          });
          if (epoch !== deckEpoch) {
            cleanupAttempt();
            resolve({ outcome: 'cancelled', sessionId, turnId: idempotencyKey });
            return;
          }
          startedRun = { sessionId: started.sessionId, turnId: started.turnId };
          backendRuns.push(startedRun);

          // Drain any events that arrived while backend.call was awaiting resolution.
          for (const queued of earlyEvents.splice(0)) {
            processNormalizedEvent(queued);
            if (settled) return;
          }

          // Start de-noised progressive file polling (readdir-gated + backoff).
          if (backendUsesFileProtocol() && workspaceSubdir) {
            scheduleNextPoll(pollDelayMs);
          }
        } catch (err) {
          cleanupAttempt();
          if (attempt < attemptLimit) {
            void startAttempt();
          } else {
            reject(err);
          }
        }
      };

      void startAttempt();
    });

    if (epoch !== deckEpoch || runResult.outcome === 'cancelled') return;

    // Final canonical read from disk
    let loaded: DeckSnapshot | null = null;
    if (workspaceSubdir) {
      loaded = await readDeckFromProjectFiles(workspaceSubdir);
    }

    const hasOutput = Boolean(
      loaded
      && (mode === 'outline_only'
        ? loaded.outline.length > 0 || loaded.slides.length > 0
        : loaded.slides.length > 0 || (loaded.status === 'outline_ready' && loaded.outline.length > 0)),
    );

    if (!hasOutput) {
      let diagnosticDetail = '';
      try {
        const turnTextRes = await host.backend.turnText?.(runResult.sessionId, runResult.turnId);
        const text = String(turnTextRes?.text || '').trim();
        if (text) {
          diagnosticDetail = text.slice(0, 240);
        }
      } catch {
        // Ignore optional diagnostic readback failure.
      }
      if (epoch !== deckEpoch) return;
      useDeckStore.getState().setGeneration({
        active: false,
        current: 'error',
        message: NO_OUTPUT_MODEL_WARNING,
      });
      useDeckStore.getState().setStatusMessage(NO_OUTPUT_MODEL_WARNING);
      useDeckStore.getState().showToast(NO_OUTPUT_MODEL_WARNING, 'warn');
      pushAgentStreamEntry('error', '本轮未产出项目文件', diagnosticDetail || NO_OUTPUT_MODEL_WARNING);
      return;
    }

    if (loaded && epoch === deckEpoch) {
      useDeckStore.getState().replaceDeck(loaded, {
        pushHistory: true,
        selectFirst: mode !== 'revise_slide' && mode !== 'revise_block',
      });
      if (loaded.status === 'outline_ready' && loaded.outline.length > 0 && loaded.slides.length === 0) {
        useDeckStore.getState().setViewMode('outline');
      } else if (loaded.slides.length > 0) {
        useDeckStore.getState().setViewMode('canvas');
      }
    }

    await useDeckStore.getState().persistNow('generated', true);
    useDeckStore.getState().setGeneration({
      active: false,
      current: 'done',
      message: mode === 'outline_only' ? '大纲已就绪，请审阅确认' : '生成完成',
    });
    useDeckStore.getState().setStatusMessage(mode === 'outline_only' ? '大纲已就绪' : '生成完成');
  } catch (error) {
    if (epoch === deckEpoch) {
      const msg = String((error as any)?.message || error || '生成失败');
      useDeckStore.getState().setGeneration({ active: false, current: 'error', message: msg });
      useDeckStore.getState().setStatusMessage(`生成失败：${msg}`);
      useDeckStore.getState().showToast(`生成失败：${msg}`, 'warn');
      pushAgentStreamEntry('error', '生成未完成', msg);
    }
  } finally {
    stopAllDeckPolling();
    backendRunInFlight = false;
    useDeckStore.getState().setBusy(false);
  }
}

export async function submitInstruction(
  text: string,
  displayText?: string,
  imageContexts?: ImageContextItem[],
  options: Omit<RunBackendOptions, 'displayText' | 'imageContexts'> = {},
): Promise<void> {
  if (topicChangeInFlight || promptSubmitGuard || backendRunInFlight) return;
  const trimmed = String(text || '').trim();
  if (!trimmed && !imageContexts?.length) {
    useDeckStore.getState().showToast('请输入你的演示主题或修改要求', 'warn');
    return;
  }
  promptSubmitGuard = true;
  try {
    useDeckStore.getState().setPromptDraft('');
    await runCoworkDeckGeneration(trimmed || '参考所附图片风格与结构制作演示文稿', {
      ...options,
      displayText: displayText || trimmed,
      imageContexts,
    });
  } finally {
    promptSubmitGuard = false;
  }
}

export function registerHostBindings(): void {
  const host = runtime();
  installOpenBitFunBackendAdapter(host);

  if (!backendListenerInstalled && host.backend?.onEvent) {
    backendListenerInstalled = true;
    host.backend.onEvent(() => {
      // Event stream handled cleanly inside active run promises & status updates.
    });
  }

  host.chat?.claimComposer?.({
    title: t('title'),
    composer: {
      placeholder: t('bubblePlaceholder'),
    },
    welcome: {
      title: t('bubbleWelcomeTitle'),
      body: t('bubbleWelcomeBody'),
      workspaceLabel: t('bubbleWorkspaceLabel'),
      suggestions: [t('welcomeTip1'), t('welcomeTip2'), t('welcomeTip3')],
    },
  });

  if (!chatHookInstalled && host.chat?.onUserMessage) {
    chatHookInstalled = true;
    host.chat.onUserMessage((payload: any) => {
      const text = String(payload?.text || '');
      const displayText = payload?.displayText;
      return submitInstruction(text, displayText, payload?.imageContexts);
    });
  }
}

export async function exportDeckByFormat(format: ExportFormat): Promise<void> {
  const store = useDeckStore.getState();
  const ordered = selectOrderedSlides(store);
  if (!ordered.length) {
    store.setExportFeedback({ severity: 'error', message: '当前没有可导出的页面', details: [] });
    return;
  }
  store.setExportBusy(true);
  store.setExportFeedback(null);
  const degradations: string[] = [];

  try {
    if (format === 'html') {
      const legacyCompatState = {
        title: store.deck.title || 'PPT Live',
        slides: ordered.map((s) => ({
          ...s,
          html: s.customHtml || undefined,
          notes: s.speakerNotes || '',
        })),
      };
      const filename = downloadHtmlDeck(legacyCompatState);
      store.setExportFeedback({ severity: 'ok', message: `已导出 HTML：${filename}`, details: [] });
      return;
    }

    if (format === 'pptx') {
      const projectSlides = ordered.map((slide, idx) => ({
        format: slide.layout === 'custom-html' ? 'html' : 'ir',
        slideId: slide.id,
        slideNumber: idx + 1,
        node: slide,
        html: slide.customHtml || '',
      }));
      const result = await exportDeckProjectPptx(
        {
          plan: {
            title: store.deck.title || 'PPT Live',
            theme: store.deck.theme,
            slides: ordered,
          },
          slides: projectSlides,
        },
        {
          readImage: async (src: string) => resolveDeckRasterImage(src),
          compileHtml: async (html: string, desc: any) => {
            const scenes = await prepareEditableSlides(
              [{ id: desc.slideId, html, title: desc.node?.title || desc.slideId }],
              { onDegrade: (d: any) => degradations.push(`P${desc.slideNumber}: ${d.message || d.code}`) },
            );
            return scenes[0];
          },
          onDegrade: (d: any) => {
            degradations.push(`P${d.slideNumber || '?'}: ${d.message || d.code}`);
          },
        },
      );
      downloadBase64File(result.base64, result.filename, result.mimeType);
      store.setExportFeedback({
        severity: degradations.length ? 'degrade' : 'ok',
        message: degradations.length
          ? `已导出可编辑 PPTX（含 ${degradations.length} 项降级提示）`
          : `已导出原生可编辑 PPTX：${result.filename}`,
        details: ['已自动执行 OOXML <a:ea> 中文字体声明后处理，避免 PowerPoint/WPS 回退宋体。', ...degradations.slice(0, 8)],
      });
      return;
    }

    if (format === 'pdf') {
      const htmlPages = await runtime().export?.renderPdfPages?.(ordered);
      if (Array.isArray(htmlPages) && htmlPages.length) {
        const res = await exportPdfFromBase64Pages(store.deck, htmlPages);
        downloadBase64File(res.base64, res.filename, res.mimeType);
        store.setExportFeedback({ severity: 'ok', message: `已导出 PDF：${res.filename}`, details: [] });
        return;
      }
      store.setExportFeedback({
        severity: 'degrade',
        message: '当前运行环境不支持离屏 PDF 栅格化，请导出原生可编辑 PPTX 或 HTML 打印为 PDF。',
        details: [],
      });
      return;
    }

    if (format === 'png') {
      const pngPages = await runtime().export?.renderPngPages?.(ordered);
      if (Array.isArray(pngPages) && pngPages.length) {
        const res = await exportPngZipFromPages(store.deck, pngPages);
        downloadBase64File(res.base64, res.filename, res.mimeType);
        store.setExportFeedback({ severity: 'ok', message: `已导出 PNG ZIP：${res.filename}`, details: [] });
        return;
      }
      store.setExportFeedback({
        severity: 'degrade',
        message: '当前运行环境不支持离屏 PNG 导出，请使用 PPTX 或 HTML 导出。',
        details: [],
      });
    }
  } catch (error) {
    store.setExportFeedback({
      severity: 'error',
      message: `导出失败：${String((error as any)?.message || error)}`,
      details: degradations,
    });
  } finally {
    store.setExportBusy(false);
  }
}

export const HOST_CONTRACT_EXPORTS = {
  installOpenBitFunBackendAdapter,
  backendUsesFileProtocol,
  tryReadDeckSlideFile,
  runCoworkDeckGeneration,
  readDeckFromProjectFiles,
  pushAgentStreamEntry,
  exportEditablePptx,
};
