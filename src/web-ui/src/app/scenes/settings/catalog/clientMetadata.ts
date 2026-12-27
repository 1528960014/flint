import type { SettingsPageManifest, SettingsSearchPhrase } from '../settingsRegistry';

type Metadata = Omit<SettingsPageManifest, 'id' | 'categoryId' | 'icon' | 'component' | 'load'>;
const phrase = (namespace: SettingsSearchPhrase['namespace'], key: string) => ({ namespace, key });

export const clientMetadata = {
  'application.general': {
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
        keywords: ['update', 'release', 'version', 'preview', 'stable', '更新', '版本', '自动更新', '自動更新'],
        searchPhrases: [phrase('settings/application', 'updates.title')],
      },
    ],
  },
  'application.appearance': {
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
  },
  'application.input': {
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
  },
  'application.network': {
    labelKey: 'navigation.pages.network.label',
    descriptionKey: 'navigation.pages.network.description',
    keywords: ['proxy', 'network', 'http', 'https', 'socks5', '代理', '网络'],
    namespaces: ['settings', 'settings/models', 'settings/default-model'],
    searchPhrases: [
      phrase('settings/default-model', 'sections.proxy'),
      phrase('settings/models', 'proxy.enable'),
      phrase('settings/models', 'proxy.url'),
    ],
    sections: [
      {
        id: 'proxy-auth',
        labelKey: 'networkProxy.authDisclosure',
        keywords: ['代理认证', '代理認證', 'proxy auth'],
        searchPhrases: [phrase('settings/models', 'proxy.username'), phrase('settings/models', 'proxy.password')],
      },
    ],
  },
  'application.remote': {
    labelKey: 'navigation.pages.remote.label',
    descriptionKey: 'navigation.pages.remote.description',
    keywords: ['ssh', 'remote', 'device', 'mobile', 'companion', 'relay', 'port forward', '远程', '设备', '远程设备', '遠端裝置', '手机', '端口转发'],
    namespaces: ['settings', 'settings/application'],
    searchPhrases: [],
    sections: [
      {
        id: 'weixin',
        labelKey: 'remoteDevices.weixin.title',
        keywords: ['微信', '微信连接', '扫码', '扫码连接', '微信推送', '微信連線', '掃碼', 'wechat', 'weixin', 'qr code'],
        searchPhrases: [phrase('settings', 'remoteDevices.weixin.scanConnect')],
      },
    ],
  },
} satisfies Record<string, Metadata>;
