import React, { useRef } from 'react';
import { THEME_PRESETS, THEME_PRESET_IDS } from '../../ir/deck-ir-themes.js';
import { sampleImageDataUrlToTheme } from '../../ref-to-theme.js';
import { SMART_LAYOUT_LIST } from '../layout-meta';
import { selectOrderedSlides, useDeckStore } from '../store';
import type { DensityLevel, ImageContextItem } from '../types';
import { uid } from '../layout-meta';
import { IconPalette, IconSunMoon, IconUpload } from './Icons';

const DENSITIES: Array<{ id: DensityLevel; label: string }> = [
  { id: 'spacious', label: '舒展' },
  { id: 'standard', label: '标准' },
  { id: 'compact', label: '紧凑' },
];

export const InspectorSidebar: React.FC = () => {
  const deck = useDeckStore((s) => s.deck);
  const slides = useDeckStore(selectOrderedSlides);
  const activeSlideId = useDeckStore((s) => s.activeSlideId);
  const selectedBlockId = useDeckStore((s) => s.selectedBlockId);

  const updateTheme = useDeckStore((s) => s.updateTheme);
  const setFontFamily = useDeckStore((s) => s.setFontFamily);
  const setImageMode = useDeckStore((s) => s.setImageMode);
  const toggleSlideInvertColorMode = useDeckStore((s) => s.toggleSlideInvertColorMode);
  const switchSlideLayout = useDeckStore((s) => s.switchSlideLayout);
  const updateBlock = useDeckStore((s) => s.updateBlock);
  const addReferenceImages = useDeckStore((s) => s.addReferenceImages);
  const showToast = useDeckStore((s) => s.showToast);

  const activeSlide = slides.find((s) => s.id === activeSlideId);
  const selectedBlock = activeSlide?.blocks.find((b) => b.id === selectedBlockId);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const handleSampleRef = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file || !/^image\/(?:png|jpeg|webp)$/i.test(file.type)) return;
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const item: ImageContextItem = { id: uid('ref'), data_url: dataUrl, mime_type: file.type, name: file.name };
      addReferenceImages([item]);
      const theme = await sampleImageDataUrlToTheme(dataUrl, { density: deck.theme.density });
      updateTheme(theme, true);
      showToast('已采样参考图配色，当前幻灯片已 0ms 实时换肤', 'success');
    } catch {
      showToast('无法读取参考图，请重试', 'warn');
    }
  };

  return (
    <aside className="ppt-inspector" aria-label="主题与版式检查器">
      <section className="ppt-inspector__section">
        <div className="ppt-inspector__head">
          <span className="ppt-inspector__title">
            <IconPalette size={13} />
            <span>可视化主题 (0ms 换肤)</span>
          </span>
          <button
            type="button"
            className="ppt-link-btn"
            onClick={() => fileRef.current?.click()}
            title="上传参考图采样配色"
          >
            <IconUpload size={11} />
            <span>参考图</span>
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            hidden
            onChange={(e) => {
              void handleSampleRef(e.target.files);
              e.currentTarget.value = '';
            }}
          />
        </div>

        <div className="ppt-theme-gallery">
          {THEME_PRESET_IDS.map((id: string) => {
            const preset = (THEME_PRESETS as any)[id];
            const pal = deck.theme.colorMode === 'dark' ? preset.dark : preset.light;
            const isSelected = (deck.theme.presetId || 'clean-business') === id && !deck.theme.palette;
            return (
              <button
                key={id}
                type="button"
                className={`ppt-theme-card ${isSelected ? 'is-active' : ''}`}
                onClick={() =>
                  updateTheme({
                    presetId: id,
                    colorMode: preset.colorMode,
                    density: preset.density,
                    surfaceStyle: preset.surfaceStyle,
                    radius: preset.radius,
                    palette: undefined,
                  })
                }
              >
                <div className="ppt-theme-card__swatch" style={{ background: pal.canvas, borderColor: pal.border }}>
                  <div className="ppt-theme-card__bar" style={{ background: pal.ink }} />
                  <div className="ppt-theme-card__sub" style={{ background: pal.muted }} />
                  <div className="ppt-theme-card__dots">
                    <span style={{ background: pal.primary }} />
                    <span style={{ background: pal.accent }} />
                    <span style={{ background: pal.surface, borderColor: pal.border }} />
                  </div>
                </div>
                <span className="ppt-theme-card__name">{preset.names['zh-CN']}</span>
              </button>
            );
          })}
        </div>

        <div className="ppt-field-row">
          <span className="ppt-field-label">明暗</span>
          <div className="ppt-pill-group">
            <button
              type="button"
              className={`ppt-pill-btn ${(deck.theme.colorMode || 'light') === 'light' ? 'is-active' : ''}`}
              onClick={() => updateTheme({ colorMode: 'light' })}
            >
              浅色
            </button>
            <button
              type="button"
              className={`ppt-pill-btn ${deck.theme.colorMode === 'dark' ? 'is-active' : ''}`}
              onClick={() => updateTheme({ colorMode: 'dark' })}
            >
              深色
            </button>
          </div>
        </div>

        <div className="ppt-field-row">
          <span className="ppt-field-label">字体</span>
          <div className="ppt-pill-group">
            <button
              type="button"
              className={`ppt-pill-btn ${deck.fontFamily === 'sans' ? 'is-active' : ''}`}
              onClick={() => setFontFamily('sans')}
            >
              无衬线
            </button>
            <button
              type="button"
              className={`ppt-pill-btn ${deck.fontFamily === 'serif' ? 'is-active' : ''}`}
              onClick={() => setFontFamily('serif')}
            >
              衬线
            </button>
          </div>
        </div>

        <div className="ppt-field-row">
          <span className="ppt-field-label">密度</span>
          <div className="ppt-pill-group">
            {DENSITIES.map((d) => (
              <button
                key={d.id}
                type="button"
                className={`ppt-pill-btn ${(deck.theme.density || 'standard') === d.id ? 'is-active' : ''}`}
                onClick={() => updateTheme({ density: d.id })}
              >
                {d.label}
              </button>
            ))}
          </div>
        </div>

        <div className="ppt-field-row">
          <span className="ppt-field-label">配图</span>
          <div className="ppt-pill-group">
            <button
              type="button"
              className={`ppt-pill-btn ${deck.imageMode === 'typography' ? 'is-active' : ''}`}
              onClick={() => setImageMode('typography')}
            >
              纯排版
            </button>
            <button
              type="button"
              className={`ppt-pill-btn ${deck.imageMode === 'ai-visual' ? 'is-active' : ''}`}
              onClick={() => setImageMode('ai-visual')}
            >
              AI 生图
            </button>
          </div>
        </div>
      </section>

      {activeSlide && activeSlide.layout !== 'custom-html' && (
        <section className="ppt-inspector__section">
          <div className="ppt-inspector__head">
            <span className="ppt-inspector__title">当前页版式</span>
            <button
              type="button"
              className="ppt-link-btn"
              onClick={() => toggleSlideInvertColorMode(activeSlide.id)}
              title="切换当前页深浅反色"
            >
              <IconSunMoon size={12} />
              <span>单页反色</span>
            </button>
          </div>

          <div className="ppt-layout-grid">
            {SMART_LAYOUT_LIST.map((layout) => (
              <button
                key={layout.id}
                type="button"
                className={`ppt-layout-chip ${activeSlide.layout === layout.id ? 'is-active' : ''}`}
                onClick={() => switchSlideLayout(activeSlide.id, layout.id)}
                title={layout.shortDescZh}
              >
                {layout.labelZh}
              </button>
            ))}
          </div>
        </section>
      )}

      {selectedBlock && selectedBlock.type === 'chart' && activeSlide && (
        <section className="ppt-inspector__section">
          <div className="ppt-inspector__head">
            <span className="ppt-inspector__title">图表类型</span>
          </div>
          <div className="ppt-pill-group">
            {(['bar', 'line', 'pie', 'doughnut'] as const).map((type) => (
              <button
                key={type}
                type="button"
                className={`ppt-pill-btn ${selectedBlock.chartType === type ? 'is-active' : ''}`}
                onClick={() => updateBlock(activeSlide.id, selectedBlock.id, { chartType: type })}
              >
                {type === 'bar' ? '柱状' : type === 'line' ? '折线' : type === 'pie' ? '饼图' : '环形'}
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="ppt-inspector__hint">
        <strong>右下角 Hi 气泡协同</strong>
        <p>所有大纲与页面修改均实时同步到当前主题的 Flint 隐藏会话；复杂需求与参考图也可直接在右下角气泡续写。</p>
      </section>
    </aside>
  );
};
