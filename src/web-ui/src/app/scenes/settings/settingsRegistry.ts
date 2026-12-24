import type { I18nNamespace } from '@/infrastructure/i18n/types';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { lazyWithRecovery, type RecoverableLazyComponent } from '@/shared/utils/lazyWithRecovery';
import {
  Bot,
  Brain,
  Cpu,
  FolderGit2,
  HardDrive,
  Keyboard,
  MessageSquare,
  MousePointerClick,
  Palette,
  Play,
  Plug,
  Settings2,
  Stethoscope,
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
  // 一、应用与环境（3 页）
  definePage({
    id: 'application.general',
    categoryId: 'application',
    icon: Settings2,
    labelKey: 'navigation.pages.general.label',
    descriptionKey: 'navigation.pages.general.description',
    keywords: [
      'startup', 'launch', 'update', 'sleep', 'window', 'tray', 'notification', 'language', 'locale', 'about',
      'proxy', 'network', 'http', 'https', 'socks5',
      '更新', '托盘', '关于', '开机自启', '语言', '代理', '网络',
    ],
    namespaces: ['settings', 'settings/application', 'settings/models', 'settings/default-model'],
    searchPhrases: [
      phrase('settings/application', 'appearance.language'),
      phrase('settings/application', 'applicationGroups.startup.title'),
      phrase('settings/application', 'applicationGroups.windowAndNotifications.title'),
      phrase('settings/application', 'launchAtLogin.toggleLabel'),
      phrase('settings/application', 'preventSleep.toggleLabel'),
      phrase('settings/application', 'notifications.title'),
      phrase('settings/default-model', 'sections.proxy'),
      phrase('settings/models', 'proxy.enable'),
      phrase('settings/models', 'proxy.url'),
    ],
    sections: [
      {
        id: 'updates',
        labelKey: 'navigation.sections.updates',
        keywords: ['update', 'release', 'version', 'preview', 'stable', '更新', '版本', '自动更新', '自動更新'],
        searchPhrases: [phrase('settings/application', 'updates.title')],
      },
      {
        id: 'proxy',
        labelKey: 'navigation.sections.proxy',
        keywords: ['proxy', 'network', 'http', 'https', 'socks5', '代理', '网络', '网络代理'],
        searchPhrases: [
          phrase('settings/default-model', 'sections.proxy'),
          phrase('settings/models', 'proxy.enable'),
          phrase('settings/models', 'proxy.url'),
        ],
      },
      {
        id: 'proxy-auth',
        labelKey: 'networkProxy.authDisclosure',
        keywords: ['代理认证', '代理認證', 'proxy auth'],
        searchPhrases: [phrase('settings/models', 'proxy.username'), phrase('settings/models', 'proxy.password')],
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
      '皮肤', '角色', '小卡片', '侧边栏', '主题', '字体', '字号', '字体大小', '字型大小',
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
        id: 'chat-width',
        labelKey: 'settings/appearance:contentWidth.title',
        keywords: ['聊天宽度', '对话内容宽度', '對話寬度', 'chat width'],
        searchPhrases: [phrase('settings/appearance', 'contentWidth.title')],
      },
      {
        id: 'sidebar-navigation',
        labelKey: 'navigation.sections.sidebar-navigation',
        keywords: ['sidebar', 'navigation', 'pin', 'order', '侧边栏', '导航'],
        searchPhrases: [phrase('settings/appearance', 'sidebar.title'), phrase('settings/appearance', 'sidebar.available')],
      },
      {
        id: 'desktop-cards',
        labelKey: 'navigation.sections.desktop-cards',
        keywords: ['desktop', 'card', 'pin', 'widget', '小卡片', '桌面卡片'],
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

  // 二、AI 与智能体（4 页）
  definePage({
    id: 'ai.models',
    categoryId: 'ai',
    icon: Cpu,
    labelKey: 'navigation.pages.models.label',
    descriptionKey: 'navigation.pages.models.description',
    keywords: ['model', 'provider', 'api key', 'base url', 'subscription', 'pool', 'tag', 'smart', 'magpie', '模型池', '图像理解', '多模态', '智能路由', '默认模型', '模型', '服务商', '订阅', '渠道同步'],
    namespaces: ['settings/models', 'settings/default-model', 'settings/media', 'components'],
    searchPhrases: [
      phrase('settings/models', 'title'),
      phrase('settings/models', 'sections.acquisition'),
      phrase('settings/models', 'sections.selectionModes'),
      phrase('settings/models', 'sections.pool'),
      phrase('settings/models', 'pool.tagsLabel'),
      phrase('settings/default-model', 'sections.defaults'),
      phrase('settings/default-model', 'sections.providers'),
      phrase('settings/models', 'modelsDevCatalog.title'),
      phrase('settings/models', 'streamIdleTimeout.title'),
      phrase('settings/models', 'channelSync.title'),
    ],
    sections: [
      {
        id: 'stream-timeouts',
        labelKey: 'settings/models:streamIdleTimeout.title',
        keywords: ['ttft', 'timeout', 'first token', '首包超时', '首字节超时', '首字節逾時', '首次响应超时', '空闲超时', '超时'],
        searchPhrases: [phrase('settings/models', 'streamTtftTimeout.label'), phrase('settings/models', 'streamIdleTimeout.label')],
      },
    ],
    load: () => import('./pages/ai/ModelSettingsPage'),
  }),
  definePage({
    id: 'ai.session',
    categoryId: 'ai',
    icon: MessageSquare,
    labelKey: 'navigation.pages.session.label',
    descriptionKey: 'navigation.pages.session.description',
    keywords: [
      'session', 'harness', 'mode', 'title', 'prompt', 'suggestion', 'btw', 'side question',
      'image', 'generation', 'picture', 'illustration', 'dashscope', 'dall-e', 'media', 'voice', 'stt', 'speech', 'audio', 'microphone',
      '会话', '默认模式', '标题', '提示词建议', '侧问', '生图', '语音', '语音输入', '麦克风',
    ],
    namespaces: ['settings', 'settings/runtime', 'settings/models', 'settings/default-model', 'settings/media', 'settings/application', 'flow-chat'],
    searchPhrases: [
      phrase('settings/media', 'title'),
      phrase('settings/media', 'subtitle'),
      phrase('settings/media', 'default.label'),
      phrase('settings/media', 'dialect.openaiImages.name'),
      phrase('settings/media', 'dialect.dashscopeNative.name'),
    ],
    sections: [
      {
        id: 'session',
        labelKey: 'navigation.sections.session',
        keywords: ['session', 'harness', 'mode', 'title', 'prompt', 'suggestion', '会话', '标题', '提示词'],
        searchPhrases: [phrase('settings/runtime', 'defaultHarness.title'), phrase('settings/models', 'sessionTitle.title')],
      },
      {
        id: 'compaction',
        labelKey: 'settings/models:compaction.title',
        keywords: ['上下文', '上下文压缩', '自动压缩上下文', '壓縮', '压缩', 'compaction', 'context compression'],
        searchPhrases: [phrase('settings/models', 'compaction.title')],
      },
      {
        id: 'btw',
        labelKey: 'navigation.sections.btw',
        keywords: ['btw', 'side question', 'side conversation', 'model', 'close', 'confirmation', '侧问'],
        searchPhrases: [phrase('settings/models', 'btwModel.title'), phrase('settings/models', 'btwModel.label'), phrase('settings/application', 'btwCloseConfirmation.label')],
      },
      {
        id: 'voice-input',
        labelKey: 'navigation.sections.voice-input',
        keywords: ['voice', 'stt', 'speech', 'audio', 'microphone', '麦克风', '语音输入', '语音'],
        searchPhrases: [phrase('settings', 'mediaVoice.voiceInput.description')],
      },
      {
        id: 'image-generation',
        labelKey: 'settings/media:title',
        keywords: ['图像生成', '生图', '生成图片', 'image generation', '绘图'],
        searchPhrases: [phrase('settings/media', 'title')],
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
        keywords: ['memory', 'remember', 'recall', 'consolidation', '记忆', '嵌入'],
        searchPhrases: [
          phrase('settings/memory', 'title'),
          phrase('settings/memory', 'subtitle'),
          phrase('settings/memory', 'sections.embedding.title'),
          phrase('settings/memory', 'sections.basic.title'),
          phrase('settings/memory', 'fields.memoryEnabled.label'),
        ],
      },
      {
        id: 'vector',
        labelKey: 'memoryExtra.chiefVectorTitle',
        keywords: ['向量', '向量维度', '向量維度', 'vector', 'embedding', 'ollama', 'dimensions'],
        searchPhrases: [phrase('settings', 'memoryExtra.chiefVectorDimensions'), phrase('settings', 'memoryExtra.chiefVectorProvider')],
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
    keywords: [
      'chief', 'super agent', 'patrol', 'orchestration', 'concurrency', 'max rounds', 'budget',
      'permission', 'approval', 'auto approve', 'decision model', 'rules', 'allow', 'deny', 'full access',
      'automation', 'quick action', 'hook', 'lifecycle', 'command', 'scheduled', 'cron',
      '编排', '巡检', '并发', '最大轮次', '权限', '审批', '自动审批', '规则', '安全', '定时任务', '计划任务', '快捷动作', '自动化',
    ],
    namespaces: ['settings', 'settings/runtime', 'settings/agentic-tools', 'settings/quick-actions', 'settings/hooks', 'scenes/profile'],
    searchPhrases: [
      phrase('settings/agentic-tools', 'config.subagentMaxConcurrency'),
      phrase('settings/runtime', 'permissionPolicy.sectionTitle'),
      phrase('settings/runtime', 'permissionPolicy.globalRules'),
      phrase('settings/runtime', 'permissionPolicy.approvalModel'),
      phrase('settings/runtime', 'permissionPolicy.approvalTimeout'),
      phrase('settings/runtime', 'permissionPolicy.showInChatInput'),
    ],
    sections: [
      {
        id: 'permissions',
        labelKey: 'navigation.sections.permissions',
        keywords: ['permission', 'approval', 'auto approve', 'decision model', 'rules', 'allow', 'deny', 'full access', '权限', '审批', '自动审批模型', '审批超时', '全局规则', '安全'],
        searchPhrases: [
          phrase('settings/runtime', 'permissionPolicy.sectionTitle'),
          phrase('settings/runtime', 'permissionPolicy.globalRules'),
          phrase('settings/runtime', 'permissionPolicy.approvalModel'),
          phrase('settings/runtime', 'permissionPolicy.approvalTimeout'),
        ],
      },
      {
        id: 'execution-budget',
        labelKey: 'executionBudget.maxRounds',
        keywords: ['执行预算', '最大推理轮次', '轮次', '最大推理輪次', 'max rounds', 'max_rounds', 'budget'],
        searchPhrases: [phrase('settings', 'executionBudget.title')],
      },
      {
        id: 'subagents',
        labelKey: 'settings/agentic-tools:section.subagents.title',
        keywords: ['子代理', '子智能体', '子代理并发', '子代理並行', '子智能体并发', 'subagent', 'subagent concurrency'],
        searchPhrases: [phrase('settings/agentic-tools', 'config.subagentMaxConcurrency')],
      },
      {
        id: 'chief',
        labelKey: 'navigation.sections.chief',
        keywords: ['chief', 'super agent', 'patrol', 'worker', '总控', '巡检', '编排'],
        searchPhrases: [phrase('scenes/profile', 'chief.title')],
      },
      {
        id: 'automation',
        labelKey: 'navigation.sections.automation',
        keywords: ['automation', 'scheduled', 'cron', '定时任务', '计划任务', '自动化'],
        searchPhrases: [phrase('settings', 'automationExtra.scheduledJobsTitle')],
      },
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
    load: () => import('./pages/ai/ExecutionSettingsPage'),
  }),

  // 三、开发（1 页）
  definePage({
    id: 'development.workspace',
    categoryId: 'development',
    icon: FolderGit2,
    labelKey: 'navigation.pages.workspaceGit.label',
    descriptionKey: 'navigation.pages.workspaceGit.description',
    keywords: [
      'editor', 'font', 'indent', 'minimap', 'word wrap', 'format', 'auto save', 'line numbers', 'cursor', 'bracket',
      'terminal', 'shell', 'pwsh', 'powershell', 'scrollback',
      'workspace', 'git', 'worktree', 'isolation', 'branch', 'encoding', 'exclude', 'line ending',
      '编辑器', '缩略图', '代码缩略图', '自动换行', '行号', '自动保存', '括号', '光标', '换行',
      '终端', '回滚行数', '工作区', '忽略文件', '编码', '换行符',
    ],
    namespaces: ['settings', 'settings/editor', 'settings/application', 'worktrees', 'settings/runtime', 'settings/quick-actions'],
    searchPhrases: [
      phrase('settings/editor', 'title'),
      phrase('settings/editor', 'subtitle'),
      phrase('settings/editor', 'sections.appearance.title'),
      phrase('settings/editor', 'sections.behavior.title'),
      phrase('settings/editor', 'sections.display.title'),
      phrase('settings/editor', 'sections.advanced.title'),
      phrase('settings/application', 'terminal.sections.terminal'),
      phrase('settings/application', 'terminal.controls.description'),
    ],
    sections: [
      {
        id: 'editor',
        labelKey: 'navigation.sections.editor',
        keywords: ['editor', 'font', 'indent', 'minimap', 'word wrap', 'format', 'auto save', 'line numbers', 'bracket', '编辑器', '代码缩略图', '缩略图', '自动换行', '自动保存'],
        searchPhrases: [
          phrase('settings/editor', 'title'),
          phrase('settings/editor', 'sections.appearance.title'),
          phrase('settings/editor', 'sections.display.title'),
        ],
      },
      {
        id: 'terminal',
        labelKey: 'navigation.sections.terminal',
        keywords: ['terminal', 'shell', 'pwsh', 'powershell', 'scrollback', '终端', '回滚行数'],
        searchPhrases: [
          phrase('settings/application', 'terminal.sections.terminal'),
          phrase('settings/application', 'terminal.controls.description'),
        ],
      },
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

  // 四、工具与连接（3 页）
  definePage({
    id: 'tools.mcp',
    categoryId: 'tools',
    icon: Plug,
    labelKey: 'navigation.pages.mcp.label',
    descriptionKey: 'navigation.pages.mcp.description',
    keywords: [
      'mcp', 'model context protocol', 'server', 'mcp json', '高级 JSON', 'stdio', 'sse', 'tools', 'oauth',
      'web search', 'exa', 'tavily', 'deepseek', 'keenable', 'http', 'provider', 'api key',
      'modules', 'panels', 'extensions', 'plugin', 'local panel', 'import', 'skill market', 'registry', 'opencode',
      '网页搜索', '搜索引擎', '联网', '插件', '市场', '模块',
    ],
    namespaces: ['settings', 'settings/mcp-tools', 'settings/mcp', 'settings/web-search', 'settings/skills', 'common', 'shared'],
    searchPhrases: [
      phrase('settings/mcp-tools', 'title'),
      phrase('settings/mcp', 'section.serverList.title'),
      phrase('settings/web-search', 'title'),
      phrase('settings/web-search', 'sections.provider.title'),
      phrase('settings/web-search', 'sections.http.title'),
      phrase('settings/web-search', 'sections.credential.title'),
      phrase('common', 'modules.optionalModulesTitle'),
      phrase('common', 'modules.importTitle'),
    ],
    sections: [
      {
        id: 'mcp',
        labelKey: 'navigation.sections.mcp',
        keywords: ['mcp', 'model context protocol', 'server', 'stdio', 'sse', 'oauth'],
        searchPhrases: [phrase('settings/mcp-tools', 'title'), phrase('settings/mcp', 'section.serverList.title')],
      },
      {
        id: 'web-search',
        labelKey: 'navigation.sections.web-search',
        keywords: ['web search', 'exa', 'tavily', 'deepseek', 'keenable', '搜索引擎', '网页搜索', '联网'],
        searchPhrases: [
          phrase('settings/web-search', 'title'),
          phrase('settings/web-search', 'sections.provider.title'),
          phrase('settings/web-search', 'sections.credential.title'),
        ],
      },
      {
        id: 'modules',
        labelKey: 'navigation.sections.modules',
        keywords: ['modules', 'panels', 'extensions', 'plugin', 'skill market', '插件', '市场', '模块'],
        searchPhrases: [
          phrase('common', 'modules.optionalModulesTitle'),
          phrase('common', 'modules.importTitle'),
        ],
      },
    ],
    load: () => import('./pages/tools/McpSettingsPage'),
  }),
  definePage({
    id: 'tools.desktop-control',
    categoryId: 'tools',
    icon: MousePointerClick,
    labelKey: 'navigation.pages.browserDesktopControl.label',
    descriptionKey: 'navigation.pages.browserDesktopControl.description',
    keywords: [
      'browser', 'chrome', 'edge', '电脑控制', 'desktop', 'computer use', 'slipwing', 'accessibility', 'screen capture', 'mouse', 'keyboard',
      'token', 'external control', 'api', '桌面控制', '浏览器', '外控', '令牌',
      'ssh', 'remote', 'device', 'mobile', 'companion', 'relay', 'port forward', '远程', '设备', '远程设备', '遠端裝置', '手机', '端口转发',
    ],
    namespaces: ['settings', 'settings/runtime', 'settings/application'],
    searchPhrases: [
      phrase('settings/runtime', 'computerUse.sectionTitle'),
      phrase('settings/runtime', 'externalControl.title'),
    ],
    sections: [
      {
        id: 'desktop-control',
        labelKey: 'navigation.sections.desktop-control',
        keywords: ['browser', 'chrome', 'edge', '电脑控制', 'desktop', 'computer use', 'slipwing', '浏览器', '桌面控制'],
        searchPhrases: [
          phrase('settings/runtime', 'computerUse.sectionTitle'),
          phrase('settings/runtime', 'externalControl.title'),
        ],
      },
      {
        id: 'remote-devices',
        labelKey: 'navigation.sections.remote-devices',
        keywords: ['ssh', 'remote', 'device', 'mobile', 'companion', 'relay', 'port forward', '远程', '设备', '远程设备', '遠端裝置', '端口转发'],
        searchPhrases: [phrase('settings', 'remoteDevices.ssh.title')],
      },
      {
        id: 'weixin',
        labelKey: 'remoteDevices.weixin.title',
        keywords: ['微信', '微信连接', '扫码', '扫码连接', '微信推送', '微信連線', '掃碼', 'wechat', 'weixin', 'qr code'],
        searchPhrases: [phrase('settings', 'remoteDevices.weixin.scanConnect')],
      },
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

  // 五、数据与维护（2 页）
  definePage({
    id: 'data.storage',
    categoryId: 'data',
    icon: HardDrive,
    labelKey: 'navigation.pages.storage.label',
    descriptionKey: 'navigation.pages.storage.description',
    keywords: [
      'storage', 'disk', 'space', 'cleanup', 'snapshot', 'history', 'data dir',
      'backup', 'export', 'import', 'reset',
      'archive', 'archived', 'session', 'restore', 'unarchive', 'delete',
      '存储', '快照', '数据目录', '清理', '导入', '导出', '备份', '重置', '已归档会话', '撤销归档', '恢复', '归档',
    ],
    namespaces: ['settings', 'common'],
    searchPhrases: [
      phrase('settings', 'storage.snapshots'),
      phrase('settings', 'storage.cleanup'),
      phrase('settings', 'backupImport.title'),
      phrase('common', 'nav.sessions.archivedSessions'),
    ],
    sections: [
      {
        id: 'storage',
        labelKey: 'navigation.sections.storage',
        keywords: ['storage', 'disk', 'space', 'cleanup', 'snapshot', '存储', '清理', '快照'],
        searchPhrases: [phrase('settings', 'storage.snapshots'), phrase('settings', 'storage.cleanup')],
      },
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
      {
        id: 'archived',
        labelKey: 'navigation.sections.archived',
        keywords: ['archive', 'archived', 'session', 'restore', 'unarchive', '归档', '已归档会话', '撤销归档'],
        searchPhrases: [
          phrase('common', 'nav.sessions.archivedSessions'),
          phrase('common', 'nav.sessions.archivedSessionsDescription'),
          phrase('common', 'nav.sessions.restore'),
        ],
      },
    ],
    load: () => import('./pages/data/StorageSettingsPage'),
  }),
  definePage({
    id: 'data.diagnostics',
    categoryId: 'data',
    icon: Stethoscope,
    labelKey: 'navigation.pages.diagnostics.label',
    descriptionKey: 'navigation.pages.diagnostics.description',
    keywords: [
      'usage', 'token', 'cost', 'statistics', 'request', 'cache', 'history',
      'log', 'logging', 'diagnostics', 'debug', 'maintenance', 'trace', 'exchange', 'flowchat',
      '调用统计', '统计', '用量', '日志', '诊断', '报文追踪',
    ],
    namespaces: ['settings', 'settings/application', 'settings/usage'],
    searchPhrases: [
      phrase('settings/usage', 'title'),
      phrase('settings/usage', 'subtitle'),
      phrase('settings/application', 'logging.sections.logging'),
      phrase('settings/application', 'logging.sections.level'),
      phrase('settings/application', 'logging.diagnostics.label'),
    ],
    sections: [
      {
        id: 'usage',
        labelKey: 'navigation.sections.usage',
        keywords: ['usage', 'token', 'cost', 'statistics', 'request', 'cache', '调用统计', '统计', '用量'],
        searchPhrases: [phrase('settings/usage', 'title'), phrase('settings/usage', 'subtitle')],
      },
      {
        id: 'diagnostics',
        labelKey: 'navigation.sections.diagnostics',
        keywords: ['log', 'logging', 'diagnostics', 'debug', 'trace', 'exchange', '日志', '诊断', '报文追踪'],
        searchPhrases: [
          phrase('settings/application', 'logging.sections.logging'),
          phrase('settings/application', 'logging.sections.level'),
          phrase('settings/application', 'logging.diagnostics.label'),
        ],
      },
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
