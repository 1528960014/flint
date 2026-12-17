/**
 * SceneBar type definitions.
 */

import type { ReactNode, SVGProps } from 'react';

export type SceneTabIconProps = Omit<SVGProps<SVGSVGElement>, 'ref'> & {
  size?: number | string;
};

/** SVG icon contract shared by design-system and third-party icon components. */
export type SceneTabIcon = (props: SceneTabIconProps) => ReactNode;

/** Scene tab identifier. Open scenes are kept until the user closes them. */
export type SceneTabId =
  | 'session'
  | 'terminal'
  | 'git'
  | 'settings'
  | 'file-viewer'
  | 'profile'
  | 'personal-overview'
  | 'agents'
  | 'skills'
  | 'ecosystem-compatibility'
  | 'sparks'
  | 'browser'
  | 'assistant'
  | 'super-agent'
  | 'collab-room'
  | 'todos'
  | 'shell'
  | `content:${string}`
  | `project-resources:${string}`
  | `session:${string}`
  | `spark:${string}`
  | `plugin:${string}`;

export function isSparkSceneId(id: string | null | undefined): id is `spark:${string}` {
  return Boolean(id && id.startsWith('spark:'));
}

export function parseSparkSceneId(id: string | null | undefined): string | null {
  return isSparkSceneId(id) ? id.slice('spark:'.length) : null;
}

/** Normalize legacy persisted `'miniapps'` / `'miniapp:<id>'` scene IDs on load. */
export function normalizeLegacySceneTabId(id: string): SceneTabId {
  if (id === 'miniapps') return 'sparks';
  if (id.startsWith('miniapp:')) return `spark:${id.slice('miniapp:'.length)}`;
  return id as SceneTabId;
}

/** A tab owns a resource reference, never a copy of the runtime session. */
export interface SessionSceneTarget {
  surfaceId: string;
  workspaceKey: string;
  sessionId: string;
}

export function isSessionSceneId(id: string | null | undefined): boolean {
  return id === 'session' || Boolean(id?.startsWith('session:'));
}

/** Several workspace tabs share the one active-session presentation host. */
export function getSceneViewId(id: SceneTabId): SceneTabId {
  return isSessionSceneId(id) ? 'session' : id;
}

/**
 * One tab per session: several sessions of one workspace, and sessions of
 * other devices, each keep their own tab.
 */
export function getSessionSceneTabId(target: SessionSceneTarget): SceneTabId {
  return `session:${encodeURIComponent(JSON.stringify([target.surfaceId, target.workspaceKey, target.sessionId]))}`;
}

export function parseSessionSceneTabId(id: string | null | undefined): SessionSceneTarget | null {
  if (!id || !id.startsWith('session:')) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(id.slice('session:'.length))) as unknown;
    if (
      Array.isArray(parsed)
      && parsed.length === 3
      && typeof parsed[0] === 'string'
      && typeof parsed[1] === 'string'
      && typeof parsed[2] === 'string'
    ) {
      return { surfaceId: parsed[0], workspaceKey: parsed[1], sessionId: parsed[2] };
    }
  } catch {
    // Non-standard legacy session tab IDs fall back to the active session.
  }
  return null;
}

/** The workspace id a session tab's key names, when it names one. */
export function sessionSceneWorkspaceId(target: SessionSceneTarget): string | undefined {
  try {
    const key = JSON.parse(target.workspaceKey) as unknown;
    return Array.isArray(key) && key[0] === 'workspace' && typeof key[1] === 'string' ? key[1] : undefined;
  } catch {
    return undefined;
  }
}

/** Static definition (from registry) for a scene tab type */
export interface SceneTabDef {
  id: SceneTabId;
  label: string;
  /** i18n key resolved through the common namespace, or an explicit namespace key such as shared:features.settings. */
  labelKey?: string;
  Icon?: SceneTabIcon;
  /** Keep this tab ahead of regular tabs while it is open. */
  pinned: boolean;
  /** If false, the user cannot close the tab. Defaults to true. */
  closable?: boolean;
  /** One presentation host; resource tabs may share that host. */
  singleton: boolean;
  /** Open on app start */
  defaultOpen: boolean;
}

/** Runtime instance of an open scene. */
export interface SceneTab {
  id: SceneTabId;
  /** Legacy tabs without a location open in the primary pane. */
  pane?: 'primary' | 'secondary';
  session?: SessionSceneTarget;
  /** Recently opened sessions in this workspace, newest first (including current). */
  sessionHistory?: string[];
  /** Reference to content state; the tab never owns an editor buffer. */
  contentId?: string;
  /** User ordering preference; independent of closability. */
  pinned?: boolean;
  /**
   * Transient browse tab (opened by clicking an assistant row in the sidebar).
   * Automatically archives when navigating away unless promoted (message sent,
   * pinned, explicitly opened from history, reordered/moved, or busy/running).
   */
  ephemeral?: boolean;
  /** Last known display title, used as a fallback while persisted pinned session tabs hydrate. */
  titleSnapshot?: string;
  /** Last-used timestamp for activate/close fallback (e.g. which tab to activate after close). */
  lastUsed: number;
}

export type SceneTabArchiveReason = 'auto' | 'closed' | 'cleared';

/** Tab tucked away from the top strip into the archive drawer for instant recall. */
export interface ArchivedSceneTab {
  tab: SceneTab;
  archivedAt: number;
  reason: SceneTabArchiveReason;
  /** Last known display title when archived, used as a fallback if session metadata isn't hydrated. */
  titleSnapshot?: string;
}
