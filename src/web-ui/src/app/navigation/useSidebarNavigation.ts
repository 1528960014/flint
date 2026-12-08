import { useMemo, useSyncExternalStore } from 'react';
import { useStore } from 'zustand';
import { useSceneStore } from '@/app/stores/sceneStore';
import { useSkillsSceneStore } from '@/app/scenes/skills/skillsSceneStore';
import { getActiveSurfaceScope, isLocalSurface, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { isVisibleSidebarPin, sidebarPreferences } from './sidebarPreferences';
import { sidebarRegistry } from './sidebarContributions';
import { selectedSidebarEntry, type SidebarContext, type SidebarContribution } from './sidebarRegistry';
import { moduleRegistry, pluginSceneId } from '@/app/scenes/modules';
import { useFlintModules } from '@/app/scenes/useFlintModules';

export function useSidebarNavigation() {
  const builtinEntries = useSyncExternalStore(sidebarRegistry.subscribe, sidebarRegistry.getSnapshot, sidebarRegistry.getSnapshot);
  const modules = useFlintModules();
  const entries = useMemo(() => [...builtinEntries, ...modules.flatMap(({ definition, enabled }): SidebarContribution[] => {
    if (!enabled || definition.kind !== 'plugin' || definition.placement !== 'rail') return [];
    const sceneId = pluginSceneId(definition.id);
    return [{ id: definition.id, label: definition.label, labelKey: definition.labelKey, icon: definition.icon,
      isActive: current => current.activeSceneId === sceneId,
      open: scope => {
        if (scope.isCurrent()) useSceneStore.getState().openScene(sceneId);
      } }];
  })], [builtinEntries, modules]);
  const pinnedIds = useStore(sidebarPreferences, state => state.pinnedIds);
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const activeSceneId = useSceneStore(state => state.activeTabId);
  const skillsTab = useSkillsSceneStore(state => state.activeTab);
  const context: SidebarContext = {
    activeSceneId, skillsTab, isDesktop: isDesktopRuntime(),
    isPeer: !isLocalSurface(scope.surfaceId), surfaceId: scope.surfaceId,
  };
  // Retain old preferences on disk while retiring the former standalone page pin.
  const visiblePinnedIds = pinnedIds.filter(id => isVisibleSidebarPin(id)
    && (!id.startsWith('plugin.') || moduleRegistry.isEnabled(id)));
  // Rail modules are visible immediately on enable; retain manual order when pinned.
  for (const entry of entries) {
    if (entry.id.startsWith('plugin.') && !visiblePinnedIds.includes(entry.id)) visiblePinnedIds.push(entry.id);
  }
  return { entries, pinnedIds: visiblePinnedIds, context, scope, selectedId: selectedSidebarEntry(entries, visiblePinnedIds, context) };
}
