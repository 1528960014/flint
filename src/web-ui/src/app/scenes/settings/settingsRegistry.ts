import type { I18nNamespace } from '@/infrastructure/i18n/types';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { lazyWithRecovery, type RecoverableLazyComponent } from '@/shared/utils/lazyWithRecovery';
import {
  Archive,
  Bot,
  Brain,
  ChartNoAxesCombined,
  Code2,
  Cpu,
  DatabaseBackup,
  FolderGit2,
  Globe,
  HardDrive,
  Keyboard,
  LayoutGrid,
  MessageSquare,
  Mic,
  MousePointerClick,
  Network,
  Palette,
  Play,
  Plug,
  Settings2,
  ShieldCheck,
  Smartphone,
  SquareTerminal,
  Stethoscope,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import type { ComponentType } from 'react';
import type {
  SettingsCategoryId,
  SettingsPageId,
  SettingsPageProps,
  SettingsSectionId,
  SettingsViewId,
} from './settingsTypes';

export interface SettingsSearchPhrase {
  namespace: I18nNamespace;
  key: string;
}

export interface SettingsViewManifest {
  id: SettingsViewId;
  labelKey: string;
  keywords: readonly string[];
  searchPhrases: readonly SettingsSearchPhrase[];
}

export interface SettingsSectionManifest {
  id: SettingsSectionId;
  labelKey: string;
  keywords: readonly string[];
  searchPhrases: readonly SettingsSearchPhrase[];
}

type SettingsPageModule = { default: ComponentType<SettingsPageProps> };

export interface SettingsPageManifest {
  id: SettingsPageId;
  categoryId: SettingsCategoryId;
  icon: LucideIcon;
  labelKey: string;
  descriptionKey: string;
  keywords: readonly string[];
  namespaces: readonly I18nNamespace[];
  searchPhrases: readonly SettingsSearchPhrase[];
  views?: readonly SettingsViewManifest[];
  sections?: readonly SettingsSectionManifest[];
  load: () => Promise<SettingsPageModule>;
  component: RecoverableLazyComponent<ComponentType<SettingsPageProps>>;
  /** Filled by preload so a warm destination does not suspend on React.lazy's first render. */
  resolvedComponent?: ComponentType<SettingsPageProps>;
}

type SettingsPageDefinition = Omit<SettingsPageManifest, 'component'>;

function definePage(definition: SettingsPageDefinition): SettingsPageManifest {
  const component = lazyWithRecovery(definition.load);
  return {
    ...definition,
    load: component.preload,
    component,
  };
}

const phrase = (namespace: I18nNamespace, key: string): SettingsSearchPhrase => ({ namespace, key });

export const SETTINGS_PAGE_MANIFESTS: readonly SettingsPageManifest[] = [
  // 一、应用与环境（5 页）
  definePage({
    id: 'application.general',
    categoryId: 'application',
    icon: Settings2,
    labelKey: 'navigation.pages.general.label',
    descriptionKey: 'navigation.pages.general.description',
    keywords: ['startup', 'launch', 'update', 'sleep', 'window', 'tray', 'notification', 'language', 'locale', 'about', '更新', '托盘', '关于', '开机自启'],
    namespaces: ['settings', 'settings/application'],
    searchPhrases: [
      phrase('settings/application', 'appearance.language'),
      phrase('settings/application', 'applicationGroups.startup.title'),
      phrase('settings/application', 'applicationGroups.windowAndNotifications.title'),
      phrase('settings/application', 'launchAtLogin.toggleLabel'),
      phrase('settings/application', 'preventSleep.toggleLabel'),
      phrase('settings/application', 'notifications.title'),
    ],
    sections: [
      {
        id: 'updates',
        labelKey: 'navigation.sections.updates',
        keywords: ['update', 'release', 'version', 'preview', 'stable', '更新', '版本'],
        searchPhrases: [phrase('settings/application', 'updates.title')],
      },
    ],
    load: () => import('./pages/application/GeneralSettingsPage'),
  }),
  definePage({
    id: 'application.appearance',
    categoryId: 'application',
    icon: Palette,
    labelKey: 'navigation.pages.appearance.label',
    descriptionKey: 'navigation.pages.appearance.description',
    keywords: [
      'theme', 'font', 'size', 'motion', 'animation',
      'session', 'panel', 'layout', 'overlay',
      'chat', 'content', 'width', 'resize',
      'sidebar', 'navigation', 'pin', 'order',
      'skin', 'prism', 'character', 'desktop', 'card',
      '皮肤', '角色', '小卡片', '侧边栏', '主题', '字体',
    ],
    namespaces: ['settings/appearance', 'settings/application', 'settings/runtime'],
    searchPhrases: [
      phrase('settings/appearance', 'title'),
      phrase('settings/appearance', 'subtitle'),
      phrase('settings/appearance', 'theme.title'),
      phrase('settings/appearance', 'theme.description'),
      phrase('settings/application', 'appearance.fontSize.title'),
      phrase('settings/appearance', 'sessionPanel.title'),
      phrase('settings/appearance', 'sessionPanel.displayMode'),
      phrase('settings/appearance', 'contentWidth.title'),
      phrase('settings/appearance', 'sidebar.title'),
      phrase('settings/appearance', 'sidebar.available'),
    ],
    sections: [
      {
        id: 'sidebar-navigation',
        labelKey: 'navigation.sections.sidebar-navigation',
        keywords: ['sidebar', 'navigation', 'pin', 'order', '侧边栏', '导航'],
        searchPhrases: [phrase('settings/appearance', 'sidebar.title'), phrase('settings/appearance', 'sidebar.available')],
      },
      {
        id: 'desktop-cards',
        labelKey: 'navigation.sections.desktop-cards',
        keywords: ['desktop', 'card', 'pin', 'widget', '小卡片'],
        searchPhrases: [
          phrase('settings/runtime', 'features.desktopCards.title'),
          phrase('settings/runtime', 'features.desktopCards.enable'),
          phrase('settings/runtime', 'features.desktopCards.description'),
        ],
      },
    ],
    load: () => import('./pages/application/AppearanceSettingsPage'),
  }),
  definePage({
    id: 'application.input',
    categoryId: 'application',
    icon: Keyboard,
    labelKey: 'navigation.pages.input.label',
    descriptionKey: 'navigation.pages.input.description',
    keywords: ['input', 'keyboard', 'shortcut', 'keybinding', 'hotkey', 'selection', 'annotation', 'excerpt', '快捷键', '划词', '消息发送'],
    namespaces: ['settings', 'settings/application'],
    searchPhrases: [],
    sections: [
      {
        id: 'message-sending',
        labelKey: 'navigation.sections.message-sending',
        keywords: ['message', 'send', 'queue', 'immediate', 'steering', 'flowchat', '消息发送'],
        searchPhrases: [phrase('settings/application', 'messageSending.title'), phrase('settings/application', 'messageSending.duringTurn'), phrase('settings/application', 'messageSending.description')],
      },
      {
        id: 'text-selection',
        labelKey: 'navigation.sections.text-selection',
        keywords: ['selection', 'annotation', 'excerpt', 'toolbar', 'popup', 'flowchat', '划词'],
        searchPhrases: [phrase('settings/application', 'textSelection.title'), phrase('settings/application', 'textSelection.autoShowToolbar'), phrase('settings/application', 'textSelection.autoShowToolbarDescription')],
      },
      {
        id: 'shortcuts',
        labelKey: 'navigation.sections.shortcuts',
        keywords: ['keyboard', 'shortcut', 'keybinding', 'hotkey', '快捷键'],
        searchPhrases: [phrase('settings', 'keyboard.title'), phrase('settings', 'keyboard.description')],
      },
    ],
    load: () => import('./pages/application/InputSettingsPage'),
  }),
  definePage({
    id: 'application.network',
    categoryId: 'application',
    icon: Network,
    labelKey: 'navigation.pages.network.label',
    descriptionKey: 'navigation.pages.network.description',
    keywords: ['proxy', 'network', 'http', 'https', 'socks5', 'no_proxy', '代理', '网络'],
    namespaces: ['settings', 'settings/models', 'settings/default-model'],
    searchPhrases: [
      phrase('settings/default-model', 'sections.proxy'),
      phrase('settings/models', 'proxy.enable'),
      phrase('settings/models', 'proxy.url'),
    ],
    load: () => import('./pages/application/NetworkProxySettingsPage'),
  }),
  definePage({
    id: 'application.remote',
    categoryId: 'application',
    icon: Smartphone,
    labelKey: 'navigation.pages.remote.label',
    descriptionKey: 'navigation.pages.remote.description',
    keywords: ['ssh', 'remote', 'device', 'mobile', 'companion', 'relay', 'port forward', '远程', '设备', '手机', '端口转发'],
    namespaces: ['settings', 'settings/application'],
    searchPhrases: [],
    load: () => import('./pages/application/RemoteDevicesSettingsPage'),
  }),

  // 二、AI 与智能体（6 页）
  definePage({
    id: 'ai.models',
    categoryId: 'ai',
    icon: Cpu,
    labelKey: 'navigation.pages.models.label',
    descriptionKey: 'navigation.pages.models.description',
    keywords: ['model', 'provider', 'api key', 'base url', 'subscription', 'pool', 'tag', 'smart', 'magpie', 'ttft', '模型', '服务商', '订阅', '渠道同步'],
    namespaces: ['settings/models', 'settings/default-model', 'settings/media', 'components'],
    searchPhrases: [
      phrase('settings/models', 'title'),
      phrase('settings/models', 'sections.acquisition'),
      phrase('settings/models', 'sections.selectionModes'),
      phrase('settings/models', 'sections.pool'),
      phrase('settings/models', 'selectionModes.smart'),
      phrase('settings/models', 'pool.tagsLabel'),
      phrase('settings/default-model', 'sections.defaults'),
      phrase('settings/default-model', 'sections.providers'),
      phrase('settings/models', 'subscriptionAuth.sectionTitle'),
      phrase('settings/models', 'modelsDevCatalog.title'),
      phrase('settings/models', 'streamIdleTimeout.title'),
      phrase('settings/models', 'channelSync.title'),
    ],
    load: () => import('./pages/ai/ModelSettingsPage'),
  }),
  definePage({
    id: 'ai.media',
    categoryId: 'ai',
    icon: Mic,
    labelKey: 'navigation.pages.media.label',
    descriptionKey: 'navigation.pages.media.description',
    keywords: ['image', 'generation', 'picture', 'illustration', 'dashscope', 'dall-e', 'media', 'voice', 'stt', 'tts', 'speech', 'audio', 'microphone', '生图', '语音', '语音输入', '语音通话', '麦克风'],
    namespaces: ['settings', 'settings/media', 'settings/models', 'settings/default-model'],
    searchPhrases: [
      phrase('settings/media', 'title'),
      phrase('settings/media', 'subtitle'),
      phrase('settings/media', 'default.label'),
      phrase('settings/media', 'dialect.openaiImages.name'),
      phrase('settings/media', 'dialect.dashscopeNative.name'),
    ],
    load: () => import('./pages/ai/MediaVoiceSettingsPage'),
  }),
  definePage({
    id: 'ai.session',
    categoryId: 'ai',
    icon: MessageSquare,
    labelKey: 'navigation.pages.session.label',
    descriptionKey: 'navigation.pages.session.description',
    keywords: ['session', 'harness', 'mode', 'title', 'prompt', 'suggestion', 'btw', 'side question', '会话', '默认模式', '标题', '提示词建议', '侧问'],
    namespaces: ['settings', 'settings/runtime', 'settings/models', 'settings/application', 'flow-chat'],
    searchPhrases: [],
    sections: [
      {
        id: 'session',
        labelKey: 'navigation.sections.session',
        keywords: ['session', 'harness', 'mode', 'title', 'prompt', 'suggestion', '会话', '标题', '提示词'],
        searchPhrases: [phrase('settings/runtime', 'defaultHarness.title'), phrase('settings/models', 'sessionTitle.title')],
      },
      {
        id: 'btw',
        labelKey: 'navigation.sections.btw',
        keywords: ['btw', 'side question', 'side conversation', 'model', 'close', 'confirmation', '侧问'],
        searchPhrases: [phrase('settings/models', 'btwModel.title'), phrase('settings/models', 'btwModel.label'), phrase('settings/application', 'btwCloseConfirmation.label')],
      },
    ],
    load: () => import('./pages/ai/SessionSettingsPage'),
  }),
  definePage({
    id: 'ai.memory',
    categoryId: 'ai',
    icon: Brain,
    labelKey: 'navigation.pages.memory.label',
    descriptionKey: 'navigation.pages.memory.description',
    keywords: ['memory', 'remember', 'recall', 'consolidation', 'learning', 'knowledge', 'memory 2.0', 'workbench', 'embedding', 'vector', 'ollama', '记忆', '向量', '语义检索', '工作台'],
    namespaces: ['settings', 'settings/memory', 'settings/models', 'scenes/profile'],
    searchPhrases: [],
    sections: [
      {
        id: 'memory',
        labelKey: 'navigation.sections.memory',
        keywords: ['memory', 'remember', 'recall', 'consolidation', 'embedding', 'vector', 'ollama', '记忆', '向量', '嵌入'],
        searchPhrases: [
          phrase('settings/memory', 'title'),
          phrase('settings/memory', 'subtitle'),
          phrase('settings/memory', 'sections.embedding.title'),
          phrase('settings/memory', 'sections.basic.title'),
          phrase('settings/memory', 'sections.models.title'),
          phrase('settings/memory', 'sections.advanced.title'),
          phrase('settings/memory', 'fields.memoryEnabled.label'),
          phrase('settings/memory', 'fields.generateForBtwSessions.label'),
          phrase('settings/memory', 'fields.externalContextPolicy.label'),
          phrase('settings/memory', 'fields.extractModel.label'),
          phrase('settings/memory', 'fields.consolidationModel.label'),
          phrase('settings/memory', 'fields.maxRolloutsPerStartup.label'),
          phrase('settings/memory', 'fields.maxRolloutsScanLimit.label'),
          phrase('settings/memory', 'fields.phase1MaxConcurrency.label'),
        ],
      },
      {
        id: 'memory-workbench',
        labelKey: 'navigation.sections.memoryWorkbench',
        keywords: ['memory 2.0', 'memory workbench', 'semantic recall', '记忆工作台'],
        searchPhrases: [phrase('settings/memory', 'sections.workbench.title'), phrase('settings/memory', 'workbench.search.semantic')],
      },
    ],
    load: () => import('./pages/ai/MemorySettingsPage'),
  }),
  definePage({
    id: 'ai.execution',
    categoryId: 'ai',
    icon: Play,
    labelKey: 'navigation.pages.execution.label',
    descriptionKey: 'navigation.pages.execution.description',
    keywords: ['chief', 'super agent', 'patrol', 'orchestration', 'tool', 'presentation', 'ptc', 'timeout', 'parallel', 'concurrency', 'swarm', 'review', 'json repair', 'max rounds', 'budget', '编排', '巡检', '并发', '最大轮次', '审核容量'],
    namespaces: ['settings', 'settings/runtime', 'settings/agentic-tools', 'settings/review-capacity', 'settings/models', 'scenes/profile', 'flow-chat'],
    searchPhrases: [
      phrase('settings/runtime', 'toolExecution.sectionTitle'),
      phrase('settings/runtime', 'deferredToolLoading.sectionTitle'),
      phrase('settings/runtime', 'toolPresentation.mode'),
      phrase('settings/agentic-tools', 'config.forkSubagentDefaultModel'),
      phrase('settings/review-capacity', 'capacity.title'),
      phrase('settings/models', 'toolArgumentJsonRepair.title'),
    ],
    sections: [
      {
        id: 'chief',
        labelKey: 'navigation.sections.chief',
        keywords: ['chief', 'super agent', 'patrol', 'worker', '总控', '巡检', '编排'],
        searchPhrases: [phrase('scenes/profile', 'chief.title')],
      },
    ],
    load: () => import('./pages/ai/ExecutionSettingsPage'),
  }),
  definePage({
    id: 'ai.permissions',
    categoryId: 'ai',
    icon: ShieldCheck,
    labelKey: 'navigation.pages.permissions.label',
    descriptionKey: 'navigation.pages.permissions.description',
    keywords: ['permission', 'approval', 'auto approve', 'decision model', 'rules', 'allow', 'deny', 'full access', '权限', '审批', '自动审批', '规则'],
    namespaces: ['settings', 'settings/runtime'],
    searchPhrases: [
      phrase('settings/runtime', 'permissionPolicy.sectionTitle'),
      phrase('settings/runtime', 'permissionPolicy.globalRules'),
      phrase('settings/runtime', 'permissionPolicy.showInChatInput'),
    ],
    load: () => import('./pages/ai/PermissionsSettingsPage'),
  }),

  // 三、开发（3 页）
  definePage({
    id: 'development.editor',
    categoryId: 'development',
    icon: Code2,
    labelKey: 'navigation.pages.editor.label',
    descriptionKey: 'navigation.pages.editor.description',
    keywords: ['editor', 'font', 'indent', 'minimap', 'word wrap', 'format', 'auto save', 'line numbers', 'cursor', 'bracket', '缩略图', '行号', '自动保存', '括号', '光标', '换行'],
    namespaces: ['settings/editor'],
    searchPhrases: [
      phrase('settings/editor', 'title'),
      phrase('settings/editor', 'subtitle'),
      phrase('settings/editor', 'sections.appearance.title'),
      phrase('settings/editor', 'sections.behavior.title'),
      phrase('settings/editor', 'sections.display.title'),
      phrase('settings/editor', 'sections.advanced.title'),
    ],
    load: () => import('./pages/development/EditorSettingsPage'),
  }),
  definePage({
    id: 'development.terminal',
    categoryId: 'development',
    icon: SquareTerminal,
    labelKey: 'navigation.pages.terminal.label',
    descriptionKey: 'navigation.pages.terminal.description',
    keywords: ['terminal', 'shell', 'pwsh', 'powershell', 'font', 'cursor', 'scrollback', '终端', '光标', '回滚行数', '字体'],
    namespaces: ['settings', 'settings/application'],
    searchPhrases: [
      phrase('settings/application', 'terminal.sections.terminal'),
      phrase('settings/application', 'terminal.controls.description'),
    ],
    load: () => import('./pages/development/TerminalSettingsPage'),
  }),
  definePage({
    id: 'development.workspace',
    categoryId: 'development',
    icon: FolderGit2,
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
    load: () => import('./pages/development/WorkspaceGitSettingsPage'),
  }),

  // 四、工具与扩展（6 页）
  definePage({
    id: 'tools.mcp',
    categoryId: 'tools',
    icon: Plug,
    labelKey: 'navigation.pages.mcp.label',
    descriptionKey: 'navigation.pages.mcp.description',
    keywords: ['mcp', 'model context protocol', 'server', 'stdio', 'sse', 'tools', 'oauth'],
    namespaces: ['settings', 'settings/mcp-tools', 'settings/mcp', 'shared'],
    searchPhrases: [
      phrase('settings/mcp-tools', 'title'),
      phrase('settings/mcp', 'section.serverList.title'),
    ],
    load: () => import('./pages/tools/McpSettingsPage'),
  }),
  definePage({
    id: 'tools.web-search',
    categoryId: 'tools',
    icon: Globe,
    labelKey: 'navigation.pages.webSearch.label',
    descriptionKey: 'navigation.pages.webSearch.description',
    keywords: ['web search', 'exa', 'tavily', 'deepseek', 'keenable', 'http', 'provider', 'api key', '网页搜索', '联网'],
    namespaces: ['settings/web-search'],
    searchPhrases: [
      phrase('settings/web-search', 'title'),
      phrase('settings/web-search', 'sections.provider.title'),
      phrase('settings/web-search', 'sections.http.title'),
      phrase('settings/web-search', 'sections.credential.title'),
    ],
    load: () => import('./pages/tools/WebSearchSettingsPage'),
  }),
  definePage({
    id: 'tools.desktop-control',
    categoryId: 'tools',
    icon: MousePointerClick,
    labelKey: 'navigation.pages.browserDesktopControl.label',
    descriptionKey: 'navigation.pages.browserDesktopControl.description',
    keywords: [
      'browser', 'cdp', 'chrome', 'edge', 'remote debugging', 'connection',
      'links', 'built-in browser', 'external browser',
      'desktop', 'computer use', 'slipwing', 'accessibility', 'screen capture', 'mouse', 'keyboard',
      'token', 'external control', 'api', '桌面控制', '外控', '令牌',
    ],
    namespaces: ['settings', 'settings/runtime'],
    searchPhrases: [
      phrase('settings/runtime', 'computerUse.sectionTitle'),
      phrase('settings/runtime', 'computerUse.accessibility'),
      phrase('settings/runtime', 'computerUse.screenCapture'),
      phrase('settings/runtime', 'externalControl.title'),
      phrase('settings/runtime', 'browserLinks.sectionTitle'),
      phrase('settings/runtime', 'browserLinks.defaultTarget'),
      phrase('settings/runtime', 'browserLinks.builtin'),
      phrase('settings/runtime', 'browserLinks.external'),
      phrase('settings/runtime', 'browserLinks.browserTab'),
      phrase('settings/runtime', 'browserControl.sectionTitle'),
      phrase('settings/runtime', 'browserControl.preferredBrowser'),
      phrase('settings/runtime', 'browserControl.autoConnectOnStartup'),
    ],
    load: () => import('./pages/tools/DeviceControlSettingsPage'),
  }),
  definePage({
    id: 'tools.external-agents',
    categoryId: 'tools',
    icon: Bot,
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
    load: () => import('./pages/tools/ExternalAgentsSettingsPage'),
  }),
  definePage({
    id: 'tools.automation',
    categoryId: 'tools',
    icon: Workflow,
    labelKey: 'navigation.pages.automation.label',
    descriptionKey: 'navigation.pages.automation.description',
    keywords: ['automation', 'quick action', 'hook', 'lifecycle', 'command', 'scheduled', 'cron', '定时任务', '快捷动作', '自动化'],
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
    load: () => import('./pages/tools/AutomationSettingsPage'),
  }),
  definePage({
    id: 'tools.modules',
    categoryId: 'tools',
    icon: LayoutGrid,
    labelKey: 'navigation.pages.modules.label',
    descriptionKey: 'navigation.pages.modules.description',
    keywords: ['modules', 'panels', 'extensions', 'plugin', 'local panel', 'import', 'skill market', 'registry', 'opencode', '插件', '市场', '模块'],
    namespaces: ['settings', 'common', 'settings/skills'],
    searchPhrases: [
      phrase('common', 'modules.optionalModulesTitle'),
      phrase('common', 'modules.importTitle'),
    ],
    load: () => import('./pages/tools/ModulesPanelsSettingsPage'),
  }),

  // 五、数据与维护（5 页：含过渡期 data.usage）
  definePage({
    id: 'data.usage',
    categoryId: 'data',
    icon: ChartNoAxesCombined,
    labelKey: 'navigation.pages.usage.label',
    descriptionKey: 'navigation.pages.usage.description',
    keywords: ['usage', 'token', 'cost', 'statistics', 'request', 'cache', 'history', '调用统计', '用量'],
    namespaces: ['settings/usage'],
    searchPhrases: [phrase('settings/usage', 'title'), phrase('settings/usage', 'subtitle')],
    load: () => import('./pages/data/UsageStatisticsSettingsPage'),
  }),
  definePage({
    id: 'data.storage',
    categoryId: 'data',
    icon: HardDrive,
    labelKey: 'navigation.pages.storage.label',
    descriptionKey: 'navigation.pages.storage.description',
    keywords: ['storage', 'disk', 'space', 'cleanup', 'snapshot', 'history', 'data dir', '存储', '快照', '数据目录', '清理'],
    namespaces: ['settings'],
    searchPhrases: [phrase('settings', 'storage.snapshots'), phrase('settings', 'storage.cleanup')],
    load: () => import('./pages/data/StorageSettingsPage'),
  }),
  definePage({
    id: 'data.backup',
    categoryId: 'data',
    icon: DatabaseBackup,
    labelKey: 'navigation.pages.backup.label',
    descriptionKey: 'navigation.pages.backup.description',
    keywords: ['backup', 'export', 'import', 'reset', 'external import', 'integrations', 'ecosystem', 'opencode', 'claude code', 'codex', 'cursor', '导入', '导出', '备份', '重置', '外部导入', '迁移'],
    namespaces: ['settings', 'scenes/ecosystem-compatibility', 'settings/external-apps', 'settings/acp-agents'],
    searchPhrases: [
      phrase('scenes/ecosystem-compatibility', 'title'),
      phrase('scenes/ecosystem-compatibility', 'applications.title'),
    ],
    sections: [
      {
        id: 'backup',
        labelKey: 'navigation.sections.backup',
        keywords: ['backup', 'export', 'import', 'reset', '备份', '导出', '重置'],
        searchPhrases: [phrase('settings', 'advanced.data.export'), phrase('settings', 'advanced.data.import')],
      },
      {
        id: 'external-import',
        labelKey: 'navigation.sections.external-import',
        keywords: ['external import', 'claude code', 'codex', 'opencode', '外部导入', '迁移'],
        searchPhrases: [phrase('scenes/ecosystem-compatibility', 'title')],
      },
    ],
    load: () => import('./pages/data/BackupImportSettingsPage'),
  }),
  definePage({
    id: 'data.archived',
    categoryId: 'data',
    icon: Archive,
    labelKey: 'navigation.pages.archivedSessions.label',
    descriptionKey: 'navigation.pages.archivedSessions.description',
    keywords: ['archive', 'archived', 'session', 'restore', 'unarchive', 'delete', 'history', '已归档会话', '恢复'],
    namespaces: ['common'],
    searchPhrases: [
      phrase('common', 'nav.sessions.archivedSessions'),
      phrase('common', 'nav.sessions.archivedSessionsDescription'),
      phrase('common', 'nav.sessions.restore'),
    ],
    load: () => import('./pages/data/ArchivedSessionsSettingsPage'),
  }),
  definePage({
    id: 'data.diagnostics',
    categoryId: 'data',
    icon: Stethoscope,
    labelKey: 'navigation.pages.diagnostics.label',
    descriptionKey: 'navigation.pages.diagnostics.description',
    keywords: ['log', 'logging', 'diagnostics', 'debug', 'maintenance', 'trace', 'exchange', 'flowchat', '日志', '诊断', '报文追踪'],
    namespaces: ['settings', 'settings/application'],
    searchPhrases: [
      phrase('settings/application', 'logging.sections.logging'),
      phrase('settings/application', 'logging.sections.level'),
      phrase('settings/application', 'logging.diagnostics.label'),
    ],
    load: () => import('./pages/data/DiagnosticsSettingsPage'),
  }),
] as const;

export interface SettingsCategory {
  id: SettingsCategoryId;
  labelKey: string;
  pages: readonly SettingsPageManifest[];
}

const CATEGORY_ORDER: readonly SettingsCategoryId[] = ['application', 'ai', 'development', 'tools', 'data'];

export const SETTINGS_CATEGORIES: readonly SettingsCategory[] = CATEGORY_ORDER.map((categoryId) => ({
  id: categoryId,
  labelKey: `navigation.categories.${categoryId}`,
  pages: SETTINGS_PAGE_MANIFESTS.filter((page) => page.categoryId === categoryId),
}));

export const DEFAULT_SETTINGS_PAGE_ID: SettingsPageId = 'application.general';

const PAGE_BY_ID = new Map(SETTINGS_PAGE_MANIFESTS.map((page) => [page.id, page]));
const readyPages = new Set<SettingsPageId>();
const pendingPages = new Map<SettingsPageId, Promise<void>>();
let allSearchNamespacesPromise: Promise<void> | null = null;

export function getSettingsPageManifest(pageId: SettingsPageId): SettingsPageManifest {
  return PAGE_BY_ID.get(pageId) ?? PAGE_BY_ID.get(DEFAULT_SETTINGS_PAGE_ID)!;
}

export function isSettingsPageId(value: string): value is SettingsPageId {
  return PAGE_BY_ID.has(value as SettingsPageId);
}

export function isSettingsPageReady(pageId: SettingsPageId): boolean {
  return readyPages.has(pageId);
}

async function preloadNamespaces(namespaces: readonly I18nNamespace[]): Promise<void> {
  const { i18nService } = await import('@/infrastructure/i18n/core/I18nService');
  await Promise.all(namespaces.map((namespace) => i18nService.loadNamespace(namespace)));
}

export function preloadSettingsShell(): Promise<void> {
  return preloadNamespaces(['settings']);
}

export function preloadAllSettingsSearchNamespaces(): Promise<void> {
  if (allSearchNamespacesPromise) return allSearchNamespacesPromise;
  const namespaces = new Set<I18nNamespace>(['settings']);
  for (const page of SETTINGS_PAGE_MANIFESTS) {
    for (const ns of page.namespaces) namespaces.add(ns);
    for (const entry of [page, ...(page.sections ?? []), ...(page.views ?? [])]) {
      for (const { namespace } of entry.searchPhrases) namespaces.add(namespace);
    }
  }
  allSearchNamespacesPromise = preloadNamespaces(Array.from(namespaces)).catch(() => {
    allSearchNamespacesPromise = null;
  });
  return allSearchNamespacesPromise;
}

export function preloadSettingsPage(pageId: SettingsPageId): Promise<void> {
  const scope = getActiveSurfaceScope();
  const prefetchData = () => {
    void import('./settingsDataPreload').then(({ preloadSettingsData }) => {
      if (scope.isCurrent()) return preloadSettingsData(pageId);
    }).catch(() => undefined);
  };
  if (readyPages.has(pageId)) {
    prefetchData();
    return Promise.resolve();
  }
  const pending = pendingPages.get(pageId);
  if (pending) return pending;
  const page = getSettingsPageManifest(pageId);
  const namespaces = preloadNamespaces(['settings', ...page.namespaces]);
  // Legacy configuration projections can use translated labels while normalizing.
  void namespaces.then(prefetchData).catch(() => undefined);
  const request = Promise.all([page.load(), namespaces])
    .then(([module]) => {
      page.resolvedComponent = module.default;
      readyPages.add(pageId);
    })
    .finally(() => { pendingPages.delete(pageId); });
  pendingPages.set(pageId, request);
  return request;
}
