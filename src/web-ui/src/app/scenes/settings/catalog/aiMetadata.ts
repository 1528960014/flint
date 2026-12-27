import type { SettingsPageManifest, SettingsSearchPhrase } from '../settingsRegistry';

type Metadata = Omit<SettingsPageManifest, 'id' | 'categoryId' | 'icon' | 'component' | 'load'>;
const phrase = (namespace: SettingsSearchPhrase['namespace'], key: string) => ({ namespace, key });

export const aiMetadata = {
  'ai.models': {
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
  },
  'ai.media': {
    labelKey: 'navigation.pages.media.label',
    descriptionKey: 'mediaVoice.voiceInput.description',
    keywords: ['image', 'generation', 'picture', 'illustration', 'dashscope', 'dall-e', 'media', 'voice', 'stt', 'speech', 'audio', 'microphone', '生图', '语音', '语音输入', '麦克风'],
    namespaces: ['settings', 'settings/media', 'settings/models', 'settings/default-model'],
    searchPhrases: [
      phrase('settings/media', 'title'),
      phrase('settings/media', 'subtitle'),
      phrase('settings/media', 'default.label'),
      phrase('settings/media', 'dialect.openaiImages.name'),
      phrase('settings/media', 'dialect.dashscopeNative.name'),
    ],
    sections: [
      {
        id: 'image-generation',
        labelKey: 'settings/media:title',
        keywords: ['图像生成', '生图', '生成图片', 'image generation', '绘图'],
        searchPhrases: [phrase('settings/media', 'title')],
      },
    ],
  },
  'ai.session': {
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
    ],
  },
  'ai.memory': {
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
  },
  'ai.execution': {
    labelKey: 'navigation.pages.execution.label',
    descriptionKey: 'navigation.pages.execution.description',
    keywords: ['chief', 'super agent', 'patrol', 'orchestration', 'concurrency', 'max rounds', 'budget', '编排', '巡检', '并发', '最大轮次'],
    namespaces: ['settings', 'settings/runtime', 'settings/agentic-tools', 'scenes/profile'],
    searchPhrases: [
      phrase('settings/agentic-tools', 'config.subagentMaxConcurrency'),
    ],
    sections: [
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
    ],
  },
  'ai.permissions': {
    labelKey: 'navigation.pages.permissions.label',
    descriptionKey: 'navigation.pages.permissions.description',
    keywords: ['permission', 'approval', 'auto approve', 'decision model', 'rules', 'allow', 'deny', 'full access', '权限', '审批', '自动审批', '规则', '安全'],
    namespaces: ['settings', 'settings/runtime'],
    searchPhrases: [
      phrase('settings/runtime', 'permissionPolicy.sectionTitle'),
      phrase('settings/runtime', 'permissionPolicy.globalRules'),
      phrase('settings/runtime', 'permissionPolicy.approvalModel'),
      phrase('settings/runtime', 'permissionPolicy.approvalTimeout'),
      phrase('settings/runtime', 'permissionPolicy.showInChatInput'),
    ],
  },
} satisfies Record<string, Metadata>;
