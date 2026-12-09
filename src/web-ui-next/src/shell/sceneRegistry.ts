import { lazy, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';
import type { ContentRef, PaneSlot } from '@/domains/contracts/layout';
import type { SceneId, SceneModuleEntry } from '@/domains/contracts/navigation';

export type { SceneId, SceneModuleEntry };

export type PreviewSlotRenderer = (slot: PaneSlot) => ReactNode;

type AnySceneEntry = SceneModuleEntry<Record<string, unknown>>;

const DEFAULT_SCENE_ENTRIES: readonly AnySceneEntry[] = [
  {
    id: 'settings',
    label: '设置',
    load: () =>
      import('@/scenes/settings').then(mod => ({
        default: mod.SettingsModal as unknown as ComponentType<Record<string, unknown>>,
      })),
  },
  {
    id: 'search',
    label: '全局搜索',
    load: () =>
      import('@/scenes/search').then(mod => ({
        default: mod.CommandPalette as unknown as ComponentType<Record<string, unknown>>,
      })),
  },
];

const sceneEntries = new Map<SceneId, AnySceneEntry>();
const lazyComponentCache = new Map<SceneId, LazyExoticComponent<ComponentType<Record<string, unknown>>>>();
const previewRenderers = new Map<ContentRef['kind'], PreviewSlotRenderer>();

function seedDefaults(): void {
  for (const entry of DEFAULT_SCENE_ENTRIES) {
    sceneEntries.set(entry.id, entry);
  }
}

seedDefaults();

/**
 * Declarative table-driven registration API so Phase 2B (chat) and Phase 3
 * (editor/git/terminal/super-agent/sparks) plug in with a single line and zero conflicts.
 */
export function registerScene<Props = Record<string, unknown>>(
  entry: SceneModuleEntry<Props>,
): void {
  sceneEntries.set(entry.id, entry as unknown as AnySceneEntry);
  lazyComponentCache.delete(entry.id);
}

export function unregisterScene(id: SceneId): boolean {
  lazyComponentCache.delete(id);
  return sceneEntries.delete(id);
}

export function getSceneEntry(id: SceneId): AnySceneEntry | undefined {
  return sceneEntries.get(id);
}

export function listSceneEntries(): AnySceneEntry[] {
  return [...sceneEntries.values()];
}

export function getLazySceneComponent(
  id: SceneId,
): LazyExoticComponent<ComponentType<Record<string, unknown>>> | null {
  const cached = lazyComponentCache.get(id);
  if (cached) return cached;
  const entry = sceneEntries.get(id);
  if (!entry) return null;
  const lazyComp = lazy(entry.load);
  lazyComponentCache.set(id, lazyComp);
  return lazyComp;
}

export function registerPreviewRenderer(
  kind: ContentRef['kind'],
  renderer: PreviewSlotRenderer,
): () => void {
  previewRenderers.set(kind, renderer);
  return () => {
    if (previewRenderers.get(kind) === renderer) {
      previewRenderers.delete(kind);
    }
  };
}

export function resolvePreviewRenderer(
  kind: ContentRef['kind'],
): PreviewSlotRenderer | undefined {
  return previewRenderers.get(kind);
}

export function resetSceneRegistry(): void {
  sceneEntries.clear();
  lazyComponentCache.clear();
  previewRenderers.clear();
  seedDefaults();
}
