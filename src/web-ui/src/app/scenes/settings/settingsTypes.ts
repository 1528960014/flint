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
  | 'application.network'
  | 'application.remote'
  | 'ai.models'
  | 'ai.media'
  | 'ai.session'
  | 'ai.memory'
  | 'ai.execution'
  | 'ai.permissions'
  | 'development.editor'
  | 'development.terminal'
  | 'development.workspace'
  | 'tools.mcp'
  | 'tools.web-search'
  | 'tools.desktop-control'
  | 'tools.external-agents'
  | 'tools.automation'
  | 'tools.modules'
  | 'data.usage'
  | 'data.storage'
  | 'data.backup'
  | 'data.archived'
  | 'data.diagnostics';

export type SettingsViewId =
  | 'local'
  | 'accounts'
  | 'ssh'
  | 'json';

/** Anchors in a single settings page, not nested pages or tab panels. */
export type SettingsSectionId =
  | 'updates'
  | 'sidebar-navigation'
  | 'message-sending'
  | 'btw'
  | 'text-selection'
  | 'desktop-cards'
  | 'shortcuts'
  | 'session'
  | 'memory'
  | 'memory-workbench'
  | 'chat-width'
  | 'proxy-auth'
  | 'image-generation'
  | 'weixin'
  | 'stream-timeouts'
  | 'compaction'
  | 'vector'
  | 'execution-budget'
  | 'subagents'
  | 'chief'
  | 'workspace-search'
  | 'worktrees'
  | 'git'
  | 'quick-actions'
  | 'hooks'
  | 'backup'
  | 'external-import';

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
