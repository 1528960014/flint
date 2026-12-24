export type SettingsCategoryId =
  | 'application'
  | 'ai'
  | 'development'
  | 'tools'
  | 'data';

export type SettingsPageId =
  | 'application.general'
  | 'application.appearance'
  | 'application.input'
  | 'ai.models'
  | 'ai.session'
  | 'ai.memory'
  | 'ai.execution'
  | 'development.workspace'
  | 'tools.mcp'
  | 'tools.desktop-control'
  | 'tools.external-agents'
  | 'data.storage'
  | 'data.diagnostics';

export type SettingsViewId =
  | 'local'
  | 'accounts'
  | 'ssh'
  | 'json';

/** Anchors in a single settings page, not nested pages or tab panels. */
export type SettingsSectionId =
  | 'updates'
  | 'proxy'
  | 'proxy-auth'
  | 'sidebar-navigation'
  | 'message-sending'
  | 'btw'
  | 'text-selection'
  | 'desktop-cards'
  | 'shortcuts'
  | 'session'
  | 'voice-input'
  | 'image-generation'
  | 'memory'
  | 'memory-workbench'
  | 'chat-width'
  | 'weixin'
  | 'stream-timeouts'
  | 'compaction'
  | 'vector'
  | 'permissions'
  | 'execution-budget'
  | 'subagents'
  | 'chief'
  | 'automation'
  | 'editor'
  | 'terminal'
  | 'workspace-search'
  | 'worktrees'
  | 'git'
  | 'mcp'
  | 'web-search'
  | 'modules'
  | 'desktop-control'
  | 'remote-devices'
  | 'quick-actions'
  | 'hooks'
  | 'storage'
  | 'backup'
  | 'external-import'
  | 'archived'
  | 'usage'
  | 'diagnostics';

export interface SettingsDestination {
  pageId: SettingsPageId;
  viewId?: SettingsViewId;
  sectionId?: SettingsSectionId;
}

export interface SettingsPageProps {
  isActive?: boolean;
  viewId?: SettingsViewId;
  sectionId?: SettingsSectionId;
  navigationRequestId: number;
}
