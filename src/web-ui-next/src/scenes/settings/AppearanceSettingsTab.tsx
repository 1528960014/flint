import { Palette, Trash2, Upload } from 'lucide-react';
import { useMemo, useState, type ChangeEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  useSettingsConfigStore,
  type AppearancePreference,
  type FontPresetId,
  type FontSizeScale,
  type ReducedMotionPreference,
} from '@/domains/stores/settingsConfigStore';
import { BUILTIN_SKINS, resolveSkinColors, type FlintSkin } from '@/tokens';
import { Button, ErrorCard, Select, Switch } from '@/ui';

const APPEARANCE_OPTIONS = [
  { value: 'system', label: '跟随系统' },
  { value: 'dark', label: '深色模式' },
  { value: 'light', label: '浅色模式' },
] as const;

const FONT_PRESET_OPTIONS = [
  { value: 'harmony', label: 'HarmonyOS Sans SC（推荐）' },
  { value: 'system', label: '系统原生字体' },
  { value: 'editorial', label: 'Editorial Sans' },
] as const;

const FONT_SCALE_OPTIONS = [
  { value: 'compact', label: '紧凑 (13px)' },
  { value: 'default', label: '标准 (14px)' },
  { value: 'comfortable', label: '宽松 (15px)' },
] as const;

const MOTION_OPTIONS = [
  { value: 'system', label: '跟随系统' },
  { value: 'no-preference', label: '完整动效' },
  { value: 'reduce', label: '减弱动效' },
] as const;

function SkinPreviewCard({
  id,
  skin,
  builtin,
  active,
  resolvedMode,
  onSelect,
  onRemove,
}: {
  id: string;
  skin: FlintSkin;
  builtin: boolean;
  active: boolean;
  resolvedMode: 'light' | 'dark';
  onSelect: () => void;
  onRemove?: () => void;
}) {
  const previewColors = resolveSkinColors(skin, skin.variants?.[resolvedMode] ? resolvedMode : skin.appearance);
  const swatches = [
    previewColors.canvas,
    previewColors.sidebar,
    previewColors.surface,
    previewColors.accent,
    previewColors.text,
  ];

  return (
    <div
      className={`group flex flex-col gap-2.5 rounded-xl border p-3 transition-colors ${
        active
          ? 'border-accent bg-surface-elevated'
          : 'border-border bg-surface hover:border-border-strong'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onSelect}
          className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer focus-visible:outline-none"
        >
          <Palette className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="truncate text-sm font-medium text-text">{skin.name}</span>
        </button>
        <span className="rounded-md bg-canvas px-1.5 py-0.5 text-[11px] text-text-muted">
          {builtin ? '内置' : '自定义'}
        </span>
        {!builtin && onRemove ? (
          <Button
            variant="ghost"
            size="icon"
            aria-label={`移除皮肤 ${skin.name}`}
            onClick={onRemove}
            className="h-6 w-6 text-text-muted hover:text-danger"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        ) : null}
      </div>

      <button
        type="button"
        onClick={onSelect}
        data-skin-id={id}
        className="flex items-center gap-1.5 cursor-pointer focus-visible:outline-none"
      >
        {swatches.map((color, idx) => (
          <span
            key={idx}
            style={{ backgroundColor: color }}
            className="h-4 flex-1 rounded-md border border-border"
          />
        ))}
      </button>
    </div>
  );
}

export function AppearanceSettingsTab() {
  const {
    skinId,
    appearancePreference,
    resolvedMode,
    customSkinsById,
    fontPreset,
    cjkWeightLock,
    fontSizeScale,
    reducedMotion,
    importError,
    selectSkin,
    setAppearancePreference,
    importSkinJson,
    removeCustomSkin,
    clearImportError,
    setFontPreferences,
    setReducedMotion,
  } = useSettingsConfigStore(
    useShallow(s => ({
      skinId: s.skinId,
      appearancePreference: s.appearancePreference,
      resolvedMode: s.resolvedMode,
      customSkinsById: s.customSkinsById,
      fontPreset: s.fontPreset,
      cjkWeightLock: s.cjkWeightLock,
      fontSizeScale: s.fontSizeScale,
      reducedMotion: s.reducedMotion,
      importError: s.importError,
      selectSkin: s.selectSkin,
      setAppearancePreference: s.setAppearancePreference,
      importSkinJson: s.importSkinJson,
      removeCustomSkin: s.removeCustomSkin,
      clearImportError: s.clearImportError,
      setFontPreferences: s.setFontPreferences,
      setReducedMotion: s.setReducedMotion,
    })),
  );

  const skins = useMemo(
    () => [
      ...Object.entries(BUILTIN_SKINS).map(([id, skin]) => ({ id, skin, builtin: true })),
      ...Object.entries(customSkinsById).map(([id, skin]) => ({ id, skin, builtin: false })),
    ],
    [customSkinsById],
  );
  const [jsonInput, setJsonInput] = useState('');
  const [importNotice, setImportNotice] = useState<string | null>(null);

  const handleImportJson = async () => {
    const trimmed = jsonInput.trim();
    if (!trimmed) return;
    setImportNotice(null);
    try {
      const result = await importSkinJson(trimmed);
      setImportNotice(`已导入并应用「${result.skin.name}」(${result.format})`);
      setJsonInput('');
    } catch {
      // importError is stored in settingsConfigStore.
    }
  };

  const handleFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const fallbackName = file.name.replace(/\.json$/i, '');
    setImportNotice(null);
    try {
      const result = await importSkinJson(text, fallbackName);
      setImportNotice(`已从文件导入「${result.skin.name}」(${result.format})`);
    } catch {
      // Handled by store.
    } finally {
      event.target.value = '';
    }
  };

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h2 className="text-base font-semibold text-text">外观与皮肤</h2>
        <p className="text-xs text-text-muted">
          21-Role JSON 皮肤系统，兼容 flint / t3 / vscode 主题并单向投影至 Tailwind v4 令牌。
        </p>
      </header>

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-4 rounded-xl border border-border bg-surface px-4 py-3">
          <div>
            <div className="text-sm font-medium text-text">明暗外观模式</div>
            <div className="text-xs text-text-muted">
              当前解析模式：{resolvedMode === 'dark' ? '深色 (dark)' : '浅色 (light)'}
            </div>
          </div>
          <Select
            ariaLabel="明暗外观模式"
            value={appearancePreference}
            options={APPEARANCE_OPTIONS}
            onValueChange={val => {
              void setAppearancePreference(val as AppearancePreference);
            }}
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {skins.map(item => (
            <SkinPreviewCard
              key={item.id}
              id={item.id}
              skin={item.skin}
              builtin={item.builtin}
              active={item.id === skinId}
              resolvedMode={resolvedMode}
              onSelect={() => {
                void selectSkin(item.id);
              }}
              onRemove={
                item.builtin
                  ? undefined
                  : () => {
                      void removeCustomSkin(item.id);
                    }
              }
            />
          ))}
        </div>
      </section>

      <section className="space-y-3 rounded-xl border border-border bg-surface p-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium text-text">导入皮肤 JSON</h3>
            <p className="text-xs text-text-muted">
              支持 flint.skin v1、T3 皮肤及 VS Code 主题 JSON（自动执行 CSS 安全消毒）。
            </p>
          </div>
          <label className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-surface-elevated px-2.5 text-xs font-medium text-text hover:border-border-strong">
            <Upload className="h-3.5 w-3.5" />
            <span>选择文件</span>
            <input
              type="file"
              accept=".json,application/json"
              className="sr-only"
              onChange={event => {
                void handleFileUpload(event);
              }}
            />
          </label>
        </div>

        <textarea
          aria-label="皮肤 JSON 内容"
          rows={4}
          value={jsonInput}
          onChange={e => {
            if (importError) clearImportError();
            setJsonInput(e.target.value);
          }}
          placeholder='粘贴 {"schema":"flint.skin","version":1,"name":"...","appearance":"dark","colors":{...}}'
          className="w-full rounded-lg border border-border bg-canvas px-3 py-2 font-mono text-xs text-text placeholder:text-text-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
        />

        {importError ? <ErrorCard title="皮肤导入失败" detail={importError} /> : null}
        {importNotice ? <p className="text-xs text-success">{importNotice}</p> : null}

        <div className="flex justify-end">
          <Button
            variant="primary"
            size="sm"
            disabled={!jsonInput.trim()}
            onClick={() => {
              void handleImportJson();
            }}
          >
            校验并应用皮肤
          </Button>
        </div>
      </section>

      <section className="space-y-3 rounded-xl border border-border bg-surface p-4">
        <h3 className="text-sm font-medium text-text">字体排版与动效</h3>

        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm text-text">界面字体族</div>
            <div className="text-xs text-text-muted">默认使用 HarmonyOS Sans SC 基线校准</div>
          </div>
          <Select
            ariaLabel="界面字体族"
            value={fontPreset}
            options={FONT_PRESET_OPTIONS}
            onValueChange={val => {
              void setFontPreferences({ fontPreset: val as FontPresetId });
            }}
          />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-3">
          <div>
            <div className="text-sm text-text">中文字体字重锁重（CJK Weight Lock）</div>
            <div className="text-xs text-text-muted">
              防止暗色模式下中文发虚与 Windows 伪粗体发糊
            </div>
          </div>
          <Switch
            ariaLabel="中文字体字重锁重"
            checked={cjkWeightLock}
            onCheckedChange={checked => {
              void setFontPreferences({ cjkWeightLock: checked });
            }}
          />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-3">
          <div>
            <div className="text-sm text-text">字号密度</div>
            <div className="text-xs text-text-muted">调节全局文本基准字号</div>
          </div>
          <Select
            ariaLabel="字号密度"
            value={fontSizeScale}
            options={FONT_SCALE_OPTIONS}
            onValueChange={val => {
              void setFontPreferences({ fontSizeScale: val as FontSizeScale });
            }}
          />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-3">
          <div>
            <div className="text-sm text-text">动效偏好</div>
            <div className="text-xs text-text-muted">尊重 prefers-reduced-motion 无障碍设置</div>
          </div>
          <Select
            ariaLabel="动效偏好"
            value={reducedMotion}
            options={MOTION_OPTIONS}
            onValueChange={val => {
              void setReducedMotion(val as ReducedMotionPreference);
            }}
          />
        </div>
      </section>
    </div>
  );
}
