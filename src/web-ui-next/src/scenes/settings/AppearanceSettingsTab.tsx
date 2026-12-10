import { useAppearancePreview } from './useAppearancePreview';
import { Palette, Trash2, Upload } from 'lucide-react';
import { memo, useMemo, useState, type ChangeEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  useSettingsConfigStore,
  type AppearancePreference,
  type FontPresetId,
  type FontSizeScale,
  type ReducedMotionPreference,
} from '@/domains/stores/settingsConfigStore';
import { BUILTIN_SKINS, resolveSkinColors, resolveSkinMode, type FlintSkin } from '@/tokens';
import { SurfaceGlowCard, Badge, Card, Textarea, Button, ErrorCard, Select, Switch } from '@/ui';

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
  const previewColors = useMemo(() => resolveSkinColors(skin, resolveSkinMode(skin, resolvedMode)), [skin, resolvedMode]);
  const swatches = [
    previewColors.canvas,
    previewColors.sidebar,
    previewColors.surface,
    previewColors.accent,
    previewColors.text,
  ];

  return (
    <SurfaceGlowCard
      className={`flex items-start gap-2 p-3 ${active ? 'border-accent bg-surface-elevated' : 'border-border bg-surface hover:border-border-strong'}`}
    >
      <button type="button" onClick={onSelect} data-skin-id={id} aria-label={'预览 ' + skin.name}
        aria-pressed={active} className="flint-focus grid min-w-0 flex-1 cursor-pointer gap-2 text-start">
        <span className="flex min-h-6 items-center gap-2">
          <Palette aria-hidden className="size-3.5 shrink-0 text-accent" />
          <span className="min-w-0 flex-1 break-words text-sm font-medium text-text">{skin.name}</span>
          <Badge tone={active ? 'accent' : 'neutral'}>{active ? '已选 · ' : ''}{builtin ? '内置' : '自定义'}</Badge>
        </span>
        <span aria-hidden className="flex items-center gap-1.5">
          {swatches.map((color, idx) => <span key={idx} style={{ backgroundColor:color }}
            className="h-4 flex-1 rounded-md border border-border" />)}
        </span>
      </button>
      {!builtin && onRemove && <Button variant="ghost" size="icon" aria-label={`移除皮肤 ${skin.name}`}
        onClick={onRemove} className="size-6 text-text-muted hover:text-danger"><Trash2 size={14} /></Button>}
    </SurfaceGlowCard>
  );
}

export const AppearanceSettingsTab = memo(function AppearanceSettingsTab() {
  const preview = useAppearancePreview();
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
  const [parseError, setParseError] = useState('');
  const [importNotice, setImportNotice] = useState<string | null>(null);

  const handleImportJson = async () => {
    const trimmed = jsonInput.trim();
    if (!trimmed) return;
    setImportNotice(null); setParseError('');
    try {
      const result = await preview.importJson(trimmed);
      setImportNotice(`已预览「${result.skin.name}」(${result.format})`);
      setJsonInput('');
    } catch (err) {
      setParseError(String(err));
    }
  };

  const handleFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const input = event.currentTarget;
    const fallbackName = file.name.replace(/\.json$/i, '');
    setImportNotice(null); setParseError('');
    try {
      const result = await preview.importJson(await file.text(), fallbackName);
      setImportNotice(`正在预览「${result.skin.name}」(${result.format})`);
    } catch (err) {
      setParseError(String(err));
    } finally {
      input.value = '';
    }
  };

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h2 className="text-base font-semibold text-text">外观与皮肤</h2>
        <p className="text-xs text-text-muted">
          选择皮肤、字体和动效。预览只在当前窗口生效，保存后保留。
        </p>
      </header>

      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-lg bg-surface-elevated py-2 text-xs">
        <span role="status" className="mr-auto">{preview.error || preview.feedback || (preview.dirty ? '正在预览 · 尚未保存' : '选择皮肤以实时预览')}</span>
        <Button size="sm" variant="ghost" disabled={!preview.dirty || preview.saving}
          onClick={() => { preview.discard(); setImportNotice(null); }}>撤销预览</Button>
        <Button size="sm" disabled={!preview.dirty || preview.saving} onClick={() => void preview.save()}>保存外观</Button>
      </div>
      <fieldset disabled={preview.saving} className="min-w-0 space-y-5"><section className="space-y-3">
        <Card variant="outlined" className="flex items-center justify-between gap-4 px-4 py-3">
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
              preview.begin(); void setAppearancePreference(val as AppearancePreference, false);
            }}
          />
        </Card>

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
                preview.begin(); void selectSkin(item.id, false);
              }}
              onRemove={
                item.builtin
                  ? undefined
                  : () => {
                      void preview.remove(item.id);
                    }
              }
            />
          ))}
        </div>
      </section>

      <Card render={<section />} variant="outlined" className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium text-text">导入皮肤JSON</h3>
            <p className="text-xs text-text-muted">
              支持Flint、T3和VS Code主题。先预览，再保存。
            </p>
          </div>
          <label className="flint-focus-within inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-surface-elevated px-2.5 text-xs font-medium text-text hover:border-border-strong">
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

        <Textarea
          aria-label="皮肤JSON内容"
          rows={4}
          value={jsonInput}
          onChange={e => {
            if (importError) clearImportError();
            setJsonInput(e.target.value);
          }}
          placeholder='粘贴 {"schema":"flint.skin","version":1,"name":"...","appearance":"dark","colors":{...}}'
          className="font-mono text-xs"
        />

        {(parseError || importError) && <ErrorCard title="皮肤导入失败" detail={parseError || importError || ''} />}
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
      </Card>

      <Card render={<section />} variant="outlined" className="space-y-3 p-4">
        <h3 className="text-sm font-medium text-text">字体排版与动效</h3>

        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm text-text">界面字体族</div>
            <div className="text-xs text-text-muted">默认使用HarmonyOS Sans SC基线校准</div>
          </div>
          <Select
            ariaLabel="界面字体族"
            value={fontPreset}
            options={FONT_PRESET_OPTIONS}
            onValueChange={val => {
              preview.begin(); void setFontPreferences({ fontPreset: val as FontPresetId }, false);
            }}
          />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-3">
          <div>
            <div className="text-sm text-text">中文字体字重锁重</div>
            <div className="text-xs text-text-muted">
              固定中文字重，减少暗色下的虚边。
            </div>
          </div>
          <Switch
            ariaLabel="中文字体字重锁重"
            checked={cjkWeightLock}
            onCheckedChange={checked => {
              preview.begin(); void setFontPreferences({ cjkWeightLock: checked }, false);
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
              preview.begin(); void setFontPreferences({ fontSizeScale: val as FontSizeScale }, false);
            }}
          />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-3">
          <div>
            <div className="text-sm text-text">动效偏好</div>
            <div className="text-xs text-text-muted">尊重prefers-reduced-motion无障碍设置</div>
          </div>
          <Select
            ariaLabel="动效偏好"
            value={reducedMotion}
            options={MOTION_OPTIONS}
            onValueChange={val => {
              preview.begin(); void setReducedMotion(val as ReducedMotionPreference, false);
            }}
          />
        </div>
      </Card></fieldset>
    </div>
  );
});
