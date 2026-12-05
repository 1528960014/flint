/**
 * Lazy loaders for vendored Obsidian Prism WebGL2/Canvas visual engines (GPL-3.0).
 * Loaded strictly on demand when a Prism Optical theme is active.
 *
 * NOTE: Under Vite/Rollup ESM production bundling, UMD modules with
 * `if (typeof module === 'object' && module.exports)` take the CommonJS export
 * branch instead of attaching themselves to `globalThis` / `window`. We explicitly
 * wire cross-module `globalThis.__ag*` hooks in strict dependency order so every
 * vendored engine discovers its companion modules identically to the upstream build.
 */

function unwrap<T>(mod: any, globalKey?: string): T {
  const candidate = mod?.default ?? mod;
  if (candidate && typeof candidate === 'object' && Object.keys(candidate).length > 0) {
    return candidate as T;
  }
  if (globalKey && typeof globalThis !== 'undefined' && (globalThis as any)[globalKey]) {
    return (globalThis as any)[globalKey] as T;
  }
  return candidate as T;
}

function bindGlobal(key: string, value: unknown): void {
  if (!value) return;
  if (typeof globalThis !== 'undefined') {
    (globalThis as Record<string, unknown>)[key] = value;
  }
  if (typeof window !== 'undefined' && window !== (globalThis as unknown)) {
    (window as unknown as Record<string, unknown>)[key] = value;
  }
}

export async function loadVialCore() {
  // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
  const mod = await import('./vendor/obsidian-prism/vial-core.js');
  const api = unwrap<{
    mountPhysicalWaterVial: (canvas: HTMLCanvasElement, options?: Record<string, any>) => {
      step: (dtSec: number) => void;
      isSettled: () => boolean;
      setLevel: (fill: number) => void;
      agitate: (strength?: number) => void;
      tilt: (angle?: number) => void;
      setTheme: (isDark: boolean) => void;
      wake: () => void;
      spawnDroplet: () => void;
      dispose: () => void;
    };
  }>(mod, '__agVialCore');
  bindGlobal('__agVialCore', api);
  return api;
}

export async function loadCrystalPrismCore() {
  // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
  const mod = await import('./vendor/obsidian-prism/crystal-prism-core.js');
  const api = unwrap<{
    mountCrystalPrismBar: (canvas: HTMLCanvasElement, options?: Record<string, any>) => {
      step: (dtSec: number) => boolean;
      isIdle: () => boolean;
      invalidate: () => void;
      setPointerClient: (x: number, y: number) => void;
      setReduceMotion: (flag: boolean) => void;
      wake: () => void;
      dispose: () => void;
    };
  }>(mod, '__agCrystalPrismCore');
  bindGlobal('__agCrystalPrismCore', api);
  return api;
}

export async function loadRippleCore() {
  // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
  const mod = await import('./vendor/obsidian-prism/ripple-core.js');
  const api = unwrap<{
    RIPPLE: { cellWidth: number; cellHeight: number };
    createWaveField: (cols?: number, rows?: number) => any;
    createGlyphField: (canvas: HTMLCanvasElement, cols: number, rows: number, waves: any, opts?: any) => any;
    mountBrandHorizonGlow: (canvas: HTMLCanvasElement, opts?: any) => any;
  }>(mod, '__agCsRippleCore');
  bindGlobal('__agCsRippleCore', api);
  return api;
}

export async function loadDualMascotCore() {
  // Load atlas BEFORE octopath stage so global hook is ready in strict order.
  // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
  const atlasMod = await import('./vendor/obsidian-prism/clawd-mascot/tavern-atlas-data.js').catch(() => undefined);
  const atlas = unwrap<any>(atlasMod, '__agOctopathTavernAtlas');
  bindGlobal('__agOctopathTavernAtlas', atlas);

  // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
  const stageMod = await import('./vendor/obsidian-prism/clawd-mascot/octopath-stage-webgl.js').catch(() => undefined);
  const stage = unwrap<any>(stageMod, '__agOctopathStageWebGL');
  bindGlobal('__agOctopathStageWebGL', stage);

  // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
  const mod = await import('./vendor/obsidian-prism/dual-mascot-rig.js');
  const api = unwrap<{
    mascotArt?: unknown;
    mountDualMascotStage: (host: HTMLElement, state: Record<string, any>) => {
      setState?: (state: Record<string, any>) => void;
      notify?: (event: string, payload?: Record<string, any>) => void;
      setHabitatPreview?: (mode?: string) => string;
      getDebugState?: () => { habitat?: { mode?: string; preview?: string } };
      park?: (on?: boolean) => void;
      resume?: () => void;
      dispose?: () => void;
      destroy?: () => void;
    };
  }>(mod, '__agDualMascotRig');
  bindGlobal('__agDualMascotRig', api);
  if (api?.mascotArt) {
    bindGlobal('__agPrismMascotArt', api.mascotArt);
  }
  return api;
}

export async function loadPeriodic2DModules() {
  const [catalogMod, i18nMod, styleMod, viewMod] = await Promise.all([
    // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
    import('./vendor/obsidian-prism/periodic-picker/model-catalog.js'),
    // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
    import('./vendor/obsidian-prism/periodic-picker/periodic-i18n-9loc.js'),
    // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
    import('./vendor/obsidian-prism/periodic-picker/periodic-2d-style.js'),
    // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
    import('./vendor/obsidian-prism/periodic-picker/periodic-2d-view.js'),
  ]);
  const catalog = unwrap<any>(catalogMod, '__agPeriodicModelCatalog');
  const i18nApi = unwrap<any>(i18nMod, '__agPeriodicI18n9Loc');
  const styleApi = unwrap<any>(styleMod, '__agPeriodic2dStyle');
  const viewApi = unwrap<any>(viewMod, '__agPeriodic2dView');
  bindGlobal('__agPeriodicModelCatalog', catalog);
  bindGlobal('__agPeriodicI18n9Loc', i18nApi);
  bindGlobal('__agPeriodic2dStyle', styleApi);
  bindGlobal('__agPeriodic2dView', viewApi);
  return { catalog, styleApi, viewApi, i18nApi };
}

export async function loadPeriodic3DModules() {
  // Stage 1: catalog, i18n, audio, and PBR grain assets (needed by OLED & 3D keyboard).
  const [catalogMod, i18nMod, grainMod, audioMod] = await Promise.all([
    // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
    import('./vendor/obsidian-prism/periodic-picker/model-catalog.js'),
    // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
    import('./vendor/obsidian-prism/periodic-picker/periodic-i18n-9loc.js'),
    // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
    import('./vendor/obsidian-prism/periodic-picker/pbr-grain-assets.js'),
    // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
    import('./vendor/obsidian-prism/periodic-picker/audio-fx.js'),
  ]);
  const catalog = unwrap<any>(catalogMod, '__agPeriodicModelCatalog');
  const i18nApi = unwrap<any>(i18nMod, '__agPeriodicI18n9Loc');
  const grain = unwrap<any>(grainMod, '__agPrismGrainAssets');
  const audioFx = unwrap<any>(audioMod, '__agPeriodicAudioFx');
  bindGlobal('__agPeriodicModelCatalog', catalog);
  bindGlobal('__agPeriodicI18n9Loc', i18nApi);
  bindGlobal('__agPrismGrainAssets', grain);
  bindGlobal('__agPeriodicAudioFx', audioFx);

  // Stage 2: OLED painter (reads __agPrismGrainAssets & __agPeriodicI18n9Loc).
  // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
  const oledMod = await import('./vendor/obsidian-prism/periodic-picker/oled-cyber-screen.js');
  const oledScreen = unwrap<any>(oledMod, '__agPrismOledScreen');
  bindGlobal('__agPrismOledScreen', oledScreen);

  // Stage 3: 3D PBR mechanical keyboard renderer (reads __agPrismGrainAssets & __agPrismOledScreen).
  // @ts-expect-error Vendored UMD module (obsidian-prism, GPL-3.0)
  const kbMod = await import('./vendor/obsidian-prism/periodic-picker/keyboard-3d-gl.js');
  const kb3d = unwrap<{
    createKeyboard3DRenderer: (options: Record<string, any>) => any;
  }>(kbMod, '__agPrismKeyboard3D');
  bindGlobal('__agPrismKeyboard3D', kb3d);

  return { catalog, audioFx, oledScreen, kb3d };
}
