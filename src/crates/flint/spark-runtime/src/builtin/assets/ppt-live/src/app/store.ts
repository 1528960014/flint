import { create } from 'zustand';
import { DEFAULT_THEME_PRESET } from '../ir/deck-ir-themes.js';
import { buildElementSlideHtml } from '../element-model-html.js';
import { createOutlineCard, createSlideForLayout, formatSlideId, uid } from './layout-meta';
import type {
  CommandBarState,
  ContentBlock,
  DeckSnapshot,
  ExportDiagnosticsSummary,
  ExportFormat,
  GenerationState,
  HistoryItem,
  ImageContextItem,
  ImageMode,
  LayoutAuditReport,
  OutlineCard,
  SlideLayoutId,
  SlideNode,
  SmartLayoutId,
  StageToolMode,
  ThemeConfig,
  ViewMode,
} from './types';

export const STORAGE_KEY = 'pptLiveStudioStateV6';
export const HISTORY_KEY = 'pptLiveDeckHistoryV1';
const MAX_HISTORY_UNDO = 50;
const MAX_SAVED_DECKS = 40;
const STORAGE_TIMEOUT_MS = 2500;
const memoryStorage = new Map<string, unknown>();

function cloneDeep<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function getRuntime(): Record<string, any> {
  return typeof window !== 'undefined' ? (window as any).app || {} : {};
}

function localFallbackGet(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return memoryStorage.has(key) ? memoryStorage.get(key) : null;
  }
}

function localFallbackSet(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    memoryStorage.set(key, value);
  }
}

export async function hostStorageGet<T = unknown>(key: string): Promise<T | null> {
  const host = getRuntime();
  if (!host.storage?.get) return localFallbackGet(key) as T | null;
  try {
    return await Promise.race([
      host.storage.get(key),
      new Promise((_, reject) => setTimeout(() => reject(new Error('storage-timeout')), STORAGE_TIMEOUT_MS)),
    ]) as T | null;
  } catch {
    return localFallbackGet(key) as T | null;
  }
}

export async function hostStorageSet(key: string, value: unknown): Promise<void> {
  const host = getRuntime();
  if (!host.storage?.set) {
    localFallbackSet(key, value);
    return;
  }
  try {
    await Promise.race([
      host.storage.set(key, value),
      new Promise((_, reject) => setTimeout(() => reject(new Error('storage-timeout')), STORAGE_TIMEOUT_MS)),
    ]);
  } catch {
    localFallbackSet(key, value);
  }
}

export function createEmptyGeneration(): GenerationState {
  return {
    active: false,
    current: 'idle',
    message: '',
    progressDone: 0,
    progressTotal: 0,
    steps: [
      { id: 'skill', label: '设计规范', detail: '加载 ppt-design 协议', status: 'pending' },
      { id: 'outline', label: '结构大纲', detail: '写入 project.json', status: 'pending' },
      { id: 'slides', label: '生成页面', detail: '并发写入幻灯片 JSON', status: 'pending' },
      { id: 'verify', label: '校核载入', detail: '几何检查与渲染上屏', status: 'pending' },
    ],
    events: [],
  };
}

export function createEmptyDeck(title = '未命名演示文稿'): DeckSnapshot {
  return {
    schemaVersion: 2,
    id: uid('deck'),
    title,
    language: 'zh-CN',
    aspectRatio: '16:9',
    status: 'planning',
    theme: {
      presetId: DEFAULT_THEME_PRESET,
      colorMode: 'light',
      density: 'standard',
      surfaceStyle: 'flat',
      radius: 'sm',
    },
    fontFamily: 'sans',
    imageMode: 'typography',
    slideTarget: 0,
    outline: [],
    slide_order: [],
    slides: [],
    agentSession: { id: '', workspaceSubdir: '', runId: '', skillKey: '' },
    referenceImages: [],
    promptDraft: '',
    lastSubmittedPrompt: '',
    updatedAt: Date.now(),
  };
}

/**
 * Migrate any legacy v6/v7 HTML or element-model deck state into DeckSnapshot v2
 * without losing original HTML bytes, session bindings, or deck history.
 */
export function migrateLegacyStateToDeck(raw: any): DeckSnapshot {
  if (!raw || typeof raw !== 'object') return createEmptyDeck();
  if (raw.schemaVersion === 2 && raw.theme && Array.isArray(raw.slides)) {
    const base = createEmptyDeck(raw.title || '未命名演示文稿');
    return {
      ...base,
      ...raw,
      id: String(raw.id || raw.sessionId || base.id),
      aspectRatio: '16:9',
      theme: { ...base.theme, ...(raw.theme || {}) },
      fontFamily: raw.fontFamily === 'serif' ? 'serif' : 'sans',
      imageMode: raw.imageMode === 'ai-visual' ? 'ai-visual' : 'typography',
      outline: Array.isArray(raw.outline) ? raw.outline : [],
      slides: Array.isArray(raw.slides) ? raw.slides : [],
      slide_order: Array.isArray(raw.slide_order) && raw.slide_order.length
        ? raw.slide_order
        : (Array.isArray(raw.slides) ? raw.slides.map((s: any, i: number) => s?.id || formatSlideId(i + 1)) : []),
      agentSession: {
        id: String(raw.agentSession?.id || ''),
        workspaceSubdir: String(raw.agentSession?.workspaceSubdir || ''),
        runId: String(raw.agentSession?.runId || ''),
        skillKey: String(raw.agentSession?.skillKey || ''),
      },
      referenceImages: Array.isArray(raw.referenceImages) ? raw.referenceImages.slice(0, 5) : [],
      updatedAt: Number(raw.updatedAt) || Date.now(),
    };
  }

  // Legacy pptLiveStudioStateV6 (HTML / element-model)
  const legacySlides: any[] = Array.isArray(raw.slides) ? raw.slides : [];
  const migratedSlides: SlideNode[] = legacySlides.map((slide, idx) => {
    const slideId = /^slide-\d{2,4}$/.test(String(slide?.id || '')) ? String(slide.id) : formatSlideId(idx + 1);
    let html = typeof slide?.html === 'string' ? slide.html : '';
    if (!html && Array.isArray(slide?.elements) && slide.elements.length > 0) {
      try {
        html = buildElementSlideHtml(slide);
      } catch {
        html = '';
      }
    }
    if (html) {
      return {
        id: slideId,
        layout: 'custom-html',
        title: String(slide?.title || `第 ${idx + 1} 页`),
        blocks: [],
        customHtml: html,
        speakerNotes: String(slide?.notes || slide?.speakerNotes || ''),
      };
    }
    return {
      id: slideId,
      layout: 'bento-grid',
      title: String(slide?.title || `第 ${idx + 1} 页`),
      blocks: [],
      speakerNotes: String(slide?.notes || slide?.speakerNotes || ''),
    };
  });

  const legacyOutline: OutlineCard[] = migratedSlides.map((slide, idx) => ({
    id: `outline-${idx + 1}`,
    slide_id: slide.id,
    title: slide.title,
    bullets: [],
    layoutHint: slide.layout,
  }));

  const legacyStyle = raw.style || {};
  const presetId = typeof legacyStyle.stylePreset === 'string' && legacyStyle.stylePreset
    ? legacyStyle.stylePreset
    : DEFAULT_THEME_PRESET;
  const density = ['compact', 'standard', 'spacious'].includes(legacyStyle.density)
    ? legacyStyle.density
    : 'standard';
  const colorMode = legacyStyle.colorMode === 'dark' ? 'dark' : 'light';

  return {
    schemaVersion: 2,
    id: String(raw.sessionId || raw.id || uid('deck')),
    title: String(raw.title || '未命名演示文稿'),
    language: String(raw.language || 'zh-CN'),
    aspectRatio: '16:9',
    status: migratedSlides.length > 0 ? 'complete' : 'planning',
    theme: {
      presetId: presetId === 'pop-infographic' ? DEFAULT_THEME_PRESET : presetId,
      colorMode,
      density,
      surfaceStyle: 'flat',
      radius: 'sm',
    },
    fontFamily: legacyStyle.fontFamily === 'serif' ? 'serif' : 'sans',
    imageMode: 'typography',
    slideTarget: Number(raw.brief?.slideTarget) || 0,
    outline: legacyOutline,
    slide_order: migratedSlides.map((s) => s.id),
    slides: migratedSlides,
    agentSession: {
      id: String(raw.agentSession?.id || ''),
      workspaceSubdir: String(raw.agentSession?.workspaceSubdir || ''),
      runId: String(raw.agentSession?.runId || ''),
      skillKey: String(raw.agentSession?.skillKey || ''),
    },
    referenceImages: [],
    promptDraft: String(raw.promptDraft || raw.brief?.topic || ''),
    lastSubmittedPrompt: String(raw.lastSubmittedPrompt || ''),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

export function normalizeHistoryItem(item: any): HistoryItem | null {
  if (!item || typeof item !== 'object') return null;
  const rawState = item.snapshot || item.state;
  if (!rawState) return null;
  const snapshot = migrateLegacyStateToDeck(rawState);
  if (!snapshot.slides.length && !snapshot.outline.length) return null;
  return {
    id: String(item.id || snapshot.id),
    title: String(item.title || snapshot.title || '未命名演示文稿'),
    updatedAt: Number(item.updatedAt) || snapshot.updatedAt || Date.now(),
    slideCount: snapshot.slides.length || snapshot.outline.length,
    reason: item.reason ? String(item.reason) : undefined,
    prompt: item.prompt ? String(item.prompt) : snapshot.promptDraft,
    snapshot,
  };
}

function getOrderedSlides(deck: DeckSnapshot): SlideNode[] {
  const byId = new Map(deck.slides.map((slide) => [slide.id, slide]));
  const ordered: SlideNode[] = [];
  for (const id of deck.slide_order) {
    const found = byId.get(id);
    if (found) {
      ordered.push(found);
      byId.delete(id);
    }
  }
  for (const slide of byId.values()) ordered.push(slide);
  return ordered;
}

export interface DeckStudioStore {
  deck: DeckSnapshot;
  past: DeckSnapshot[];
  future: DeckSnapshot[];
  historyItems: HistoryItem[];
  activeSlideId: string;
  selectedBlockId: string;
  selectedSlideIds: string[];
  viewMode: ViewMode;
  stageMode: StageToolMode;
  zoom: number;
  pan: { x: number; y: number };
  notesOpen: boolean;
  historyOpen: boolean;
  exportOpen: boolean;
  exportFormat: ExportFormat;
  exportBusy: boolean;
  exportFeedback: ExportDiagnosticsSummary | null;
  presenterOpen: boolean;
  presenterNotesView: boolean;
  presenterTransition: 'fade' | 'slide' | 'none';
  presenterIndex: number;
  commandBar: CommandBarState;
  statusMessage: string;
  busy: boolean;
  generation: GenerationState;
  layoutAudit: LayoutAuditReport;
  imageCache: Record<string, string>;
  toast: { id: number; message: string; tone?: 'info' | 'success' | 'warn' } | null;

  // Hydration & persistence
  hydrate: () => Promise<void>;
  persistNow: (reason?: string, silent?: boolean) => Promise<void>;
  replaceDeck: (deck: DeckSnapshot, options?: { pushHistory?: boolean; selectFirst?: boolean }) => void;
  setHistoryItems: (items: HistoryItem[]) => void;

  // Undo / Redo (50 steps)
  pushUndo: () => void;
  undo: () => void;
  redo: () => void;

  // Deck mutations
  setDeckTitle: (title: string) => void;
  setPromptDraft: (draft: string) => void;
  setSlideTarget: (count: number) => void;
  setImageMode: (mode: ImageMode) => void;
  setFontFamily: (font: 'sans' | 'serif') => void;
  updateTheme: (patch: Partial<ThemeConfig>, recordUndo?: boolean) => void;
  setReferenceImages: (images: ImageContextItem[]) => void;
  addReferenceImages: (images: ImageContextItem[]) => void;
  removeReferenceImage: (id: string) => void;
  setAgentSession: (binding: Partial<DeckSnapshot['agentSession']>) => void;

  // Outline mutations
  updateOutlineCard: (id: string, patch: Partial<OutlineCard>) => void;
  addOutlineCard: (afterId?: string) => void;
  deleteOutlineCard: (id: string) => void;
  reorderOutline: (fromIndex: number, toIndex: number) => void;

  // Slide mutations
  selectSlide: (slideId: string) => void;
  selectBlock: (blockId: string) => void;
  toggleSlideMultiSelect: (slideId: string) => void;
  clearMultiSelect: () => void;
  addSlide: (layout?: SmartLayoutId, afterSlideId?: string) => void;
  duplicateSlide: (slideId: string) => void;
  deleteSlide: (slideId: string) => void;
  deleteSelectedSlides: () => void;
  reorderSlides: (fromId: string, toId: string) => void;
  updateSlide: (slideId: string, patch: Partial<SlideNode>, recordUndo?: boolean) => void;
  toggleSlideInvertColorMode: (slideId: string) => void;
  invertSelectedSlidesColorMode: () => void;
  switchSlideLayout: (slideId: string, layout: SmartLayoutId) => void;
  addBlock: (slideId: string, block: ContentBlock) => void;
  updateBlock: (slideId: string, blockId: string, patch: Partial<ContentBlock>, recordUndo?: boolean) => void;
  deleteBlock: (slideId: string, blockId: string) => void;
  moveBlock: (slideId: string, blockId: string, direction: -1 | 1) => void;

  // UI state
  setViewMode: (mode: ViewMode) => void;
  setStageMode: (mode: StageToolMode) => void;
  setZoom: (zoom: number) => void;
  setPan: (pan: { x: number; y: number }) => void;
  resetViewTransform: () => void;
  setNotesOpen: (open: boolean) => void;
  setHistoryOpen: (open: boolean) => void;
  setExportOpen: (open: boolean) => void;
  setExportFormat: (format: ExportFormat) => void;
  setExportBusy: (busy: boolean) => void;
  setExportFeedback: (feedback: ExportDiagnosticsSummary | null) => void;
  openPresenter: (startIndex?: number) => void;
  closePresenter: () => void;
  setPresenterIndex: (index: number) => void;
  setPresenterNotesView: (enabled: boolean) => void;
  setPresenterTransition: (transition: 'fade' | 'slide' | 'none') => void;
  openCommandBar: (scope: 'slide' | 'block', slideId?: string, blockId?: string) => void;
  closeCommandBar: () => void;
  setStatusMessage: (msg: string) => void;
  setBusy: (busy: boolean) => void;
  setGeneration: (patch: Partial<GenerationState>) => void;
  pushStreamEntry: (entry: { role: 'status' | 'tool' | 'text' | 'error'; title: string; detail?: string }) => void;
  setLayoutAudit: (report: LayoutAuditReport) => void;
  cacheImage: (src: string, dataUrl: string) => void;
  showToast: (message: string, tone?: 'info' | 'success' | 'warn') => void;
  clearToast: () => void;
}

let lastAutosaveAt = 0;

function persistHistoryItemsSnapshot(deck: DeckSnapshot, existing: HistoryItem[], reason: string): HistoryItem[] {
  if (!deck.slides.length && !deck.outline.length) return existing;
  const now = Date.now();
  if (reason === 'autosave' && lastAutosaveAt && now - lastAutosaveAt < 12000) return existing;
  lastAutosaveAt = now;
  const entry: HistoryItem = {
    id: deck.id,
    title: deck.title || '未命名演示文稿',
    updatedAt: now,
    slideCount: deck.slides.length || deck.outline.length,
    reason,
    prompt: deck.promptDraft || deck.lastSubmittedPrompt,
    snapshot: cloneDeep(deck),
  };
  return [entry, ...existing.filter((item) => item.id !== entry.id)].slice(0, MAX_SAVED_DECKS);
}

const EMPTY_AUDIT: LayoutAuditReport = {
  ok: true,
  totalIssues: 0,
  overflowCount: 0,
  overlapCount: 0,
  affectedBlockIds: [],
  issues: [],
};

export const useDeckStore = create<DeckStudioStore>((set, get) => ({
  deck: createEmptyDeck(),
  past: [],
  future: [],
  historyItems: [],
  activeSlideId: '',
  selectedBlockId: '',
  selectedSlideIds: [],
  viewMode: 'canvas',
  stageMode: 'smart',
  zoom: 1,
  pan: { x: 0, y: 0 },
  notesOpen: true,
  historyOpen: false,
  exportOpen: false,
  exportFormat: 'pptx',
  exportBusy: false,
  exportFeedback: null,
  presenterOpen: false,
  presenterNotesView: false,
  presenterTransition: 'fade',
  presenterIndex: 0,
  commandBar: { open: false, scope: 'slide' },
  statusMessage: '就绪',
  busy: false,
  generation: createEmptyGeneration(),
  layoutAudit: EMPTY_AUDIT,
  imageCache: {},
  toast: null,

  hydrate: async () => {
    const rawHistory = await hostStorageGet<any[]>(HISTORY_KEY);
    const historyItems = Array.isArray(rawHistory)
      ? rawHistory.map(normalizeHistoryItem).filter((item): item is HistoryItem => Boolean(item)).slice(0, MAX_SAVED_DECKS)
      : [];
    const saved = await hostStorageGet<any>(STORAGE_KEY);
    const deck = saved ? migrateLegacyStateToDeck(saved) : createEmptyDeck();
    const ordered = getOrderedSlides(deck);
    const viewMode: ViewMode = deck.slides.length > 0
      ? 'canvas'
      : deck.status === 'outline_ready' && deck.outline.length > 0
        ? 'outline'
        : 'canvas';
    set({
      deck,
      historyItems,
      activeSlideId: ordered[0]?.id || '',
      viewMode,
      past: [],
      future: [],
    });
  },

  persistNow: async (reason = 'autosave', silent = true) => {
    const { deck, historyItems } = get();
    const updatedDeck = { ...deck, updatedAt: Date.now() };
    await hostStorageSet(STORAGE_KEY, updatedDeck);
    const nextHistory = persistHistoryItemsSnapshot(updatedDeck, historyItems, reason);
    if (nextHistory !== historyItems) {
      await hostStorageSet(HISTORY_KEY, nextHistory);
      set({ historyItems: nextHistory });
    }
    if (!silent) set({ statusMessage: '已保存' });
  },

  replaceDeck: (deck, options = {}) => {
    const { pushHistory = false, selectFirst = true } = options;
    const prev = get();
    const ordered = getOrderedSlides(deck);
    const activeSlideId = selectFirst
      ? ordered[0]?.id || ''
      : ordered.some((s) => s.id === prev.activeSlideId)
        ? prev.activeSlideId
        : ordered[0]?.id || '';
    const viewMode: ViewMode = deck.status === 'outline_ready' && deck.outline.length > 0 && deck.slides.length === 0
      ? 'outline'
      : prev.viewMode === 'grid' && deck.slides.length > 0
        ? 'grid'
        : 'canvas';
    set({
      deck: cloneDeep(deck),
      past: pushHistory ? [...prev.past.slice(-(MAX_HISTORY_UNDO - 1)), cloneDeep(prev.deck)] : prev.past,
      future: pushHistory ? [] : prev.future,
      activeSlideId,
      selectedBlockId: '',
      selectedSlideIds: [],
      viewMode,
    });
  },

  setHistoryItems: (items) => {
    set({ historyItems: items });
    void hostStorageSet(HISTORY_KEY, items);
  },

  pushUndo: () => {
    set((state) => ({
      past: [...state.past.slice(-(MAX_HISTORY_UNDO - 1)), cloneDeep(state.deck)],
      future: [],
    }));
  },

  undo: () => {
    const { past, deck, future, activeSlideId } = get();
    if (!past.length) return;
    const previous = past[past.length - 1];
    const nextPast = past.slice(0, -1);
    const ordered = getOrderedSlides(previous);
    set({
      deck: previous,
      past: nextPast,
      future: [cloneDeep(deck), ...future.slice(0, MAX_HISTORY_UNDO - 1)],
      activeSlideId: ordered.some((s) => s.id === activeSlideId) ? activeSlideId : ordered[0]?.id || '',
      selectedBlockId: '',
    });
    void get().persistNow('undo', true);
  },

  redo: () => {
    const { past, deck, future, activeSlideId } = get();
    if (!future.length) return;
    const next = future[0];
    const rest = future.slice(1);
    const ordered = getOrderedSlides(next);
    set({
      deck: next,
      past: [...past.slice(-(MAX_HISTORY_UNDO - 1)), cloneDeep(deck)],
      future: rest,
      activeSlideId: ordered.some((s) => s.id === activeSlideId) ? activeSlideId : ordered[0]?.id || '',
      selectedBlockId: '',
    });
    void get().persistNow('redo', true);
  },

  setDeckTitle: (title) => {
    get().pushUndo();
    set((state) => ({ deck: { ...state.deck, title, updatedAt: Date.now() } }));
    void get().persistNow('manual', true);
  },

  setPromptDraft: (promptDraft) => set((state) => ({ deck: { ...state.deck, promptDraft } })),
  setSlideTarget: (slideTarget) => set((state) => ({ deck: { ...state.deck, slideTarget } })),
  setImageMode: (imageMode) => {
    set((state) => ({ deck: { ...state.deck, imageMode, updatedAt: Date.now() } }));
    void get().persistNow('autosave', true);
  },

  setFontFamily: (fontFamily) => {
    get().pushUndo();
    const heading = fontFamily === 'serif'
      ? 'Georgia, Microsoft YaHei, PingFang SC, Noto Sans CJK SC, serif'
      : 'Microsoft YaHei, PingFang SC, Noto Sans CJK SC, sans-serif';
    set((state) => ({
      deck: {
        ...state.deck,
        fontFamily,
        theme: {
          ...state.deck.theme,
          typography: { ...state.deck.theme.typography, headingFont: heading },
        },
        updatedAt: Date.now(),
      },
    }));
    void get().persistNow('manual', true);
  },

  updateTheme: (patch, recordUndo = true) => {
    if (recordUndo) get().pushUndo();
    set((state) => ({
      deck: {
        ...state.deck,
        theme: {
          ...state.deck.theme,
          ...patch,
          // Explicit preset switch clears stale custom palette unless patch provides one
          palette: patch.palette !== undefined
            ? patch.palette
            : patch.presetId !== undefined
              ? undefined
              : state.deck.theme.palette,
          typography: patch.typography
            ? { ...state.deck.theme.typography, ...patch.typography }
            : state.deck.theme.typography,
        },
        updatedAt: Date.now(),
      },
    }));
    void get().persistNow('autosave', true);
  },

  setReferenceImages: (referenceImages) =>
    set((state) => ({ deck: { ...state.deck, referenceImages: referenceImages.slice(0, 5) } })),
  addReferenceImages: (images) =>
    set((state) => ({
      deck: {
        ...state.deck,
        referenceImages: [...state.deck.referenceImages, ...images].slice(0, 5),
      },
    })),
  removeReferenceImage: (id) =>
    set((state) => ({
      deck: {
        ...state.deck,
        referenceImages: state.deck.referenceImages.filter((item) => item.id !== id),
      },
    })),

  setAgentSession: (binding) =>
    set((state) => ({
      deck: {
        ...state.deck,
        agentSession: { ...state.deck.agentSession, ...binding },
        updatedAt: Date.now(),
      },
    })),

  updateOutlineCard: (id, patch) => {
    get().pushUndo();
    set((state) => ({
      deck: {
        ...state.deck,
        outline: state.deck.outline.map((card) => (card.id === id ? { ...card, ...patch } : card)),
        updatedAt: Date.now(),
      },
    }));
    void get().persistNow('autosave', true);
  },

  addOutlineCard: (afterId) => {
    get().pushUndo();
    set((state) => {
      const existingNums = state.deck.outline.map((c) => Number(c.slide_id.replace('slide-', '')) || 0);
      const nextNum = Math.max(0, ...existingNums, state.deck.slides.length) + 1;
      const card = createOutlineCard(nextNum, `第 ${state.deck.outline.length + 1} 页核心内容`, 'bento-grid');
      const outline = [...state.deck.outline];
      const insertAt = afterId ? outline.findIndex((c) => c.id === afterId) + 1 : outline.length;
      outline.splice(insertAt > 0 ? insertAt : outline.length, 0, card);
      return {
        deck: {
          ...state.deck,
          outline,
          slide_order: outline.map((c) => c.slide_id),
          status: state.deck.slides.length ? state.deck.status : 'outline_ready',
          updatedAt: Date.now(),
        },
      };
    });
    void get().persistNow('autosave', true);
  },

  deleteOutlineCard: (id) => {
    get().pushUndo();
    set((state) => {
      const outline = state.deck.outline.filter((c) => c.id !== id);
      return {
        deck: {
          ...state.deck,
          outline,
          slide_order: outline.map((c) => c.slide_id),
          updatedAt: Date.now(),
        },
      };
    });
    void get().persistNow('autosave', true);
  },

  reorderOutline: (fromIndex, toIndex) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
    get().pushUndo();
    set((state) => {
      const outline = [...state.deck.outline];
      if (fromIndex >= outline.length || toIndex >= outline.length) return state;
      const [moved] = outline.splice(fromIndex, 1);
      outline.splice(toIndex, 0, moved);
      return {
        deck: {
          ...state.deck,
          outline,
          slide_order: outline.map((c) => c.slide_id),
          updatedAt: Date.now(),
        },
      };
    });
    void get().persistNow('autosave', true);
  },

  selectSlide: (activeSlideId) => set({ activeSlideId, selectedBlockId: '' }),
  selectBlock: (selectedBlockId) => set({ selectedBlockId }),
  toggleSlideMultiSelect: (slideId) =>
    set((state) => ({
      selectedSlideIds: state.selectedSlideIds.includes(slideId)
        ? state.selectedSlideIds.filter((id) => id !== slideId)
        : [...state.selectedSlideIds, slideId],
    })),
  clearMultiSelect: () => set({ selectedSlideIds: [] }),

  addSlide: (layout = 'bento-grid', afterSlideId) => {
    get().pushUndo();
    set((state) => {
      const maxNum = state.deck.slides.reduce(
        (max, s) => Math.max(max, Number(s.id.replace('slide-', '')) || 0),
        0,
      );
      const slide = createSlideForLayout(layout, maxNum + 1);
      const slides = [...state.deck.slides, slide];
      const order = [...state.deck.slide_order];
      const insertAt = afterSlideId ? order.indexOf(afterSlideId) + 1 : order.length;
      order.splice(insertAt > 0 ? insertAt : order.length, 0, slide.id);
      const outlineCard: OutlineCard = {
        id: `outline-${slide.id}`,
        slide_id: slide.id,
        title: slide.title,
        bullets: [],
        layoutHint: layout,
      };
      return {
        deck: {
          ...state.deck,
          status: 'complete',
          slides,
          slide_order: order,
          outline: [...state.deck.outline, outlineCard],
          updatedAt: Date.now(),
        },
        activeSlideId: slide.id,
        selectedBlockId: '',
        viewMode: 'canvas',
      };
    });
    void get().persistNow('manual', true);
  },

  duplicateSlide: (slideId) => {
    get().pushUndo();
    set((state) => {
      const original = state.deck.slides.find((s) => s.id === slideId);
      if (!original) return state;
      const maxNum = state.deck.slides.reduce(
        (max, s) => Math.max(max, Number(s.id.replace('slide-', '')) || 0),
        0,
      );
      const newId = formatSlideId(maxNum + 1);
      const cloned: SlideNode = {
        ...cloneDeep(original),
        id: newId,
        blocks: (original.blocks || []).map((b) => ({ ...cloneDeep(b), id: uid(b.type) })),
      };
      const order = [...state.deck.slide_order];
      const idx = order.indexOf(slideId);
      order.splice(idx >= 0 ? idx + 1 : order.length, 0, newId);
      const outline = [
        ...state.deck.outline,
        {
          id: `outline-${newId}`,
          slide_id: newId,
          title: cloned.title,
          bullets: [],
          layoutHint: cloned.layout,
        },
      ];
      return {
        deck: { ...state.deck, slides: [...state.deck.slides, cloned], slide_order: order, outline, updatedAt: Date.now() },
        activeSlideId: newId,
        selectedBlockId: '',
      };
    });
    void get().persistNow('manual', true);
  },

  deleteSlide: (slideId) => {
    get().pushUndo();
    set((state) => {
      const slides = state.deck.slides.filter((s) => s.id !== slideId);
      const slide_order = state.deck.slide_order.filter((id) => id !== slideId);
      const outline = state.deck.outline.filter((c) => c.slide_id !== slideId);
      const activeSlideId = state.activeSlideId === slideId ? slide_order[0] || slides[0]?.id || '' : state.activeSlideId;
      return {
        deck: { ...state.deck, slides, slide_order, outline, updatedAt: Date.now() },
        activeSlideId,
        selectedBlockId: '',
        selectedSlideIds: state.selectedSlideIds.filter((id) => id !== slideId),
      };
    });
    void get().persistNow('manual', true);
  },

  deleteSelectedSlides: () => {
    const ids = new Set(get().selectedSlideIds);
    if (!ids.size) return;
    get().pushUndo();
    set((state) => {
      const slides = state.deck.slides.filter((s) => !ids.has(s.id));
      const slide_order = state.deck.slide_order.filter((id) => !ids.has(id));
      const outline = state.deck.outline.filter((c) => !ids.has(c.slide_id));
      return {
        deck: { ...state.deck, slides, slide_order, outline, updatedAt: Date.now() },
        activeSlideId: ids.has(state.activeSlideId) ? slide_order[0] || slides[0]?.id || '' : state.activeSlideId,
        selectedSlideIds: [],
        selectedBlockId: '',
      };
    });
    void get().persistNow('manual', true);
  },

  reorderSlides: (fromId, toId) => {
    if (fromId === toId) return;
    get().pushUndo();
    set((state) => {
      const order = [...state.deck.slide_order];
      const fromIdx = order.indexOf(fromId);
      const toIdx = order.indexOf(toId);
      if (fromIdx < 0 || toIdx < 0) return state;
      const [moved] = order.splice(fromIdx, 1);
      order.splice(toIdx, 0, moved);
      const outlineById = new Map(state.deck.outline.map((c) => [c.slide_id, c]));
      const outline = order.map((id) => outlineById.get(id)).filter((c): c is OutlineCard => Boolean(c));
      return {
        deck: { ...state.deck, slide_order: order, outline: outline.length ? outline : state.deck.outline, updatedAt: Date.now() },
      };
    });
    void get().persistNow('autosave', true);
  },

  updateSlide: (slideId, patch, recordUndo = true) => {
    if (recordUndo) get().pushUndo();
    set((state) => ({
      deck: {
        ...state.deck,
        slides: state.deck.slides.map((s) => (s.id === slideId ? { ...s, ...patch } : s)),
        updatedAt: Date.now(),
      },
    }));
    void get().persistNow('autosave', true);
  },

  toggleSlideInvertColorMode: (slideId) => {
    get().pushUndo();
    set((state) => {
      const baseMode = state.deck.theme.colorMode || 'light';
      return {
        deck: {
          ...state.deck,
          slides: state.deck.slides.map((slide) => {
            if (slide.id !== slideId) return slide;
            const current = slide.styleOverride?.colorMode || baseMode;
            const nextMode = current === 'dark' ? 'light' : 'dark';
            return {
              ...slide,
              styleOverride: nextMode === baseMode
                ? (slide.styleOverride ? { ...slide.styleOverride, colorMode: undefined } : undefined)
                : { ...slide.styleOverride, colorMode: nextMode },
            };
          }),
          updatedAt: Date.now(),
        },
      };
    });
    void get().persistNow('autosave', true);
  },

  invertSelectedSlidesColorMode: () => {
    const ids = new Set(get().selectedSlideIds);
    if (!ids.size) return;
    get().pushUndo();
    set((state) => {
      const baseMode = state.deck.theme.colorMode || 'light';
      const inverted = baseMode === 'dark' ? 'light' : 'dark';
      return {
        deck: {
          ...state.deck,
          slides: state.deck.slides.map((slide) =>
            ids.has(slide.id)
              ? { ...slide, styleOverride: { ...slide.styleOverride, colorMode: inverted } }
              : slide,
          ),
          updatedAt: Date.now(),
        },
      };
    });
    void get().persistNow('autosave', true);
  },

  switchSlideLayout: (slideId, layout) => {
    get().pushUndo();
    set((state) => ({
      deck: {
        ...state.deck,
        slides: state.deck.slides.map((slide) =>
          slide.id === slideId ? { ...slide, layout: layout as SlideLayoutId } : slide,
        ),
        updatedAt: Date.now(),
      },
    }));
    void get().persistNow('autosave', true);
  },

  addBlock: (slideId, block) => {
    get().pushUndo();
    set((state) => ({
      deck: {
        ...state.deck,
        slides: state.deck.slides.map((slide) =>
          slide.id === slideId ? { ...slide, blocks: [...(slide.blocks || []), block] } : slide,
        ),
        updatedAt: Date.now(),
      },
      selectedBlockId: block.id,
    }));
    void get().persistNow('autosave', true);
  },

  updateBlock: (slideId, blockId, patch, recordUndo = true) => {
    if (recordUndo) get().pushUndo();
    set((state) => ({
      deck: {
        ...state.deck,
        slides: state.deck.slides.map((slide) =>
          slide.id !== slideId
            ? slide
            : {
                ...slide,
                blocks: slide.blocks.map((block) =>
                  block.id === blockId ? ({ ...block, ...patch } as ContentBlock) : block,
                ),
              },
        ),
        updatedAt: Date.now(),
      },
    }));
    void get().persistNow('autosave', true);
  },

  deleteBlock: (slideId, blockId) => {
    get().pushUndo();
    set((state) => ({
      deck: {
        ...state.deck,
        slides: state.deck.slides.map((slide) =>
          slide.id === slideId
            ? { ...slide, blocks: slide.blocks.filter((b) => b.id !== blockId) }
            : slide,
        ),
        updatedAt: Date.now(),
      },
      selectedBlockId: state.selectedBlockId === blockId ? '' : state.selectedBlockId,
    }));
    void get().persistNow('autosave', true);
  },

  moveBlock: (slideId, blockId, direction) => {
    get().pushUndo();
    set((state) => ({
      deck: {
        ...state.deck,
        slides: state.deck.slides.map((slide) => {
          if (slide.id !== slideId) return slide;
          const blocks = [...slide.blocks];
          const idx = blocks.findIndex((b) => b.id === blockId);
          const next = idx + direction;
          if (idx < 0 || next < 0 || next >= blocks.length) return slide;
          const [moved] = blocks.splice(idx, 1);
          blocks.splice(next, 0, moved);
          return { ...slide, blocks };
        }),
        updatedAt: Date.now(),
      },
    }));
    void get().persistNow('autosave', true);
  },

  setViewMode: (viewMode) => set({ viewMode }),
  setStageMode: (stageMode) => set({ stageMode }),
  setZoom: (zoom) => set({ zoom: Math.min(2, Math.max(0.25, Number(zoom.toFixed(2)))) }),
  setPan: (pan) => set({ pan }),
  resetViewTransform: () => set({ zoom: 1, pan: { x: 0, y: 0 } }),
  setNotesOpen: (notesOpen) => set({ notesOpen }),
  setHistoryOpen: (historyOpen) => set({ historyOpen }),
  setExportOpen: (exportOpen) => set({ exportOpen, exportFeedback: exportOpen ? null : get().exportFeedback }),
  setExportFormat: (exportFormat) => set({ exportFormat }),
  setExportBusy: (exportBusy) => set({ exportBusy }),
  setExportFeedback: (exportFeedback) => set({ exportFeedback }),
  openPresenter: (startIndex) => {
    const ordered = getOrderedSlides(get().deck);
    if (!ordered.length) return;
    const activeIdx = Math.max(0, ordered.findIndex((s) => s.id === get().activeSlideId));
    set({
      presenterOpen: true,
      presenterIndex: startIndex !== undefined ? Math.max(0, Math.min(ordered.length - 1, startIndex)) : activeIdx,
    });
  },
  closePresenter: () => set({ presenterOpen: false }),
  setPresenterIndex: (index) => {
    const ordered = getOrderedSlides(get().deck);
    if (!ordered.length) return;
    const clamped = Math.max(0, Math.min(ordered.length - 1, index));
    set({ presenterIndex: clamped, activeSlideId: ordered[clamped].id });
  },
  setPresenterNotesView: (presenterNotesView) => set({ presenterNotesView }),
  setPresenterTransition: (presenterTransition) => set({ presenterTransition }),
  openCommandBar: (scope, slideId, blockId) =>
    set({ commandBar: { open: true, scope, slideId: slideId || get().activeSlideId, blockId } }),
  closeCommandBar: () => set({ commandBar: { open: false, scope: 'slide' } }),
  setStatusMessage: (statusMessage) => set({ statusMessage }),
  setBusy: (busy) => set({ busy }),
  setGeneration: (patch) => set((state) => ({ generation: { ...state.generation, ...patch } })),
  pushStreamEntry: (entry) =>
    set((state) => ({
      generation: {
        ...state.generation,
        events: [
          ...state.generation.events.slice(-49),
          { id: uid('evt'), timestamp: Date.now(), ...entry },
        ],
      },
    })),
  setLayoutAudit: (layoutAudit) => set({ layoutAudit }),
  cacheImage: (src, dataUrl) =>
    set((state) => ({ imageCache: { ...state.imageCache, [src]: dataUrl } })),
  showToast: (message, tone = 'info') => set({ toast: { id: Date.now(), message, tone } }),
  clearToast: () => set({ toast: null }),
}));

const orderedSlidesCache = new WeakMap<
  DeckSnapshot,
  { slides: SlideNode[]; slide_order: string[]; result: SlideNode[] }
>();

export function selectOrderedSlides(state: DeckStudioStore): SlideNode[] {
  const deck = state.deck;
  const cached = orderedSlidesCache.get(deck);
  if (cached && cached.slides === deck.slides && cached.slide_order === deck.slide_order) {
    return cached.result;
  }
  const result = getOrderedSlides(deck);
  orderedSlidesCache.set(deck, {
    slides: deck.slides,
    slide_order: deck.slide_order,
    result,
  });
  return result;
}
