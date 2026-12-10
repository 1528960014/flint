import { createContext, useContext, type ComponentType, type ReactNode, type RefObject } from 'react';
import type { NormalizedChatItem } from './chat';
import type { OpenEditorFile } from '../stores/engineeringSceneHelpers';
import type { SettingsTabId } from './navigation';

export interface FenceInput { code: string; language: string | null; streaming: boolean; fenceClosed: boolean }
export interface MessageScope { item: NormalizedChatItem; sessionId: string; workspaceId: string }
export interface SceneSlots {
  promptEditor?: ComponentType<{document:import('../document-tools/MarkdownDocument').MarkdownDocument;label?:string}>;
  document?: ComponentType<{ file: OpenEditorFile; sessionId: string | null }>;
  settings?: ComponentType<{ tab: SettingsTabId }>;
  voice?: ComponentType<{ sessionId: string; workspaceId: string; disabled: boolean; composerRef: RefObject<HTMLElement | null> }>;
  renderFence?: (fence: FenceInput) => ReactNode;
  reply?: ComponentType<MessageScope & { markdown: (source: string) => ReactNode }>;
  widget?: ComponentType<MessageScope>;
  inspect?: ComponentType<{sessionId: string; workspaceId: string; workspacePath: string | null}>;
}
export const SceneSlotsContext = createContext<SceneSlots>({});
export const useSceneSlots = () => useContext(SceneSlotsContext);
