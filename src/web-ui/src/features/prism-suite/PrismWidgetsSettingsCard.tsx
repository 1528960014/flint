import React, { useEffect, useRef, useState } from 'react';
import { Select, type SelectOption } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { Image as ImageIcon, Trash2, Upload } from 'lucide-react';
import {
  PRISM_HABITAT_LABELS,
  PRISM_HABITAT_MODES,
  PRISM_PERIODIC_PICKER_MODES,
  usePrismPreferences,
  type PrismHabitatMode,
  type PrismPeriodicPickerMode,
} from '@/infrastructure/appearance';
import {
  clearPrismWallpaper,
  loadPrismWallpaper,
  savePrismWallpaperFile,
  subscribePrismWallpaper,
} from './prismWallpaperDb';
import './PrismWidgetsSettingsCard.scss';

export interface PrismWidgetsSettingsCardProps {
  prismActive: boolean;
}

const PERIODIC_LABELS: Record<PrismPeriodicPickerMode, string> = {
  '2d': '2D 扁平',
  '3d': '3D 键盘',
  off: '关闭',
};

const HABITAT_OPTIONS: SelectOption[] = PRISM_HABITAT_MODES.map(mode => ({
  value: mode,
  label: mode === 'auto' ? '自动（按时段轮换）' : PRISM_HABITAT_LABELS[mode],
}));

export const PrismWidgetsSettingsCard: React.FC<PrismWidgetsSettingsCardProps> = ({
  prismActive,
}) => {
  const { t } = useI18n('flow-chat');
  const prefs = usePrismPreferences();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [wallpaperMeta, setWallpaperMeta] = useState<{ name: string; kind: 'image' | 'video' } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const sync = () => {
      void loadPrismWallpaper().then(record => {
        if (!cancelled) {
          setWallpaperMeta(record ? { name: record.name, kind: record.kind } : null);
        }
      });
    };
    sync();
    const unsub = subscribePrismWallpaper(sync);
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setUploadError(null);
    try {
      const saved = await savePrismWallpaperFile(file);
      setWallpaperMeta({ name: saved.name, kind: saved.kind });
      prefs.updatePreferences({ wallpaperEnabled: true });
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : '无法加载壁纸文件');
    }
  };

  const handleClearWallpaper = async () => {
    setUploadError(null);
    await clearPrismWallpaper();
    setWallpaperMeta(null);
    prefs.updatePreferences({ wallpaperEnabled: false });
  };

  const toggleRows: Array<{
    key: 'contextVial' | 'effortCrystal' | 'mascot' | 'homeStudio' | 'workbenchEnhancer';
    title: string;
    desc: string;
    checked: boolean;
  }> = [
    {
      key: 'contextVial',
      title: '上下文液体试管 & 会话构成视图',
      desc: '输入框旁实时物理液面试管 + 当前会话上下文占用与余量统计',
      checked: prefs.contextVial,
    },
    {
      key: 'effortCrystal',
      title: t('reasoningSelector.crystalTitle'),
      desc: t('reasoningSelector.crystalDescription'),
      checked: prefs.effortCrystal,
    },
    {
      key: 'mascot',
      title: '像素伙伴（Dual Mascot Rig）',
      desc: '输入框顶缘可拖拽叠叠乐的小螃蟹与小紫猫 + 可点击切换的昼夜摆件',
      checked: prefs.mascot,
    },
    {
      key: 'homeStudio',
      title: 'Studio 首页工作台仪表盘',
      desc: '首页与空会话页展示活跃热力图、会话统计与字形波纹光阵',
      checked: prefs.homeStudio,
    },
    {
      key: 'workbenchEnhancer',
      title: '工作台增强（Ch15 精华）',
      desc: '长代码块吸顶折叠、悬停提问目录、一键收起步骤与 Alt+↑/↓ 跳轮',
      checked: prefs.workbenchEnhancer,
    },
  ];

  return (
    <div
      className={`prism-widgets-card${prismActive ? '' : ' is-inactive'}`}
      data-openbitfun-component="prism-suite"
      data-openbitfun-part="widgetsCard"
      data-testid="prism-widgets-settings-card"
    >
      <div className="prism-widgets-card__header" data-openbitfun-component="prism-suite" data-openbitfun-part="widgetsHeader">
        <span className="prism-widgets-card__title">棱镜专属挂件（仅 Prism 主题生效）</span>
        {!prismActive && (
          <span className="prism-widgets-card__note">切回默认主题时自动卸载</span>
        )}
      </div>

      <div className="prism-widgets-card__list" data-openbitfun-component="prism-suite" data-openbitfun-part="widgetsList">
        {/* Periodic model picker mode */}
        <div className="prism-widgets-card__row" data-openbitfun-component="prism-suite" data-openbitfun-part="widgetsRow">
          <div className="prism-widgets-card__copy">
            <span className="prism-widgets-card__label">元素周期表模型选择器</span>
            <span className="prism-widgets-card__desc">默认 2D 扁平零负担，可切 3D 机械键帽与 OLED 信息屏</span>
          </div>
          <div className="prism-widgets-card__seg" role="group" aria-label="元素周期表模型选择器">
            {PRISM_PERIODIC_PICKER_MODES.map(mode => (
              <button
                key={mode}
                type="button"
                className={`prism-widgets-card__seg-btn${prefs.periodicPicker === mode ? ' is-selected' : ''}`}
                aria-pressed={prefs.periodicPicker === mode}
                data-testid={`prism-widget-periodic-${mode}`}
                onClick={() => prefs.updatePreferences({ periodicPicker: mode })}
              >
                {PERIODIC_LABELS[mode]}
              </button>
            ))}
          </div>
        </div>

        {/* Standard boolean toggles */}
        {toggleRows.map(row => (
          <React.Fragment key={row.key}>
            <div className="prism-widgets-card__row">
              <div className="prism-widgets-card__copy">
                <span className="prism-widgets-card__label">{row.title}</span>
                <span className="prism-widgets-card__desc">{row.desc}</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={row.checked}
                aria-label={row.title}
                data-testid={`prism-widget-toggle-${row.key}`}
                className={`appearance-package-config__switch${row.checked ? ' is-checked' : ''}`}
                onClick={() => prefs.updatePreferences({ [row.key]: !row.checked })}
              >
                <span className="appearance-package-config__switch-thumb" aria-hidden="true" />
              </button>
            </div>
            {row.key === 'mascot' && prefs.mascot && (
              <div className="prism-widgets-card__row prism-widgets-card__row--sub">
                <div className="prism-widgets-card__copy">
                  <span className="prism-widgets-card__label">角落像素摆件</span>
                  <span className="prism-widgets-card__desc">
                    也可直接点击输入框右上角的摆件切换，右键恢复自动轮换
                  </span>
                </div>
                <Select
                  size="sm"
                  aria-label="角落像素摆件"
                  data-testid="prism-widget-habitat-select"
                  value={prefs.habitatMode}
                  options={HABITAT_OPTIONS}
                  onValueChange={value =>
                    prefs.updatePreferences({ habitatMode: value as PrismHabitatMode })
                  }
                />
              </div>
            )}
          </React.Fragment>
        ))}

        {/* Custom Wallpaper Studio (Beta) */}
        <div className="prism-widgets-card__wallpaper">
          <div className="prism-widgets-card__row">
            <div className="prism-widgets-card__copy">
              <span className="prism-widgets-card__label">
                自定义静态 / 动态视频壁纸（Beta）
              </span>
              <span className="prism-widgets-card__desc">
                支持本地 JPG/PNG/WebP/GIF/MP4/WebM，失焦自动 0fps 暂停
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={prefs.wallpaperEnabled}
              aria-label="自定义静态/动态视频壁纸"
              data-testid="prism-widget-toggle-wallpaper"
              className={`appearance-package-config__switch${prefs.wallpaperEnabled ? ' is-checked' : ''}`}
              onClick={() => prefs.updatePreferences({ wallpaperEnabled: !prefs.wallpaperEnabled })}
            >
              <span className="appearance-package-config__switch-thumb" aria-hidden="true" />
            </button>
          </div>

          <div className="prism-widgets-card__wallpaper-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,video/mp4,video/webm"
              hidden
              onChange={e => { void handleFileChange(e); }}
            />
            <button
              type="button"
              className="prism-widgets-card__file-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={12} />
              <span>{wallpaperMeta ? '更换壁纸文件' : '选择本地图片 / 视频'}</span>
            </button>

            {wallpaperMeta && (
              <>
                <span className="prism-widgets-card__file-tag" title={wallpaperMeta.name}>
                  <ImageIcon size={11} />
                  <span>{wallpaperMeta.name}</span>
                </span>
                <button
                  type="button"
                  className="prism-widgets-card__clear-btn"
                  title="移除已选壁纸"
                  aria-label="移除已选壁纸"
                  onClick={() => { void handleClearWallpaper(); }}
                >
                  <Trash2 size={12} />
                </button>
              </>
            )}
          </div>

          {uploadError && (
            <div className="prism-widgets-card__error" role="alert">{uploadError}</div>
          )}

          {(prefs.wallpaperEnabled || wallpaperMeta) && (
            <div className="prism-widgets-card__sliders">
              <label className="prism-widgets-card__slider">
                <span>透明度 {Math.round(prefs.wallpaperOpacity * 100)}%</span>
                <input
                  type="range"
                  min={10}
                  max={100}
                  value={Math.round(prefs.wallpaperOpacity * 100)}
                  onChange={e => prefs.updatePreferences({ wallpaperOpacity: Number(e.target.value) / 100 })}
                />
              </label>
              <label className="prism-widgets-card__slider">
                <span>模糊 {prefs.wallpaperBlur}px</span>
                <input
                  type="range"
                  min={0}
                  max={24}
                  value={prefs.wallpaperBlur}
                  onChange={e => prefs.updatePreferences({ wallpaperBlur: Number(e.target.value) })}
                />
              </label>
              <label className="prism-widgets-card__slider">
                <span>对话蒙版 {Math.round(prefs.wallpaperScrim * 100)}%</span>
                <input
                  type="range"
                  min={0}
                  max={90}
                  value={Math.round(prefs.wallpaperScrim * 100)}
                  onChange={e => prefs.updatePreferences({ wallpaperScrim: Number(e.target.value) / 100 })}
                />
              </label>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
