import { Info, Keyboard, Layers } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import {
  selectActiveSkin,
  useSettingsConfigStore,
} from '@/domains/stores/settingsConfigStore';

interface ShortcutRow {
  id: string;
  action: string;
  description: string;
  keys: readonly string[];
}

const SHORTCUT_ROWS: readonly ShortcutRow[] = [
  {
    id: 'command-palette',
    action: '全局命令面板 / 快速搜索',
    description: '搜索会话、切换工作区、直达设置页与执行常用命令',
    keys: ['Ctrl / ⌘', 'K'],
  },
  {
    id: 'settings',
    action: '打开设置浮层',
    description: '弹出 Kettu 居中设置浮层（外观、语言、模型与双轨状态）',
    keys: ['Ctrl / ⌘', ','],
  },
  {
    id: 'toggle-sidebar',
    action: '折叠 / 展开左侧栏',
    description: '在专注对话与目录浏览之间快速切换',
    keys: ['Ctrl / ⌘', 'B'],
  },
  {
    id: 'new-session',
    action: '新建会话',
    description: '在当前工作区创建一条新对话并切换至主槽位',
    keys: ['Ctrl / ⌘', 'N'],
  },
  {
    id: 'close-preview',
    action: '关闭右侧只读预览槽位',
    description: '折叠当前右侧文件 / Diff 预览并恢复单栏对话视图',
    keys: ['Ctrl / ⌘', '\\'],
  },
  {
    id: 'escape',
    action: '退出浮层',
    description: '安全退出设置浮层或命令面板（尊重 IME 组合输入与脏草稿守卫）',
    keys: ['Esc'],
  },
];

export function ShortcutsSettingsTab() {
  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h2 className="text-base font-semibold text-text">快捷键</h2>
        <p className="text-xs text-text-muted">
          桌面端全局键盘快捷键均支持 macOS (⌘) 与 Windows/Linux (Ctrl) 自动适配。
        </p>
      </header>

      <div className="divide-y divide-border rounded-xl border border-border bg-surface">
        {SHORTCUT_ROWS.map(row => (
          <div key={row.id} className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-sm font-medium text-text">
                <Keyboard className="h-3.5 w-3.5 text-text-muted" />
                <span>{row.action}</span>
              </div>
              <p className="mt-0.5 text-xs text-text-muted">{row.description}</p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {row.keys.map(key => (
                <kbd
                  key={key}
                  className="rounded-md border border-border-strong/60 bg-canvas px-2 py-0.5 font-mono text-[11px] text-text"
                >
                  {key}
                </kbd>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function AboutSettingsTab() {
  const { uiTrack, resolvedMode, locale, fontPreset, cjkWeightLock } = useSettingsConfigStore(
    useShallow(s => ({
      uiTrack: s.uiTrack,
      resolvedMode: s.resolvedMode,
      locale: s.locale,
      fontPreset: s.fontPreset,
      cjkWeightLock: s.cjkWeightLock,
    })),
  );
  const activeSkin = useSettingsConfigStore(selectActiveSkin);
  const { daemonState, platform, activeScene } = useAppShellStore(
    useShallow(s => ({
      daemonState: s.daemonState,
      platform: s.platform,
      activeScene: s.activeScene,
    })),
  );

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h2 className="text-base font-semibold text-text">关于与 UI 双轨状态</h2>
        <p className="text-xs text-text-muted">
          Flint Desktop 下一代平行前端（web-ui-next）运行时与双轨切流信息。
        </p>
      </header>

      <section className="space-y-3 rounded-xl border border-border bg-surface p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Layers className="h-4 w-4 text-accent" />
            <div>
              <div className="text-sm font-semibold text-text">当前渲染轨道</div>
              <div className="text-xs text-text-muted">
                Electron + flint-daemon 专属（零 @tauri-apps 依赖 · 零 SCSS）
              </div>
            </div>
          </div>
          <span className="rounded-full border border-accent/40 bg-accent/15 px-2.5 py-0.5 font-mono text-xs font-medium text-accent">
            {uiTrack === 'next' ? 'web-ui-next (Wave 1)' : 'legacy'}
          </span>
        </div>

        <dl className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-canvas/70 p-3 text-xs">
          <dt className="text-text-muted">技术栈</dt>
          <dd className="text-right font-mono text-text">React 19 · Tailwind v4 · Base UI</dd>
          <dt className="text-text-muted">当前皮肤</dt>
          <dd className="text-right font-mono text-text">
            {activeSkin.name} ({resolvedMode})
          </dd>
          <dt className="text-text-muted">语言 / 字体</dt>
          <dd className="text-right font-mono text-text">
            {locale} · {fontPreset} {cjkWeightLock ? '(CJK 锁重)' : ''}
          </dd>
          <dt className="text-text-muted">Daemon 连接态</dt>
          <dd className="text-right font-mono text-text">{daemonState}</dd>
          <dt className="text-text-muted">运行平台 / 场景</dt>
          <dd className="text-right font-mono text-text">
            {platform} / {activeScene}
          </dd>
        </dl>
      </section>

      <section className="flex items-start gap-2.5 rounded-xl border border-border bg-surface/60 px-4 py-3 text-xs text-text-muted">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-info" />
        <p className="leading-relaxed">
          可通过启动参数 <code className="font-mono text-text">--ui-next</code> /{' '}
          <code className="font-mono text-text">--ui-legacy</code> 或环境变量{' '}
          <code className="font-mono text-text">FLINT_UI_NEXT=1</code> 在新旧前端之间随时安全切换，双方完全共享同一份{' '}
          <code className="font-mono text-text">flint-daemon</code> 数据目录。
        </p>
      </section>
    </div>
  );
}
