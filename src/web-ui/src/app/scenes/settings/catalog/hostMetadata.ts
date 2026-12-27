import type { SettingsPageManifest, SettingsSearchPhrase } from '../settingsRegistry';

type Metadata = Omit<SettingsPageManifest, 'id' | 'categoryId' | 'icon' | 'component' | 'load'>;
const phrase = (namespace: SettingsSearchPhrase['namespace'], key: string) => ({ namespace, key });

export const hostMetadata = {
  'development.editor': {
    labelKey: 'navigation.pages.editor.label',
    descriptionKey: 'navigation.pages.editor.description',
    keywords: ['editor', 'font', 'indent', 'minimap', 'word wrap', 'format', 'auto save', 'line numbers', 'cursor', 'bracket', '缩略图', '代码缩略图', '自动换行', '行号', '自动保存', '括号', '光标', '换行'],
    namespaces: ['settings/editor'],
    searchPhrases: [
      phrase('settings/editor', 'title'),
      phrase('settings/editor', 'subtitle'),
      phrase('settings/editor', 'sections.appearance.title'),
      phrase('settings/editor', 'sections.behavior.title'),
      phrase('settings/editor', 'sections.display.title'),
      phrase('settings/editor', 'sections.advanced.title'),
    ],
  },
  'development.terminal': {
    labelKey: 'navigation.pages.terminal.label',
    descriptionKey: 'navigation.pages.terminal.description',
    keywords: ['terminal', 'shell', 'pwsh', 'powershell', 'font', 'cursor', 'scrollback', '终端', '光标', '回滚行数', '字体'],
    namespaces: ['settings', 'settings/application'],
    searchPhrases: [
      phrase('settings/application', 'terminal.sections.terminal'),
      phrase('settings/application', 'terminal.controls.description'),
    ],
  },
  'development.workspace': {
    labelKey: 'navigation.pages.workspaceGit.label',
    descriptionKey: 'navigation.pages.workspaceGit.description',
    keywords: ['workspace', 'git', 'worktree', 'isolation', 'branch', 'encoding', 'exclude', 'line ending', '工作区', '忽略文件', '编码', '换行符'],
    namespaces: ['settings', 'worktrees', 'settings/runtime', 'settings/quick-actions'],
    searchPhrases: [],
    sections: [
      {
        id: 'workspace-search',
        labelKey: 'navigation.sections.workspace-search',
        keywords: ['workspace search', 'files', 'index', '工作区搜索'],
        searchPhrases: [phrase('settings/runtime', 'features.workspaceSearch.title')],
      },
      {
        id: 'git',
        labelKey: 'navigation.sections.git',
        keywords: ['git', 'commit', 'co-author', 'coauthor', 'attribution', 'github', '提交署名'],
        searchPhrases: [phrase('settings/quick-actions', 'commitAttribution.title'), phrase('settings/quick-actions', 'commitAttribution.label')],
      },
      {
        id: 'worktrees',
        labelKey: 'navigation.sections.worktrees',
        keywords: ['worktree', 'isolation', 'parallel', 'branch'],
        searchPhrases: [phrase('worktrees', 'settings.title'), phrase('worktrees', 'settings.description'), phrase('worktrees', 'management.title')],
      },
    ],
  },
  'tools.mcp': {
    labelKey: 'navigation.pages.mcp.label',
    descriptionKey: 'navigation.pages.mcp.description',
    keywords: ['mcp', 'model context protocol', 'server', 'mcp json', '高级 JSON', 'stdio', 'sse', 'tools', 'oauth'],
    namespaces: ['settings', 'settings/mcp-tools', 'settings/mcp', 'shared'],
    searchPhrases: [
      phrase('settings/mcp-tools', 'title'),
      phrase('settings/mcp', 'section.serverList.title'),
    ],
  },
  'tools.web-search': {
    labelKey: 'navigation.pages.webSearch.label',
    descriptionKey: 'navigation.pages.webSearch.description',
    keywords: ['web search', 'exa', 'tavily', 'deepseek', 'keenable', 'http', 'provider', 'api key', '网页搜索', '搜索引擎', '联网'],
    namespaces: ['settings/web-search'],
    searchPhrases: [
      phrase('settings/web-search', 'title'),
      phrase('settings/web-search', 'sections.provider.title'),
      phrase('settings/web-search', 'sections.http.title'),
      phrase('settings/web-search', 'sections.credential.title'),
    ],
  },
  'tools.desktop-control': {
    labelKey: 'navigation.pages.browserDesktopControl.label',
    descriptionKey: 'navigation.pages.browserDesktopControl.description',
    keywords: [
      'browser', 'chrome', 'edge', '电脑控制', 'desktop', 'computer use', 'slipwing', 'accessibility', 'screen capture', 'mouse', 'keyboard',
      'token', 'external control', 'api', '桌面控制', '浏览器', '外控', '令牌',
    ],
    namespaces: ['settings', 'settings/runtime'],
    searchPhrases: [
      phrase('settings/runtime', 'computerUse.sectionTitle'),
      phrase('settings/runtime', 'externalControl.title'),
    ],
  },
  'tools.external-agents': {
    labelKey: 'navigation.pages.acp.label',
    descriptionKey: 'navigation.pages.acp.description',
    keywords: ['acp', 'agent client protocol', 'external agent', 'opencode', 'claude code', 'codex', 'antigravity', 'agy', 'google', 'account', 'oauth', '外部智能体', '账号池'],
    namespaces: ['settings', 'settings/acp-agents'],
    searchPhrases: [],
    views: [
      {
        id: 'local',
        labelKey: 'navigation.views.local',
        keywords: ['local', 'registry', 'dependency', 'cli', '本机'],
        searchPhrases: [
          phrase('settings/acp-agents', 'title'),
          phrase('settings/acp-agents', 'registry.title'),
        ],
      },
      {
        id: 'accounts',
        labelKey: 'navigation.views.accounts',
        keywords: ['antigravity', 'google', 'oauth', 'account', 'quota', '账号池'],
        searchPhrases: [phrase('settings/acp-agents', 'antigravity.title')],
      },
      {
        id: 'ssh',
        labelKey: 'navigation.views.ssh',
        keywords: ['ssh', 'remote', 'host', 'server'],
        searchPhrases: [phrase('settings/acp-agents', 'remote.title')],
      },
      {
        id: 'json',
        labelKey: 'navigation.views.json',
        keywords: ['json', 'advanced', 'environment variables'],
        searchPhrases: [phrase('settings/acp-agents', 'json.title')],
      },
    ],
  },
  'tools.automation': {
    labelKey: 'navigation.pages.automation.label',
    descriptionKey: 'navigation.pages.automation.description',
    keywords: ['automation', 'quick action', 'hook', 'lifecycle', 'command', 'scheduled', 'cron', '定时任务', '计划任务', '快捷动作', '自动化'],
    namespaces: ['settings', 'settings/quick-actions', 'settings/hooks'],
    searchPhrases: [],
    sections: [
      {
        id: 'quick-actions',
        labelKey: 'navigation.sections.quick-actions',
        keywords: ['quick action', 'commit', 'pull request', 'post coding', '快捷动作'],
        searchPhrases: [
          phrase('settings/quick-actions', 'page.title'),
          phrase('settings/quick-actions', 'page.subtitle'),
        ],
      },
      {
        id: 'hooks',
        labelKey: 'navigation.sections.hooks',
        keywords: ['hook', 'hooks', 'lifecycle', 'command'],
        searchPhrases: [phrase('settings/hooks', 'title'), phrase('settings/hooks', 'activation.title')],
      },
    ],
  },
  'tools.modules': {
    labelKey: 'navigation.pages.modules.label',
    descriptionKey: 'navigation.pages.modules.description',
    keywords: ['modules', 'panels', 'extensions', 'plugin', 'local panel', 'import', 'skill market', 'registry', 'opencode', '插件', '市场', '模块'],
    namespaces: ['settings', 'common', 'settings/skills'],
    searchPhrases: [
      phrase('common', 'modules.optionalModulesTitle'),
      phrase('common', 'modules.importTitle'),
    ],
  },
  'data.usage': {
    labelKey: 'navigation.pages.usage.label',
    descriptionKey: 'navigation.pages.usage.description',
    keywords: ['usage', 'token', 'cost', 'statistics', 'request', 'cache', 'history', '调用统计', '用量'],
    namespaces: ['settings/usage'],
    searchPhrases: [phrase('settings/usage', 'title'), phrase('settings/usage', 'subtitle')],
  },
  'data.storage': {
    labelKey: 'navigation.pages.storage.label',
    descriptionKey: 'navigation.pages.storage.description',
    keywords: ['storage', 'disk', 'space', 'cleanup', 'snapshot', 'history', 'data dir', '存储', '快照', '数据目录', '清理'],
    namespaces: ['settings'],
    searchPhrases: [phrase('settings', 'storage.snapshots'), phrase('settings', 'storage.cleanup')],
  },
  'data.backup': {
    labelKey: 'navigation.pages.backup.label',
    descriptionKey: 'navigation.pages.backup.description',
    keywords: ['backup', 'export', 'import', 'reset', '导入', '导出', '备份', '重置'],
    namespaces: ['settings'],
    searchPhrases: [phrase('settings', 'backupImport.title')],
    sections: [
      {
        id: 'backup',
        labelKey: 'navigation.sections.backup',
        keywords: ['backup', 'export', 'import', 'reset', '备份', '导出', '重置', '重置所有设置', '立即校验', '文件健康'],
        searchPhrases: [phrase('settings', 'advanced.data.export'), phrase('settings', 'advanced.data.import')],
      },
      {
        // Keep the historical deep link, but land on the actual JSON import row.
        id: 'external-import',
        labelKey: 'backupImport.importLabel',
        keywords: ['import', 'json', 'restore', '外部导入', '导入'],
        searchPhrases: [phrase('settings', 'backupImport.importDesc')],
      },
    ],
  },
  'data.archived': {
    labelKey: 'navigation.pages.archivedSessions.label',
    descriptionKey: 'navigation.pages.archivedSessions.description',
    keywords: ['archive', 'archived', 'session', 'restore', 'unarchive', 'delete', 'history', '已归档会话', '撤销归档', '恢复'],
    namespaces: ['common'],
    searchPhrases: [
      phrase('common', 'nav.sessions.archivedSessions'),
      phrase('common', 'nav.sessions.archivedSessionsDescription'),
      phrase('common', 'nav.sessions.restore'),
    ],
  },
  'data.diagnostics': {
    labelKey: 'navigation.pages.diagnostics.label',
    descriptionKey: 'navigation.pages.diagnostics.description',
    keywords: ['log', 'logging', 'diagnostics', 'debug', 'maintenance', 'trace', 'exchange', 'flowchat', '日志', '诊断', '报文追踪'],
    namespaces: ['settings', 'settings/application'],
    searchPhrases: [
      phrase('settings/application', 'logging.sections.logging'),
      phrase('settings/application', 'logging.sections.level'),
      phrase('settings/application', 'logging.diagnostics.label'),
    ],
  },
} satisfies Record<string, Metadata>;
