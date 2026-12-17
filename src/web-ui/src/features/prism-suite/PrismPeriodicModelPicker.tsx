import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, ChevronLeft, ChevronRight, Grid2x2, RotateCcw, Volume2, VolumeX } from 'lucide-react';
import { usePrismSuite } from './usePrismSuite';
import { loadPeriodic2DModules, loadPeriodic3DModules } from './vendorLoader';
import './PrismPeriodicModelPicker.scss';

export interface PrismPeriodicModelItem {
  id: string;
  modelName: string;
  providerName: string;
  disabled?: boolean;
}

export interface PrismPeriodicModelGroup {
  key: string;
  providerName: string;
  models: ReadonlyArray<{
    id: string;
    modelName: string;
    disabled?: boolean;
  }>;
}

export interface PrismPeriodicModelPickerProps {
  groups: readonly PrismPeriodicModelGroup[];
  selectedModelId?: string;
  mode: '2d' | '3d';
  disabled?: boolean;
  onModeChange: (mode: '2d' | '3d') => void;
  onSelectModel: (modelId: string) => void;
}

interface FlatFlintModel {
  id: string;
  label: string;
  modelName: string;
  providerName: string;
  disabled?: boolean;
}

function deriveBadgeCode(modelName: string, providerName: string): string {
  const raw = `${modelName} ${providerName}`.toLowerCase();
  if (raw.includes('orchestrator')) return 'OR';
  if (raw.includes('opus')) return 'OP';
  if (raw.includes('sonnet')) return 'SN';
  if (raw.includes('haiku')) return 'HK';
  if (raw.includes('claude')) return 'CL';
  if (raw.includes('flash')) return 'FL';
  if (raw.includes('codex')) return 'CX';
  if (raw.includes('gpt') || raw.includes('openai')) return 'GP';
  if (raw.includes('gemini')) return 'Ge';
  if (raw.includes('deepseek')) return 'DS';
  if (raw.includes('qwen')) return 'QW';
  if (raw.includes('glm') || raw.includes('zhipu')) return 'GL';
  if (raw.includes('kimi') || raw.includes('moonshot')) return 'KM';
  if (raw.includes('minimax')) return 'MM';
  if (raw.includes('grok')) return 'GK';
  if (raw.includes('llama')) return 'LM';
  const letters = modelName.replace(/[^a-zA-Z]/g, '');
  if (letters.length >= 2) return `${letters[0].toUpperCase()}${letters[1].toUpperCase()}`;
  return 'AI';
}

function deriveAuxFamily(modelName: string, providerName: string, id = ''): string {
  const raw = `${id} ${modelName} ${providerName}`.toLowerCase();
  if (raw.includes('orchestrator')) return 'orch';
  if (raw.includes('claude') || raw.includes('opus') || raw.includes('sonnet') || raw.includes('haiku')) return 'claude';
  if (raw.includes('gemini') || raw.includes('flash')) return 'gemini';
  if (raw.includes('gpt') || raw.includes('openai') || raw.includes('codex')) return 'gpt';
  return 'other';
}

function formatCompactAuxLabel(rawName: string): string {
  const cleaned = rawName
    .replace(/^(anthropic|google|openai|deepseek|qwen|zhipu)\//i, '')
    .trim();
  // "Orchestrator (Neon)" -> "Orch · Neon" so sibling orchestrators are immediately distinguishable.
  const orchVariant = cleaned.match(/^orchestrator\s*\(([^)]+)\)$/i);
  if (orchVariant?.[1]) {
    return `Orch · ${orchVariant[1].trim()}`;
  }
  // "Claude Opus 5.5" -> "Opus 5.5", "Claude Sonnet 5.5" -> "Sonnet 5.5"
  const claudeModel = cleaned.match(/^claude\s+(.+)$/i);
  if (claudeModel?.[1]) {
    const trimmed = claudeModel[1].trim();
    return trimmed.length > 18 ? `${trimmed.slice(0, 17).trimEnd()}…` : trimmed;
  }
  if (cleaned.length > 18) {
    return `${cleaned.slice(0, 17).trimEnd()}…`;
  }
  return cleaned;
}

function deriveOledAuxId(modelName: string, providerName: string): string {
  const raw = `${modelName} ${providerName}`.toLowerCase();
  if (raw.includes('claude') || raw.includes('opus') || raw.includes('sonnet') || raw.includes('haiku')) return 'claude';
  if (raw.includes('flash')) return 'flash';
  if (raw.includes('gpt') || raw.includes('openai') || raw.includes('codex')) return 'gpt';
  if (raw.includes('orchestrator')) return 'orchestrator';
  return 'gpt';
}

function buildCatalogMapping(catalog: any, flatModels: FlatFlintModel[]) {
  const modelOptions = flatModels.map((m) => ({
    id: m.id,
    value: m.id,
    modelId: m.id,
    label: m.modelName,
    providerName: m.providerName,
    disabled: m.disabled,
  }));

  const matchedElements = typeof catalog?.matchGoogleElementModels === 'function'
    ? catalog.matchGoogleElementModels(modelOptions, null)
    : [];
  const availableByZ: Map<number, any> = matchedElements?.byZ instanceof Map
    ? matchedElements.byZ
    : new Map();

  const claimedIds = new Set<string>();
  availableByZ.forEach((entry: any) => {
    if (entry?.defaultOption?.id) claimedIds.add(entry.defaultOption.id);
    if (Array.isArray(entry?.levels)) {
      for (const lv of entry.levels) {
        if (lv?.option?.id) claimedIds.add(lv.option.id);
      }
    }
  });

  const matchedAux = typeof catalog?.matchHostAuxModels === 'function'
    ? catalog.matchHostAuxModels(modelOptions, null, null, { zh: true })
    : null;
  const rawAuxList: any[] = Array.isArray(matchedAux?.allAuxModels)
    ? matchedAux.allAuxModels
        .filter((s: any) => s && s.available && s.id && !String(s.id).startsWith('blind-'))
        .map((s: any) => {
          const originalLabel = s.defaultOption?.label || s.title || s.shortLabel || s.id;
          const compactLabel = formatCompactAuxLabel(String(originalLabel));
          const normalizedCode = deriveBadgeCode(String(originalLabel), s.defaultOption?.providerName || '');
          return {
            ...s,
            badgeCode: normalizedCode,
            shortLabel: compactLabel,
            auxFamily: deriveAuxFamily(String(originalLabel), s.defaultOption?.providerName || '', String(s.id)),
          };
        })
    : [];

  for (const aux of rawAuxList) {
    if (aux?.defaultOption?.id) claimedIds.add(aux.defaultOption.id);
    if (Array.isArray(aux?.levels)) {
      for (const lv of aux.levels) {
        if (lv?.option?.id) claimedIds.add(lv.option.id);
      }
    }
  }

  // Ensure EVERY Flint model (DeepSeek, GLM, Qwen, Gemini Pro without element codename, custom models)
  // is mapped onto an available Aux slot so zero models are ever hidden.
  const extraAux: any[] = [];
  for (const m of flatModels) {
    if (claimedIds.has(m.id)) continue;
    const shortName = m.modelName.replace(/^(anthropic|google|openai|deepseek|qwen|zhipu)\//i, '').trim();
    const badgeCode = deriveBadgeCode(m.modelName, m.providerName);
    const opt = {
      id: m.id,
      value: m.id,
      modelId: m.id,
      label: m.modelName,
      providerName: m.providerName,
    };
    extraAux.push({
      id: `flint-${m.id}`,
      oledAuxId: deriveOledAuxId(m.modelName, m.providerName),
      auxFamily: deriveAuxFamily(m.modelName, m.providerName, m.id),
      available: !m.disabled,
      orchLocked: false,
      title: shortName,
      shortLabel: formatCompactAuxLabel(shortName),
      badgeCode,
      roleTag: m.providerName.toUpperCase().slice(0, 10),
      nativeDescription: `${m.providerName} · ${m.modelName}`,
      defaultOption: opt,
      levels: [{ effort: 'medium', label: 'Default', option: opt }],
    });
  }

  const effectiveAuxAll = [...rawAuxList, ...extraAux].map((slot, index) => ({
    ...slot,
    slotIndex: index % 6,
  }));

  return { availableByZ, effectiveAuxAll };
}

function resolveOptionIdFromEntry(entry: any, preferredEffort?: string): string | null {
  if (!entry) return null;
  if (preferredEffort && Array.isArray(entry.levels)) {
    const exact = entry.levels.find((lv: any) => lv?.effort === preferredEffort && lv?.option?.id);
    if (exact) return exact.option.id;
  }
  if (entry.defaultOption?.id) return entry.defaultOption.id;
  if (Array.isArray(entry.levels)) {
    const first = entry.levels.find((lv: any) => lv?.option?.id);
    if (first) return first.option.id;
  }
  return null;
}

function findSelectedCoords(
  selectedModelId: string | undefined,
  availableByZ: Map<number, any>,
  effectiveAuxAll: any[],
): { selectedZ: number | null; selectedAuxIndex: number | null; selectedEffort: string } {
  if (!selectedModelId) return { selectedZ: null, selectedAuxIndex: null, selectedEffort: '' };

  for (const [z, entry] of availableByZ.entries()) {
    if (entry?.defaultOption?.id === selectedModelId) {
      return { selectedZ: z, selectedAuxIndex: null, selectedEffort: entry.levels?.[entry.levels.length - 1]?.effort || '' };
    }
    if (Array.isArray(entry?.levels)) {
      const hit = entry.levels.find((lv: any) => lv?.option?.id === selectedModelId);
      if (hit) return { selectedZ: z, selectedAuxIndex: null, selectedEffort: hit.effort || '' };
    }
  }

  for (let i = 0; i < effectiveAuxAll.length; i += 1) {
    const slot = effectiveAuxAll[i];
    if (slot?.defaultOption?.id === selectedModelId) {
      return { selectedZ: null, selectedAuxIndex: i, selectedEffort: slot.levels?.[slot.levels.length - 1]?.effort || '' };
    }
    if (Array.isArray(slot?.levels)) {
      const hit = slot.levels.find((lv: any) => lv?.option?.id === selectedModelId);
      if (hit) return { selectedZ: null, selectedAuxIndex: i, selectedEffort: hit.effort || '' };
    }
  }

  return { selectedZ: null, selectedAuxIndex: null, selectedEffort: '' };
}

function buildThemeProfile(appearanceId: string | null, isDark: boolean, accentTone: string) {
  const isWarm = appearanceId === 'flint-prism-warm' || appearanceId === 'flint-prism-alabaster';
  const kitId = isDark
    ? (isWarm ? 'warm-dark' : 'obsidian-dark')
    : (isWarm ? 'alabaster-light' : 'crystal-light');
  const primaryHex =
    accentTone === 'cobalt' ? (isDark ? '#669DF6' : '#2563EB') :
    accentTone === 'iris' ? (isDark ? '#A58AF8' : '#7C3AED') :
    accentTone === 'amber' ? (isDark ? '#F2B84B' : '#D97706') :
    accentTone === 'mono' ? (isDark ? '#D4D7E0' : '#334155') :
    kitId === 'warm-dark' ? '#D97757' :
    kitId === 'alabaster-light' ? '#B45309' :
    kitId === 'crystal-light' ? '#2563EB' : '#669DF6';

  return {
    id: kitId,
    theme: isDark ? 'dark' : 'light',
    isLight: !isDark,
    palette: isWarm ? 'warm' : 'obsidian',
    lightPreset: appearanceId === 'flint-prism-alabaster' ? 'alabaster' : 'crystal',
    accent: accentTone || 'follow',
    isMono: accentTone === 'mono',
    corners: 'balanced',
    primaryHex,
  };
}

/**
 * 1:1 Obsidian Prism Periodic Table Model Picker (Ch8).
 * - 2D Mode (default): vendored `periodic-2d-view.js` + `periodic-2d-style.js` + `model-catalog.js`
 * - 3D Mode: vendored `keyboard-3d-gl.js` + `pbr-grain-assets.js` + `oled-cyber-screen.js` + `audio-fx.js`
 * Strictly gated to Flint Prism Optical themes.
 */
export const PrismPeriodicModelPicker: React.FC<PrismPeriodicModelPickerProps> = ({
  groups,
  selectedModelId,
  mode,
  disabled = false,
  onModeChange,
  onSelectModel,
}) => {
  const { appearanceId, isDarkMode, prefs } = usePrismSuite();
  const host2dRef = useRef<HTMLDivElement>(null);
  const canvas3dRef = useRef<HTMLCanvasElement>(null);
  const stage3dRef = useRef<HTMLDivElement>(null);
  const renderer3dRef = useRef<any>(null);
  const audio3dRef = useRef<any>(null);

  const [soundOn, setSoundOn] = useState(true);
  const [auxPage, setAuxPage] = useState(0);
  const [auxPageCount, setAuxPageCount] = useState(1);
  const [hoveredPreview, setHoveredPreview] = useState<{ symbol: string; title: string; subtitle: string } | null>(null);
  const [webglReady, setWebglReady] = useState(true);

  const flatModels = useMemo<FlatFlintModel[]>(() => {
    const out: FlatFlintModel[] = [];
    for (const group of groups) {
      for (const model of group.models) {
        out.push({
          id: model.id,
          label: model.modelName,
          modelName: model.modelName,
          providerName: group.providerName,
          disabled: model.disabled,
        });
      }
    }
    return out;
  }, [groups]);

  const activeFallbackPreview = useMemo(() => {
    const selected = flatModels.find((m) => m.id === selectedModelId) ?? flatModels[0] ?? null;
    if (!selected) return null;
    return {
      symbol: deriveBadgeCode(selected.modelName, selected.providerName),
      title: selected.modelName,
      subtitle: selected.providerName,
    };
  }, [flatModels, selectedModelId]);

  const themeProfile = useMemo(
    () => buildThemeProfile(appearanceId ?? null, isDarkMode, prefs.accentTone),
    [appearanceId, isDarkMode, prefs.accentTone],
  );

  // Live refs so mounted 2D view & 3D WebGL2 renderer sync incrementally without thrashing or leaking listeners.
  const soundOnRef = useRef(soundOn);
  soundOnRef.current = soundOn;
  const onSelectModelRef = useRef(onSelectModel);
  onSelectModelRef.current = onSelectModel;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const flatModelsRef = useRef(flatModels);
  flatModelsRef.current = flatModels;
  const selectedModelIdRef = useRef(selectedModelId);
  selectedModelIdRef.current = selectedModelId;
  const themeProfileRef = useRef(themeProfile);
  themeProfileRef.current = themeProfile;
  const auxPageRef = useRef(auxPage);
  auxPageRef.current = auxPage;

  const sync2dRef = useRef<(() => void) | null>(null);
  const sync3dRef = useRef<(() => void) | null>(null);

  // =========================================================================
  // 2D MODE: Vendored periodic-2d-view.js + periodic-2d-style.js
  // Mounted once when `mode === '2d'`, updated incrementally via `sync2dRef`.
  // =========================================================================
  useEffect(() => {
    if (mode !== '2d') {
      sync2dRef.current = null;
      return undefined;
    }
    const host = host2dRef.current;
    if (!host) return undefined;

    let disposed = false;
    let view: any = null;
    let catalogRef: any = null;
    let availableByZ: Map<number, any> = new Map();
    let effectiveAuxAll: any[] = [];
    let selZ: number | null = null;
    let selAux: number | null = null;
    let hovZ: number | null = null;
    let hovAux: number | null = null;
    const effByZ = new Map<number, string>();
    const effByAux = new Map<number, string>();

    const rebuildCatalog = () => {
      if (!catalogRef) return;
      const mapped = buildCatalogMapping(catalogRef, flatModelsRef.current);
      availableByZ = mapped.availableByZ;
      effectiveAuxAll = mapped.effectiveAuxAll;
      const coords = findSelectedCoords(selectedModelIdRef.current, availableByZ, effectiveAuxAll);
      selZ = coords.selectedZ;
      selAux = coords.selectedAuxIndex;
      if (selZ !== null && coords.selectedEffort) effByZ.set(selZ, coords.selectedEffort);
      if (selAux !== null && coords.selectedEffort) effByAux.set(selAux, coords.selectedEffort);
    };

    const syncNow = (refreshCatalog = false) => {
      if (disposed || !view) return;
      if (refreshCatalog) rebuildCatalog();
      view.sync({
        lang: 'zh-CN',
        profile: themeProfileRef.current,
        motionTier: 'ultra',
        availableByZ,
        fullAvailableByZ: availableByZ,
        effectiveAuxAll,
        orchLatched: false,
        selectedZ: selZ,
        selectedAuxIndex: selAux,
        hoveredZ: hovZ,
        hoveredAuxIndex: hovAux,
        telemetry: null,
        compactTier: host.clientWidth > 0 && host.clientWidth < 520 ? 'narrow' : 'wide',
        shortViewport: false,
        getEffortForZ: (z: number, e: any) =>
          effByZ.get(z) || e?.levels?.[e.levels.length - 1]?.effort || '',
        getEffortForAux: (idx: number, s: any) =>
          effByAux.get(idx) || s?.levels?.[s.levels.length - 1]?.effort || '',
        resolveAuxCode: (_id: string, title?: string) => {
          const slot = effectiveAuxAll.find((a) => a.id === _id);
          return slot?.badgeCode || deriveBadgeCode(title || _id, '');
        },
      });
    };

    sync2dRef.current = () => syncNow(true);

    void loadPeriodic2DModules()
      .then(({ catalog, styleApi, viewApi }) => {
        if (disposed || !catalog || !styleApi || !viewApi?.createPeriodic2dView) return;
        catalogRef = catalog;
        styleApi.ensureStyles?.(document);
        rebuildCatalog();

        view = viewApi.createPeriodic2dView({
          doc: document,
          root: window,
          catalog,
          styleApi,
          callbacks: {
            onElementHover: (z: number) => {
              hovZ = z;
              hovAux = null;
              syncNow(false);
            },
            onAuxHover: (idx: number) => {
              hovAux = idx;
              hovZ = null;
              syncNow(false);
            },
            onHoverClear: () => {
              hovZ = null;
              hovAux = null;
              syncNow(false);
            },
            onElementClick: (z: number) => {
              if (disabledRef.current) return;
              const entry = availableByZ.get(z);
              if (!entry) return;
              const id = resolveOptionIdFromEntry(entry, effByZ.get(z));
              if (!id) return;
              selZ = z;
              selAux = null;
              view?.triggerSelectFx?.('cell', z);
              syncNow(false);
              onSelectModelRef.current(id);
            },
            onAuxClick: (idx: number) => {
              if (disabledRef.current) return;
              const slot = effectiveAuxAll[idx];
              if (!slot || !slot.available) return;
              const id = resolveOptionIdFromEntry(slot, effByAux.get(idx));
              if (!id) return;
              selAux = idx;
              selZ = null;
              view?.triggerSelectFx?.('aux', idx);
              syncNow(false);
              onSelectModelRef.current(id);
            },
            onEffortClick: (code: string) => {
              if (disabledRef.current) return;
              if (hovZ !== null && availableByZ.has(hovZ)) {
                effByZ.set(hovZ, code);
                const id = resolveOptionIdFromEntry(availableByZ.get(hovZ), code);
                if (id) onSelectModelRef.current(id);
                syncNow(false);
              } else if (selZ !== null && availableByZ.has(selZ)) {
                effByZ.set(selZ, code);
                const id = resolveOptionIdFromEntry(availableByZ.get(selZ), code);
                if (id) onSelectModelRef.current(id);
                syncNow(false);
              } else if (selAux !== null && effectiveAuxAll[selAux]) {
                effByAux.set(selAux, code);
                const id = resolveOptionIdFromEntry(effectiveAuxAll[selAux], code);
                if (id) onSelectModelRef.current(id);
                syncNow(false);
              }
            },
            onClose: () => {
              // Dismiss handled by ModelSelector Escape / outside click
            },
          },
        });

        // Hide vendored close button (ModelSelector owns popover dismissal)
        const closeBtn = view.rootEl.querySelector('[data-testid="ag-pp-close-btn"]') as HTMLElement | null;
        if (closeBtn) closeBtn.style.display = 'none';

        view.rootEl.setAttribute('data-in-flow', '1');
        view.rootEl.setAttribute('data-open', '1');
        host.innerHTML = '';
        host.appendChild(view.rootEl);
        syncNow(false);
        view.triggerEnterFx?.();
      })
      .catch(() => {
        // Safe fallback in JSDOM
      });

    return () => {
      disposed = true;
      sync2dRef.current = null;
      try {
        view?.destroy?.();
      } catch {
        // ignore
      }
    };
  }, [mode]);

  useEffect(() => {
    if (mode === '2d') {
      sync2dRef.current?.();
    }
  }, [mode, flatModels, selectedModelId, themeProfile]);

  // =========================================================================
  // 3D MODE: Vendored keyboard-3d-gl.js + oled-cyber-screen.js + pbr-grain-assets.js + audio-fx.js
  // Mounted once when `mode === '3d'`, updated incrementally via `sync3dRef` (zero WebGL thrash, zero listener leaks).
  // =========================================================================
  useEffect(() => {
    if (mode !== '3d') {
      sync3dRef.current = null;
      return undefined;
    }
    const canvas = canvas3dRef.current;
    const stage = stage3dRef.current;
    if (!canvas || !stage) return undefined;

    let disposed = false;
    let renderer: any = null;
    let audioEngine: any = null;
    let catalogRef: any = null;
    let rafId = 0;
    let ro: ResizeObserver | null = null;
    let lastTs = performance.now();
    let detachPointerListeners: (() => void) | null = null;

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;

    let availableByZ: Map<number, any> = new Map();
    let effectiveAuxAll: any[] = [];
    let pageSlice: any[] = [];
    let clampedPage = 0;
    let totalPages = 1;
    let selZ: number | null = null;
    let selGlobalAux: number | null = null;
    let hovZ: number | null = null;
    let hovLocalAux: number | null = null;
    let pressedZ: number | null = null;
    let pressedLocalAux: number | null = null;
    let windowBlurred = typeof document !== 'undefined' && typeof document.hasFocus === 'function'
      ? !document.hasFocus()
      : false;

    const pauseLoop = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const wakeLoop = () => {
      if (disposed || rafId || document.hidden || windowBlurred) return;
      lastTs = performance.now();
      rafId = window.requestAnimationFrame(tick);
    };

    const tick = (now: number) => {
      rafId = 0;
      if (disposed || !renderer || document.hidden || windowBlurred) return;
      const dtMs = Math.min(50, Math.max(0, now - lastTs));
      lastTs = now;
      try {
        renderer.step(dtMs);
      } catch {
        return;
      }
      if (!renderer.isIdle?.()) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        pauseLoop();
      } else if (!disposed && !windowBlurred && renderer && !renderer.isIdle?.()) {
        wakeLoop();
      }
    };
    const onWindowBlur = () => {
      windowBlurred = true;
      pauseLoop();
    };
    const onWindowFocus = () => {
      windowBlurred = false;
      if (!disposed && !document.hidden && renderer && !renderer.isIdle?.()) {
        wakeLoop();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);

    const playClick = (kind: string) => {
      if (!soundOnRef.current || !audioEngine) return;
      try {
        audioEngine.playSound(kind);
      } catch {
        // ignore
      }
    };

    const rebuildCatalogAndPage = () => {
      if (!catalogRef) return;
      const mapped = buildCatalogMapping(catalogRef, flatModelsRef.current);
      availableByZ = mapped.availableByZ;
      effectiveAuxAll = mapped.effectiveAuxAll;
      totalPages = Math.max(1, Math.ceil(effectiveAuxAll.length / 6));
      clampedPage = Math.max(0, Math.min(auxPageRef.current, totalPages - 1));
      setAuxPageCount(totalPages);
      if (clampedPage !== auxPageRef.current) {
        setAuxPage(clampedPage);
      }
      pageSlice = effectiveAuxAll.slice(clampedPage * 6, clampedPage * 6 + 6);
      while (pageSlice.length < 6) {
        pageSlice.push({
          id: `blind-${pageSlice.length}`,
          available: false,
          shortLabel: 'EMPTY',
          title: 'Empty Slot',
          badgeCode: '--',
          roleTag: 'STANDBY',
        });
      }
      const coords = findSelectedCoords(selectedModelIdRef.current, availableByZ, effectiveAuxAll);
      selZ = coords.selectedZ;
      selGlobalAux = coords.selectedAuxIndex;
    };

    const buildDeckInfo = () => {
      if (!catalogRef) return null;
      const inspectLocalAux = hovLocalAux !== null
        ? hovLocalAux
        : (selGlobalAux !== null ? selGlobalAux - clampedPage * 6 : null);
      if (hovZ === null && inspectLocalAux !== null && inspectLocalAux >= 0 && inspectLocalAux < 6) {
        const aSlot = pageSlice[inspectLocalAux];
        if (aSlot && aSlot.available) {
          return {
            z: 0,
            lang: 'zh-CN',
            isAuxModel: true,
            auxId: aSlot.oledAuxId || aSlot.id,
            auxSlotId: aSlot.id,
            auxIndex: inspectLocalAux,
            badgeCode: aSlot.badgeCode || 'AX',
            badgeText: aSlot.badgeCode || 'AX',
            roleTag: aSlot.roleTag || 'MODEL',
            numLabel: aSlot.badgeCode || 'AX',
            groupCode: 'AUX',
            symbol: aSlot.shortLabel || aSlot.title,
            elementEn: aSlot.title,
            mass: '512K',
            title: aSlot.title,
            chemLabel: `${aSlot.badgeCode || 'AX'} · ${aSlot.title}`,
            subtitle: aSlot.nativeDescription || aSlot.title,
            isAvailable: true,
            effortTitle: '思考深度',
            levels: (aSlot.levels || []).map((lv: any) => ({ effort: lv.effort, label: lv.label })),
          };
        }
      }

      const inspectZ = hovZ ?? selZ ?? (availableByZ.size > 0 ? Array.from(availableByZ.keys())[0] : 6);
      const slot = catalogRef.SLOT_BY_Z?.get(inspectZ) || catalogRef.ELEMENTS_90?.[5];
      const avail = availableByZ.get(inspectZ);
      if (slot) {
        return {
          z: slot.z,
          lang: 'zh-CN',
          isAuxModel: false,
          badgeCode: `${slot.z}${slot.symbol}`,
          badgeText: `${slot.z}${slot.symbol}`,
          numLabel: slot.numLabel || String(slot.z),
          groupCode: String(slot.group || '').toUpperCase(),
          symbol: slot.symbol,
          elementEn: slot.name,
          mass: slot.mass,
          title: avail ? avail.baseName : `${slot.z} ${slot.symbol} · ${slot.zh || slot.name}`,
          chemLabel: `${slot.z} ${slot.symbol} · ${slot.zh || ''} ${slot.name}`,
          subtitle: avail ? `${slot.zh || slot.name} · 512K 上下文` : `IUPAC 第 ${slot.col} 族 · 未部署`,
          isAvailable: Boolean(avail),
          unreleasedText: avail ? '' : '未配置该元素模型',
          effortTitle: '思考深度',
          levels: avail ? (avail.levels || []).map((lv: any) => ({ effort: lv.effort, label: lv.label })) : [],
        };
      }
      return null;
    };

    const sync3dState = (refreshCatalog = false) => {
      if (disposed || !renderer) return;
      if (refreshCatalog) rebuildCatalogAndPage();
      const localSelAux = selGlobalAux !== null && selGlobalAux >= clampedPage * 6 && selGlobalAux < clampedPage * 6 + 6
        ? selGlobalAux - clampedPage * 6
        : null;
      const dInfo = buildDeckInfo();
      if (dInfo) {
        setHoveredPreview({
          symbol: dInfo.badgeCode || dInfo.symbol || 'AI',
          title: dInfo.title || dInfo.elementEn || '',
          subtitle: dInfo.subtitle || '',
        });
      }
      renderer.setState({
        themeProfile: themeProfileRef.current,
        stageMode: 'drawer',
        paused: false,
        orchLatched: false,
        availableByZ,
        selectedZ: selZ,
        hoveredZ: hovZ,
        pressedZ,
        auxModels: pageSlice,
        auxPage: clampedPage,
        auxPageCount: totalPages,
        selectedAuxIndex: localSelAux,
        hoveredAuxIndex: hovLocalAux,
        pressedAuxIndex: pressedLocalAux,
        deckInfo: dInfo,
        hardwareState: { muted: !soundOnRef.current },
        topControls: { muted: !soundOnRef.current },
        reducedMotion,
      });
      wakeLoop();
    };

    sync3dRef.current = () => sync3dState(true);

    void loadPeriodic3DModules()
      .then(({ catalog, audioFx, kb3d }) => {
        if (disposed || !catalog || !kb3d?.createKeyboard3DRenderer) {
          if (!disposed) setWebglReady(false);
          return;
        }

        catalogRef = catalog;
        rebuildCatalogAndPage();

        audioEngine = typeof audioFx?.createAudioFxEngine === 'function'
          ? audioFx.createAudioFxEngine({ root: window, doc: document })
          : null;
        audio3dRef.current = audioEngine;

        renderer = kb3d.createKeyboard3DRenderer({
          canvas,
          doc: document,
          root: window,
          slots: catalog.ELEMENTS_90,
          enableAuxPad: true,
          onWakeFrame: wakeLoop,
        });

        if (!renderer || renderer.getRendererMode?.() === 'none') {
          if (!disposed) setWebglReady(false);
          return;
        }
        setWebglReady(true);
        renderer3dRef.current = renderer;

        const resizeCanvas = () => {
          if (disposed || !renderer) return;
          const rect = stage.getBoundingClientRect();
          const w = Math.max(320, Math.floor(rect.width));
          const h = Math.max(240, Math.floor(rect.height));
          renderer.resize?.(w, h, Math.min(2, window.devicePixelRatio || 1));
          renderer.syncCanvasBounds?.();
          wakeLoop();
        };

        resizeCanvas();
        sync3dState(false);
        renderer.triggerIntroWake?.();
        wakeLoop();

        if (typeof ResizeObserver === 'function') {
          ro = new ResizeObserver(resizeCanvas);
          ro.observe(stage);
        }

        // Pointer interaction: hover highlight, click pick, drag orbit, 3D hardware controls
        let dragging = false;
        let dragMoved = false;
        let downX = 0;
        let downY = 0;
        let lastX = 0;
        let lastY = 0;

        const onPointerDown = (ev: PointerEvent) => {
          if (ev.button !== 0 || disposed || !renderer) return;
          downX = lastX = ev.clientX;
          downY = lastY = ev.clientY;
          dragMoved = false;
          const hit = renderer.pick?.(ev.clientX, ev.clientY);
          if (hit?.kind === 'key' && hit.available) {
            pressedZ = hit.slotZ ?? hit.z;
            pressedLocalAux = null;
            playClick('press');
            sync3dState(false);
          } else if (hit?.kind === 'aux-key' && hit.available) {
            pressedLocalAux = hit.auxIndex;
            pressedZ = null;
            playClick('press');
            sync3dState(false);
          } else if (hit?.kind === 'control') {
            renderer.triggerControlPress?.(hit.id);
            playClick('press');
            wakeLoop();
          } else {
            dragging = true;
            stage.setPointerCapture?.(ev.pointerId);
          }
        };

        const onPointerMove = (ev: PointerEvent) => {
          if (disposed || !renderer) return;
          renderer.setPointerClient?.(ev.clientX, ev.clientY);
          if (dragging) {
            const dx = ev.clientX - lastX;
            const dy = ev.clientY - lastY;
            lastX = ev.clientX;
            lastY = ev.clientY;
            if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 4) {
              dragMoved = true;
            }
            renderer.dragChassisOrbitDelta?.(dx, dy);
            wakeLoop();
            return;
          }
          const hit = renderer.pick?.(ev.clientX, ev.clientY);
          let changed = false;
          if (hit?.kind === 'key') {
            const nextZ = hit.slotZ ?? hit.z;
            if (hovZ !== nextZ || hovLocalAux !== null) {
              hovZ = nextZ;
              hovLocalAux = null;
              changed = true;
            }
          } else if (hit?.kind === 'aux-key') {
            if (hovLocalAux !== hit.auxIndex || hovZ !== null) {
              hovLocalAux = hit.auxIndex;
              hovZ = null;
              changed = true;
            }
          } else if (hovZ !== null || hovLocalAux !== null) {
            hovZ = null;
            hovLocalAux = null;
            changed = true;
          }
          const interactiveHit = hit && (
            ((hit.kind === 'key' || hit.kind === 'aux-key') && hit.available)
            || hit.kind === 'control'
          );
          stage.style.cursor = interactiveHit ? 'pointer' : dragging ? 'grabbing' : 'grab';
          if (changed) sync3dState(false);
        };

        const onPointerUp = (ev: PointerEvent) => {
          if (disposed || !renderer) return;
          const wasDragging = dragging;
          dragging = false;
          if (wasDragging) {
            renderer.endChassisOrbitDrag?.();
            if (stage.hasPointerCapture?.(ev.pointerId)) {
              stage.releasePointerCapture(ev.pointerId);
            }
          }
          const hadPress = pressedZ !== null || pressedLocalAux !== null;
          pressedZ = null;
          pressedLocalAux = null;

          if (!dragMoved && !disabledRef.current) {
            const hit = renderer.pick?.(ev.clientX, ev.clientY);
            if (hit?.kind === 'key' && hit.available) {
              const z = hit.slotZ ?? hit.z;
              const entry = availableByZ.get(z);
              const id = resolveOptionIdFromEntry(entry);
              if (id) {
                selZ = z;
                selGlobalAux = null;
                playClick('confirm');
                renderer.triggerWaveRipple?.(z);
                sync3dState(false);
                onSelectModelRef.current(id);
                return;
              }
            } else if (hit?.kind === 'aux-key' && hit.available) {
              const slot = pageSlice[hit.auxIndex];
              const id = resolveOptionIdFromEntry(slot);
              if (id) {
                selGlobalAux = clampedPage * 6 + hit.auxIndex;
                selZ = null;
                playClick('confirm');
                sync3dState(false);
                onSelectModelRef.current(id);
                return;
              }
            } else if (hit?.kind === 'key' && !hit.available) {
              renderer.triggerBlindKeyPress?.(hit.slotZ ?? hit.z);
              playClick('blind');
              wakeLoop();
            } else if (hit?.kind === 'control') {
              const act = String(hit.action || hit.id || '').toLowerCase();
              if (act.includes('mute') || act.includes('sound') || act.includes('audio')) {
                setSoundOn((prev) => !prev);
              } else if (act.includes('reset') || act.includes('orbit')) {
                renderer.resetChassisOrbit?.();
                wakeLoop();
              }
            }
          }
          if (hadPress) sync3dState(false);
        };

        const onPointerLeave = () => {
          if (dragging) return;
          if (hovZ !== null || hovLocalAux !== null) {
            hovZ = null;
            hovLocalAux = null;
            sync3dState(false);
          }
        };

        stage.addEventListener('pointerdown', onPointerDown);
        stage.addEventListener('pointermove', onPointerMove);
        stage.addEventListener('pointerup', onPointerUp);
        stage.addEventListener('pointercancel', onPointerUp);
        stage.addEventListener('pointerleave', onPointerLeave);

        detachPointerListeners = () => {
          stage.removeEventListener('pointerdown', onPointerDown);
          stage.removeEventListener('pointermove', onPointerMove);
          stage.removeEventListener('pointerup', onPointerUp);
          stage.removeEventListener('pointercancel', onPointerUp);
          stage.removeEventListener('pointerleave', onPointerLeave);
        };
      })
      .catch(() => {
        if (!disposed) setWebglReady(false);
      });

    return () => {
      disposed = true;
      sync3dRef.current = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      pauseLoop();
      ro?.disconnect();
      detachPointerListeners?.();
      detachPointerListeners = null;
      renderer3dRef.current = null;
      audio3dRef.current = null;
      try {
        renderer?.dispose?.();
      } catch {
        // ignore
      }
      try {
        audioEngine?.dispose?.();
      } catch {
        // ignore
      }
    };
  }, [mode]);

  useEffect(() => {
    if (mode === '3d') {
      sync3dRef.current?.();
    }
  }, [mode, flatModels, selectedModelId, themeProfile, auxPage, soundOn]);

  const preview = hoveredPreview ?? activeFallbackPreview;

  return (
    <div
      className={`prism-periodic-picker prism-periodic-picker--${mode}`}
      data-openbitfun-component="prism-suite"
      data-openbitfun-part="periodicPicker"
      data-testid="prism-periodic-model-picker"
      data-periodic-mode={mode}
    >
      <div className="prism-periodic-picker__toolbar" data-openbitfun-component="prism-suite" data-openbitfun-part="periodicToolbar">
        <span className="prism-periodic-picker__caption">
          元素周期表模型台 · {flatModels.length} 模型
        </span>
        <div className="prism-periodic-picker__mode-actions">
          {mode === '3d' && (
            <>
              {auxPageCount > 1 && (
                <div className="prism-periodic-picker__pager" aria-label="副盘分页">
                  <button
                    type="button"
                    className="prism-periodic-picker__icon-btn"
                    title="上一页扩展键"
                    disabled={auxPage <= 0}
                    onClick={() => setAuxPage((p) => Math.max(0, p - 1))}
                  >
                    <ChevronLeft size={12} />
                  </button>
                  <span className="prism-periodic-picker__pager-num">
                    {auxPage + 1}/{auxPageCount}
                  </span>
                  <button
                    type="button"
                    className="prism-periodic-picker__icon-btn"
                    title="下一页扩展键"
                    disabled={auxPage >= auxPageCount - 1}
                    onClick={() => setAuxPage((p) => Math.min(auxPageCount - 1, p + 1))}
                  >
                    <ChevronRight size={12} />
                  </button>
                </div>
              )}
              <button
                type="button"
                className="prism-periodic-picker__icon-btn"
                title="重置 3D 视角"
                aria-label="重置 3D 视角"
                onClick={() => renderer3dRef.current?.resetChassisOrbit?.()}
              >
                <RotateCcw size={11} />
              </button>
              <button
                type="button"
                className={`prism-periodic-picker__icon-btn${soundOn ? ' is-active' : ''}`}
                title={soundOn ? '关闭机械键帽音效' : '开启机械键帽音效'}
                aria-label={soundOn ? '关闭机械键帽音效' : '开启机械键帽音效'}
                aria-pressed={soundOn}
                onClick={() => setSoundOn((prev) => !prev)}
              >
                {soundOn ? <Volume2 size={12} /> : <VolumeX size={12} />}
              </button>
            </>
          )}
          <div className="prism-periodic-picker__segmented" role="group" aria-label="周期表视图模式">
            <button
              type="button"
              className={`prism-periodic-picker__seg-btn${mode === '2d' ? ' is-active' : ''}`}
              aria-pressed={mode === '2d'}
              data-testid="prism-periodic-mode-2d"
              onClick={() => onModeChange('2d')}
            >
              <Grid2x2 size={11} />
              <span>2D</span>
            </button>
            <button
              type="button"
              className={`prism-periodic-picker__seg-btn${mode === '3d' ? ' is-active' : ''}`}
              aria-pressed={mode === '3d'}
              data-testid="prism-periodic-mode-3d"
              onClick={() => onModeChange('3d')}
            >
              <Box size={11} />
              <span>3D</span>
            </button>
          </div>
        </div>
      </div>

      {mode === '2d' ? (
        <div className="prism-periodic-picker__host-2d" ref={host2dRef} />
      ) : (
        <div className="prism-periodic-picker__stage-3d-wrap">
          {preview && (
            <div className="prism-periodic-picker__oled-bar" data-openbitfun-component="prism-suite" data-openbitfun-part="periodicOled" data-testid="prism-periodic-oled">
              <span className="prism-periodic-picker__oled-badge">{preview.symbol}</span>
              <span className="prism-periodic-picker__oled-title">{preview.title}</span>
              <span className="prism-periodic-picker__oled-sub">{preview.subtitle}</span>
              <span className="prism-periodic-picker__oled-hint">拖拽底座可旋转视角</span>
            </div>
          )}
          <div className="prism-periodic-picker__stage-3d" data-openbitfun-component="prism-suite" data-openbitfun-part="periodicStage" ref={stage3dRef}>
            <canvas ref={canvas3dRef} className="prism-periodic-picker__canvas-3d" />
            {!webglReady && (
              <div className="prism-periodic-picker__fallback-strip">
                {flatModels.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    disabled={disabled || m.disabled}
                    data-testid="chat-model-selector-option"
                    data-model-id={m.id}
                    className={`prism-periodic-picker__fallback-pill${m.id === selectedModelId ? ' is-selected' : ''}`}
                    onClick={() => onSelectModel(m.id)}
                  >
                    <span className="prism-periodic-picker__fallback-sym">
                      {deriveBadgeCode(m.modelName, m.providerName)}
                    </span>
                    <span>{m.modelName}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
