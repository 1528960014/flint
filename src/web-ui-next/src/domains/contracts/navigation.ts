import type { ComponentType } from 'react';

import type { WorkspaceKind } from '@/daemon-sdk/types/workspace';
import type { ContentRef } from './layout';
import type { PrimarySceneId } from './primaryScenes';

export type SceneId = PrimarySceneId | 'settings' | 'search';

export interface PrimarySceneProps {
  sessionId: string | null;
  workspaceId?: string | null;
  workspacePath?: string | null;
  workspaceKind?: WorkspaceKind;
  onOpenPreview?: (ref: ContentRef) => void;
  isActive?: boolean;
}

export type SettingsTabId =
  | keyof typeof import('./extraSettings').legacySettings
  | (typeof import('./extraSettings').surfaceSettings)[number][0]
  | 'general'
  | 'appearance'
  | 'models'
  | 'acp'
  | 'skills'
  | 'mcp'
  | 'shortcuts'
  | 'about';

export type OverlayKind = 'settings' | 'search' | 'approval';

export interface ToastItem {
  id: string;
  title: string;
  description?: string;
  tone: 'info' | 'success' | 'warning' | 'danger';
  durationMs?: number;
}

export interface SceneModuleEntry<Props = Record<string, unknown>> {
  readonly id: SceneId;
  readonly label: string;
  readonly load: () => Promise<{ default: ComponentType<Props> }>;
}

export interface AppShellSnapshot {
  activeSpaceId: string | null;
  activeScene: PrimarySceneId;
  sidebarOpen: boolean;
  sidebarWidth: number;
  settingsOpen: boolean;
  activeSettingsTab: SettingsTabId;
  searchOpen: boolean;
  windowFocused: boolean;
  windowMaximized: boolean;
  windowFullscreen: boolean;
  platform: string;
}

export interface AppShellActions {
  setActiveScene(scene: SceneId): void;
  setActiveSpace(spaceId: string | null): void;
  setSidebarOpen(open: boolean): void;
  setSidebarWidth(width: number): void;
  openSettings(tab?: SettingsTabId): void;
  closeSettings(): void;
  setSettingsTab(tab: SettingsTabId): void;
  setSearchOpen(open: boolean): void;
  pushToast(toast: Omit<ToastItem, 'id'>): string;
  dismissToast(id: string): void;
}
