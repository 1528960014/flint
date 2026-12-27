import type { SettingsDestination, SettingsPageId, SettingsSectionId } from '../settingsTypes';
import { legacyIds, LEGACY_DESTINATION_REDIRECTS, compose } from './pagesComposer';
import type { Label } from './labels';
import { legacyFields } from './legacyFields';

type Kind = 'switch' | 'text' | 'number' | 'choice' | 'drill' | 'secret' | 'action' | 'info';
export type Policy = 'immediate' | 'next_session' | 'restart_required';
export interface Entry extends SettingsDestination {
  id: string;
  titleKey?: string;
  configPath?: string;
  kind: Kind;
  subPage?: string;
  aliases: readonly string[];
  applyPolicy?: Policy;
  platform?: 'desktop' | 'nonMacDesktop';
  selector?: string;
  disclosure?: boolean;
}
function row<const Id extends Label>(id: Id, pageId: SettingsPageId, kind: Kind, aliases: string[],
  options: Partial<Omit<Entry, 'id' | 'kind' | 'pageId'>> = {}) {
  return { id, titleKey: id, pageId, kind, aliases, ...options };
}
const general = 'application.general';
const appearance = 'application.appearance';
const proxy = 'application.network';
const remote = 'application.remote';
export const clientRows = [
  row('general.language', general, 'choice', ['语言', 'locale', 'language']),
  row('general.launchAtLogin', general, 'switch', ['开机自启', 'startup', 'launch'], { platform: 'desktop' }),
  row('general.preventSleep', general, 'switch', ['sleep', '防休眠'], { platform: 'desktop' }),
  row('general.closeBehavior', general, 'choice', ['托盘', 'tray', 'window', 'quit'],
    { configPath: 'app.close_button_behavior', platform: 'nonMacDesktop' }),
  row('general.desktopNotify', general, 'switch', ['桌面通知', 'notification'], { configPath: 'app.notifications.dialog_completion_notify' }),
  row('general.permissionNotify', general, 'switch', ['审批通知', 'permission request'], { configPath: 'app.notifications.permission_request_notify' }),
  row('updates', general, 'action', ['自动更新', 'release', 'version', 'preview', 'stable'], { sectionId: 'updates', platform: 'desktop' }),
  row('about', general, 'action', ['license', '许可'], { sectionId: 'updates' }),
  row('appearance.skin', appearance, 'choice', ['主题', '皮肤', 'prism', 'paper', 'obsidian', 'theme', 'skin']),
  row('appearance.fontSize', appearance, 'choice', ['字体大小', '字号', '字体', '字型大小', 'font size']),
  row('appearance.chatWidth', appearance, 'number', ['聊天宽度', '对话内容宽度', 'resize'], { sectionId: 'chat-width' }),
  row('appearance.effort', appearance, 'switch', ['动画', '推理强度', 'motion', 'animation', 'effort']),
  row('appearance.sidebarStyle', appearance, 'choice', ['布局', '侧栏样式', '并排', '覆盖', 'layout', 'overlay', 'split', 'panel']),
  row('appearance.sidebar', appearance, 'drill', ['侧边栏', '导航', 'pin', 'order'], { sectionId: 'sidebar-navigation' }),
  row('appearance.characters', appearance, 'drill', ['角色', 'character', 'avatar', '头像'], { subPage: 'characters' }),
  row('appearance.cards', appearance, 'drill', ['小卡片', '桌面卡片', 'widget'], { sectionId: 'desktop-cards' }),
  row('conn.proxyEnabled', proxy, 'switch', ['代理', '网络', 'proxy', 'network'], { configPath: 'ai.proxy.enabled' }),
  row('conn.proxyUrl', proxy, 'text', ['http', 'https', 'socks5', '代理地址'], { configPath: 'ai.proxy.url' }),
  row('conn.proxyAuth', proxy, 'secret', ['代理认证', '代理認證', 'proxy auth', 'username', 'password'], { sectionId: 'proxy-auth' }),
  row('conn.weixin', remote, 'drill', ['微信', '扫码', '微信推送', 'weixin', 'qr code'], { sectionId: 'weixin' }),
  row('conn.mobile', remote, 'drill', ['手机', '网关', 'mobile', 'relay', 'companion'], { subPage: 'mobile' }),
  row('conn.ssh', remote, 'drill', ['ssh', '远程设备', '端口转发', 'remote', 'port forward', 'host'], { subPage: 'ssh' }),
];
export type ClientId = typeof clientRows[number]['id'];
export type SettingId = ClientId | SettingsPageId | 'shortcuts';
const adapters: Entry[] = legacyIds.filter(pageId => !clientRows.some(item => item.pageId === pageId))
  .map(pageId => ({ pageId, id: pageId, kind: 'drill', aliases: [] }));

// Legacy anchors stay navigable even when a more precise field is indexed below them.
export function createCatalog(manifests: readonly { id: SettingsPageId; sections?: readonly { id: SettingsSectionId }[] }[]) {
  const entries: Entry[] = [...clientRows, ...adapters, ...legacyFields];
  for (const page of manifests) for (const { id } of page.sections ?? []) {
    if (!entries.some(item => item.id === LEGACY_DESTINATION_REDIRECTS.sections[id].rowId)) {
      entries.push({ pageId: page.id, sectionId: id, id, kind: 'drill', aliases: [] });
    }
  }
  for (const viewId of Object.values(LEGACY_DESTINATION_REDIRECTS.views)) {
    entries.push({ pageId: 'tools.external-agents', viewId, id: viewId, kind: 'drill', aliases: viewId === 'json' ? ['json'] : [] });
  }
  return entries.map(entry => ({ ...entry, route: compose(entry, entry.subPage ? { subPage: entry.subPage } : undefined),
    applyPolicy: entry.applyPolicy ?? 'immediate', aiAccess: entry.kind === 'secret' ? 'confirm' : 'open_only' }));
}
