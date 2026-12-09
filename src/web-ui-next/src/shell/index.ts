export { AppShell, type AppShellProps } from './AppShell';
export { RightPreviewSlot, type RightPreviewSlotProps } from './RightPreviewSlot';
export { SceneNavRail } from './SceneNavRail';
export { Sidebar, type SidebarProps } from './Sidebar';
export { TopBar, type TopBarProps } from './TopBar';
export {
  getLazySceneComponent,
  getSceneEntry,
  listSceneEntries,
  registerPreviewRenderer,
  registerScene,
  resetSceneRegistry,
  resolvePreviewRenderer,
  unregisterScene,
  type PreviewSlotRenderer,
  type SceneId,
  type SceneModuleEntry,
} from './sceneRegistry';
export {
  matchGlobalShortcut,
  useGlobalShortcuts,
  type GlobalShortcutAction,
  type GlobalShortcutHandlers,
} from './shortcuts';
