/**
 * Pure capacity and auto-archive policy for the elastic SceneBar.
 *
 * When open tabs approach the readability floor (~104px per regular tab),
 * the least recently used idle tabs are silently tucked into the archive drawer.
 * Pinned, active, running, unsaved content, miniapp, and held cross-device tabs
 * are protected from automatic eviction.
 */

import { isGlobalOverlaySceneId } from '../../scenes/registry';
import type { SceneTab, SceneTabId } from './types';

export const MIN_REGULAR_TAB_WIDTH = 104;
export const PINNED_TAB_ESTIMATED_WIDTH = 116;
export const COMPRESSED_AVG_WIDTH_THRESHOLD = 152;
export const MIN_VISIBLE_REGULAR_TABS = 2;

export interface ArchiveProtectionContext {
  /** Tabs currently shown or pending activation in any pane. */
  protectedIds: ReadonlySet<SceneTabId>;
  /** Session IDs currently executing, queued, or awaiting user approval/input. */
  runningSessionIds: ReadonlySet<string>;
  /** Content resource IDs with unsaved changes. */
  dirtyContentIds?: ReadonlySet<string>;
  /** Returns whether a tab is allowed to be closed/archived. */
  isClosable?: (id: SceneTabId) => boolean;
}

export function isTabPinned(tab: SceneTab): boolean {
  return Boolean(tab.pinned);
}

export function isTrackCompressed(trackWidth: number, tabCount: number): boolean {
  if (trackWidth <= 0 || tabCount <= 0) return false;
  return trackWidth / tabCount < COMPRESSED_AVG_WIDTH_THRESHOLD;
}

export function computeMaxRegularTabs(trackWidth: number, pinnedCount: number): number {
  if (trackWidth <= 0) return Number.POSITIVE_INFINITY;
  const remainingWidth = Math.max(
    MIN_REGULAR_TAB_WIDTH * MIN_VISIBLE_REGULAR_TABS,
    trackWidth - pinnedCount * PINNED_TAB_ESTIMATED_WIDTH,
  );
  return Math.max(MIN_VISIBLE_REGULAR_TABS, Math.floor(remainingWidth / MIN_REGULAR_TAB_WIDTH));
}

/**
 * Determines whether a tab must not be automatically archived or swept by "Clear idle".
 */
export function isTabProtectedFromArchive(
  tab: SceneTab,
  context: ArchiveProtectionContext,
): boolean {
  if (isTabPinned(tab)) return true;
  if (context.protectedIds.has(tab.id)) return true;
  if (isGlobalOverlaySceneId(tab.id)) return true;
  if (context.isClosable && !context.isClosable(tab.id)) return true;
  // Never evict live MiniApps or content editor resources automatically; closing
  // those has runtime lifecycle side effects beyond hiding a tab.
  if (tab.id.startsWith('miniapp:') || tab.contentId) return true;
  if (tab.session && context.runningSessionIds.has(tab.session.sessionId)) return true;
  if (tab.contentId && context.dirtyContentIds?.has(tab.contentId)) return true;
  return false;
}

/**
 * Picks the least recently used idle tabs to archive when the track width
 * would squeeze regular tabs below the comfortable readability floor.
 */
export function selectOverflowArchiveIds(
  tabs: readonly SceneTab[],
  trackWidth: number,
  context: ArchiveProtectionContext,
): SceneTabId[] {
  if (trackWidth <= 0) return [];

  const pinnedCount = tabs.filter(isTabPinned).length;
  const regularCount = tabs.length - pinnedCount;
  const maxRegular = computeMaxRegularTabs(trackWidth, pinnedCount);
  const excess = regularCount - maxRegular;
  if (excess <= 0) return [];

  const candidates = tabs
    .filter(tab => !isTabProtectedFromArchive(tab, context))
    .sort((a, b) => a.lastUsed - b.lastUsed);

  return candidates.slice(0, excess).map(tab => tab.id);
}

/**
 * Picks all idle tabs eligible for one-click "Clear idle" sweep.
 */
export function selectClearableIdleTabIds(
  tabs: readonly SceneTab[],
  context: ArchiveProtectionContext,
): SceneTabId[] {
  return tabs
    .filter(tab => !isTabProtectedFromArchive(tab, context))
    .map(tab => tab.id);
}
