import React, { useRef } from 'react';
import { THEME_PRESETS, THEME_PRESET_IDS } from '../../ir/deck-ir-themes.js';
import { sampleImageDataUrlToTheme } from '../../ref-to-theme.js';
import { submitInstruction } from '../host-controller';
import { uid } from '../layout-meta';
import { useDeckStore } from '../store';
import type { ImageContextItem } from '../types';
import { IconClose, IconImage, IconSparkles, IconUpload } from './Icons';

const SLIDE_COUNTS = [0, 8, 12, 15];

const EXAMPLE_PROMPTS = [
  '2026 年 AI 办公工具产品战略复盘（含竞品对比与路线图）',
  '季度经营分析汇报：营收增长、关键指标与下季度打法',
  '面向设计团队的极简视觉规范与组件系统分享',
];

async function readFilesAsImageContexts(files: FileList | null): Promise<ImageContextItem[]> {
  if (!files?.length) return [];
  const list = Array.from(files).filter((f) => /^image\/(?:png|jpeg|webp)$/i.test(f.type)).slice(0, 5);
  const results: ImageContextItem[] = [];
  for (const file of list) {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    if (dataUrl.startsWith('data:image/')) {
      results.push({
        id: uid('ref'),
        data_url: dataUrl,
        mime_type: file.type,
        name: file.name,
      });
    }
  }
  return results;
}

export const HeroComposer: React.FC = () => {
  const deck = useDeckStore((s) => s.deck);
  const busy = useDeckStore((s) => s.busy);
  const setPromptDraft = useDeckStore((s) => s.setPromptDraft);
  const setSlideTarget = useDeckStore((s) => s.setSlideTarget);
  const setImageMode = useDeckStore((s) => s.setImageMode);
  const updateTheme = useDeckStore((s) => s.updateTheme);
  const addReferenceImages = useDeckStore((s) => s.addReferenceImages);
  const removeReferenceImage = useDeckStore((s) => s.removeReferenceImage);
  const addSlide = useDeckStore((s) => s.addSlide);
  const showToast = useDeckStore((s) => s.showToast);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleUploadRefs = async (files: FileList | null) => {
    try {
      const items = await readFilesAsImageContexts(files);
      if (!items.length) return;
      addReferenceImages(items);
      const first = items[0];
      const sampled = await sampleImageDataUrlToTheme(first.data_url, { density: deck.theme.density });
      updateTheme(sampled, true);
      showToast(`已从参考图吸取配色并附带 ${items.length} 张参考图给 Agent`, 'success');
    } catch {
      showToast('参考图解析失败，请使用 PNG / JPEG / WebP 图片', 'warn');
    }
  };

  const handleRun = (mode: 'outline_only' | 'full') => {
    const prompt = deck.promptDraft.trim();
    if (!prompt && !deck.referenceImages.length) {
      showToast('先写一句主题，或上传参考图再开始', 'warn');
      return;
    }
    void submitInstruction(
      prompt || '根据参考图的配色、留白与版式风格制作一套专业演示文稿',
      prompt || '参考图风格生成演示文稿',
      deck.referenceImages.length ? deck.referenceImages : undefined,
      { mode },
    );
  };

  return (
    <div className="ppt-hero">
      <div className="ppt-hero__card">
        <div className="ppt-hero__head">
          <span className="ppt-hero__badge">
            <IconSparkles size={12} />
            <span>PPT 工作台 v2</span>
          </span>
          <h1>从一句话开始，打造克制高级的演示文稿</h1>
          <p>先审阅结构大纲，再并行生成语义化幻灯片；主题 0ms 实时换肤，导出原生可编辑 PPTX 与图表。</p>
        </div>

        <textarea
          className="ppt-hero__textarea"
          rows={4}
          placeholder="描述演示主题、目标受众与核心观点，或直接粘贴大段笔记/文档内容……"
          value={deck.promptDraft}
          onChange={(e) => setPromptDraft(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              handleRun('outline_only');
            }
          }}
        />

        <div className="ppt-hero__chips">
          {EXAMPLE_PROMPTS.map((sample) => (
            <button
              key={sample}
              type="button"
              className="ppt-chip"
              onClick={() => setPromptDraft(sample)}
            >
              {sample}
            </button>
          ))}
        </div>

        <div className="ppt-hero__options">
          <div className="ppt-option-row">
            <span className="ppt-option-label">页数</span>
            <div className="ppt-pill-group">
              {SLIDE_COUNTS.map((count) => (
                <button
                  key={count}
                  type="button"
                  className={`ppt-pill-btn ${deck.slideTarget === count ? 'is-active' : ''}`}
                  onClick={() => setSlideTarget(count)}
                >
                  {count === 0 ? '自动' : `${count} 页`}
                </button>
              ))}
            </div>
          </div>

          <div className="ppt-option-row">
            <span className="ppt-option-label">配图策略</span>
            <div className="ppt-pill-group">
              <button
                type="button"
                className={`ppt-pill-btn ${deck.imageMode === 'typography' ? 'is-active' : ''}`}
                onClick={() => setImageMode('typography')}
              >
                纯排版 + 允许调研插图
              </button>
              <button
                type="button"
                className={`ppt-pill-btn ${deck.imageMode === 'ai-visual' ? 'is-active' : ''}`}
                onClick={() => setImageMode('ai-visual')}
              >
                <IconImage size={12} />
                <span>AI 生图（联动 Flint）</span>
              </button>
            </div>
          </div>
        </div>

        <div className="ppt-hero__theme-strip">
          <div className="ppt-hero__theme-head">
            <span className="ppt-option-label">预设主题</span>
            <button
              type="button"
              className="ppt-link-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              <IconUpload size={12} />
              <span>上传参考图吸取主题 ({deck.referenceImages.length}/5)</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              hidden
              onChange={(e) => {
                void handleUploadRefs(e.target.files);
                e.currentTarget.value = '';
              }}
            />
          </div>

          <div className="ppt-mini-swatch-row">
            {THEME_PRESET_IDS.map((id: string) => {
              const preset = (THEME_PRESETS as any)[id];
              const pal = deck.theme.colorMode === 'dark' ? preset.dark : preset.light;
              const selected = (deck.theme.presetId || 'clean-business') === id && !deck.theme.palette;
              return (
                <button
                  key={id}
                  type="button"
                  className={`ppt-mini-swatch ${selected ? 'is-active' : ''}`}
                  onClick={() => updateTheme({ presetId: id, colorMode: preset.colorMode, density: preset.density, surfaceStyle: preset.surfaceStyle, radius: preset.radius, palette: undefined }, false)}
                  title={preset.names['zh-CN']}
                >
                  <span className="ppt-mini-swatch__preview" style={{ background: pal.canvas, borderColor: pal.border }}>
                    <i style={{ background: pal.ink }} />
                    <em style={{ background: pal.primary }} />
                    <b style={{ background: pal.accent }} />
                  </span>
                  <span className="ppt-mini-swatch__label">{preset.names['zh-CN']}</span>
                </button>
              );
            })}
          </div>

          {deck.referenceImages.length > 0 && (
            <div className="ppt-ref-thumb-row">
              {deck.referenceImages.map((img) => (
                <div key={img.id} className="ppt-ref-thumb">
                  <img src={img.data_url} alt={img.name || '参考图'} />
                  <button
                    type="button"
                    className="ppt-ref-thumb__remove"
                    onClick={() => removeReferenceImage(img.id)}
                    aria-label="移除参考图"
                  >
                    <IconClose size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="ppt-hero__actions">
          <button
            type="button"
            className="ppt-btn ppt-btn--ghost"
            onClick={() => addSlide('cover-hero')}
          >
            从空白封面开始
          </button>
          <div className="ppt-hero__cta-group">
            <button
              type="button"
              className="ppt-btn ppt-btn--secondary"
              disabled={busy}
              onClick={() => handleRun('full')}
            >
              一键直出
            </button>
            <button
              type="button"
              className="ppt-btn ppt-btn--primary"
              disabled={busy}
              onClick={() => handleRun('outline_only')}
            >
              <IconSparkles size={13} />
              <span>先看大纲（推荐）</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
