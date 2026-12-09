import { useShallow } from 'zustand/react/shallow';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import {
  useSettingsConfigStore,
  type SupportedLocale,
} from '@/domains/stores/settingsConfigStore';
import { Select, Switch } from '@/ui';

const LOCALE_OPTIONS = [
  { value: 'zh-CN', label: '简体中文 (zh-CN)' },
  { value: 'en-US', label: 'English (en-US)' },
  { value: 'zh-TW', label: '繁體中文 (zh-TW)' },
] as const;

export function GeneralSettingsTab() {
  const { locale, sendOnEnter, setLocale, setSendOnEnter } = useSettingsConfigStore(
    useShallow(s => ({
      locale: s.locale,
      sendOnEnter: s.sendOnEnter,
      setLocale: s.setLocale,
      setSendOnEnter: s.setSendOnEnter,
    })),
  );

  const { sidebarOpen, sidebarWidth, setSidebarOpen, setSidebarWidth } = useAppShellStore(
    useShallow(s => ({
      sidebarOpen: s.sidebarOpen,
      sidebarWidth: s.sidebarWidth,
      setSidebarOpen: s.setSidebarOpen,
      setSidebarWidth: s.setSidebarWidth,
    })),
  );

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h2 className="text-base font-semibold text-text">通用与语言</h2>
        <p className="text-xs text-text-muted">
          管理界面语言、消息发送习惯与工作区侧栏基础行为。
        </p>
      </header>

      <section className="space-y-4 rounded-xl border border-border bg-surface p-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium text-text">界面语言</div>
            <div className="text-xs text-text-muted">
              切换后同步写入 flint-daemon i18n 配置并更新文档语言属性
            </div>
          </div>
          <Select
            ariaLabel="界面语言"
            value={locale}
            options={LOCALE_OPTIONS}
            onValueChange={val => {
              void setLocale(val as SupportedLocale);
            }}
          />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-4">
          <div>
            <div className="text-sm font-medium text-text">Enter 直接发送消息</div>
            <div className="text-xs text-text-muted">
              关闭后使用 Ctrl/Cmd+Enter 发送，Enter 换行
            </div>
          </div>
          <Switch
            ariaLabel="Enter 直接发送消息"
            checked={sendOnEnter}
            onCheckedChange={checked => {
              void setSendOnEnter(checked);
            }}
          />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-4">
          <div>
            <div className="text-sm font-medium text-text">显示左侧边栏</div>
            <div className="text-xs text-text-muted">可使用 Ctrl/Cmd+B 随时折叠或展开</div>
          </div>
          <Switch
            ariaLabel="显示左侧边栏"
            checked={sidebarOpen}
            onCheckedChange={setSidebarOpen}
          />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-4">
          <div>
            <div className="text-sm font-medium text-text">侧边栏宽度</div>
            <div className="text-xs text-text-muted">当前 {sidebarWidth}px（200–400px）</div>
          </div>
          <input
            aria-label="侧边栏宽度"
            type="range"
            min={200}
            max={400}
            step={4}
            value={sidebarWidth}
            onChange={e => setSidebarWidth(Number(e.target.value))}
            className="w-36 accent-[var(--flint-accent)] cursor-pointer"
          />
        </div>
      </section>
    </div>
  );
}
