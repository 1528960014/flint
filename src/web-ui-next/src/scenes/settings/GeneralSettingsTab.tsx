import { settingsTools } from '@/domains/parity-extras/settings';
import { SettingsAction } from './SettingsAction';
import { daemonSdk } from '@/daemon-sdk';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSettingsConfigStore, type SupportedLocale } from '@/domains/stores/settingsConfigStore';
import { PreferenceForm } from './PreferenceForm';
import { configPreference, optionalConfig, yesNo, type Preference } from './preferences';

const SEND = configPreference('chat.sendOnEnter', 'Enter直接发送消息', true, yesNo);
const COLLAPSED = configPreference('app.sidebar.collapsed', '折叠左侧边栏', false, yesNo);
const GENERAL: readonly Preference[] = [
  {
    id: 'locale', label: '界面语言', options: [['zh-CN','简体中文'], ['en-US','English'], ['zh-TW','繁體中文']],
    read: signal => daemonSdk.config.getCurrentLanguage(signal),
    save: async value => {
      await daemonSdk.config.setI18nConfig(value);
      await useSettingsConfigStore.getState().setLocale(value as SupportedLocale, false);
    },
  },
  configPreference('app.startup_behavior', '启动页偏好', 'lastWorkspace', [
    ['lastWorkspace', '上次工作区'], ['default', '默认页'],
  ], '共享启动配置。当前Next壳仍从聊天页进入，不会在保存时跳转。'),
  configPreference('app.close_button_behavior', '关闭主窗口时', 'minimize_to_tray', [
    ['ask','每次询问'], ['minimize_to_tray','最小化到托盘'], ['quit','退出应用'],
  ], 'macOS使用系统隐藏窗口策略。'),
  configPreference('app.auto_update', '自动检查更新', true, yesNo, '更新服务的共享偏好；保存不会立即检查、下载或安装更新。'),
  { ...SEND, save: async v => { await SEND.save(v); await useSettingsConfigStore.getState().setSendOnEnter(v === 'true', false); } },
];
const SIDEBAR: readonly Preference[] = [
  { ...COLLAPSED, save: async v => { await COLLAPSED.save(v); useAppShellStore.getState().setSidebarOpen(v !== 'true'); } },
  { id: 'width', label: '侧边栏宽度（200–400 px）', read: async signal => String(await optionalConfig('app.sidebar.width', 300, signal)),
    validate: v => { if (!/^\d+$/.test(v) || +v < 200 || +v > 400) throw new Error('宽度须为200–400的整数'); },
    save: async v => { await daemonSdk.config.set({path:'app.sidebar.width', value: +v}); useAppShellStore.getState().setSidebarWidth(+v); } },
];

export function GeneralSettingsTab() {
  return <div className="space-y-5">
    <header><h2 className="text-base font-semibold">常规与行为</h2>
      <p className="text-xs text-text-muted">更改在保存后写入当前桌面daemon。</p></header>
    <PreferenceForm title="语言与应用行为" section="general:behavior" fields={GENERAL} />
    <SettingsAction label="检查应用更新" section="general:update" run={async()=>{
      const r=await settingsTools.update();
      if (!r.currentVersion || typeof r.updateAvailable!=='boolean') throw Error('未收到有效版本回执');
      return '当前 '+r.currentVersion+(r.updateAvailable?' · 可更新至 '+(r.latestRelease?.tagName ?? '新版本'):' · 已是当前渠道最新版本');
    }}/>
    <PreferenceForm title="工作区侧栏" section="general:sidebar" fields={SIDEBAR} />
  </div>;
}
