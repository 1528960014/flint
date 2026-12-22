import React, { useState } from 'react';
import { exportDeckByFormat } from '../host-controller';
import { selectOrderedSlides, useDeckStore } from '../store';
import type { ExportFormat } from '../types';
import { IconChevronLeft, IconChevronRight, IconClose } from './Icons';
import { SlideRenderer } from './SlideRenderer';

const FORMATS: Array<{ id: ExportFormat; title: string; desc: string }> = [
  { id: 'pptx', title: 'PPTX（推荐）', desc: '原生可编辑文本/表格/图表 + <a:ea> 中文字体 + 演讲者备注' },
  { id: 'html', title: 'HTML 演示稿', desc: '单文件离线可分享，支持浏览器直接打印为 PDF' },
  { id: 'pdf', title: 'PDF 文档', desc: '需宿主离屏渲染支持，不可用时自动提示替代方案' },
  { id: 'png', title: 'PNG 图片包', desc: '逐页高清图片 ZIP（需宿主渲染能力）' },
];

export const ExportModal: React.FC = () => {
  const deck = useDeckStore((s) => s.deck);
  const slides = useDeckStore(selectOrderedSlides);
  const exportOpen = useDeckStore((s) => s.exportOpen);
  const exportFormat = useDeckStore((s) => s.exportFormat);
  const exportBusy = useDeckStore((s) => s.exportBusy);
  const exportFeedback = useDeckStore((s) => s.exportFeedback);
  const setExportOpen = useDeckStore((s) => s.setExportOpen);
  const setExportFormat = useDeckStore((s) => s.setExportFormat);

  const [previewIdx, setPreviewIdx] = useState(0);

  if (!exportOpen) return null;

  const safeIdx = Math.min(Math.max(0, previewIdx), Math.max(0, slides.length - 1));
  const previewSlide = slides[safeIdx];

  return (
    <div className="ppt-modal-backdrop" onClick={() => setExportOpen(false)}>
      <div className="ppt-export-modal" role="dialog" aria-modal="true" aria-label="导出" onClick={(e) => e.stopPropagation()}>
        <div className="ppt-export-modal__head">
          <h2>导出演示文稿</h2>
          <button type="button" className="ppt-icon-btn" onClick={() => setExportOpen(false)} aria-label="关闭导出">
            <IconClose />
          </button>
        </div>

        <div className="ppt-export-modal__body">
          <div className="ppt-export-formats">
            {FORMATS.map((fmt) => (
              <button
                key={fmt.id}
                type="button"
                className={`ppt-export-format-card ${exportFormat === fmt.id ? 'is-active' : ''}`}
                onClick={() => setExportFormat(fmt.id)}
              >
                <strong>{fmt.title}</strong>
                <span>{fmt.desc}</span>
              </button>
            ))}
          </div>

          <div className="ppt-export-preview">
            <div className="ppt-export-preview__bar">
              <span>{exportFormat.toUpperCase()} · {slides.length} 页</span>
              <div className="ppt-export-preview__nav">
                <button type="button" disabled={safeIdx === 0} onClick={() => setPreviewIdx(safeIdx - 1)}>
                  <IconChevronLeft size={13} />
                </button>
                <span>{slides.length ? `${safeIdx + 1} / ${slides.length}` : '0 / 0'}</span>
                <button type="button" disabled={safeIdx >= slides.length - 1} onClick={() => setPreviewIdx(safeIdx + 1)}>
                  <IconChevronRight size={13} />
                </button>
              </div>
            </div>
            <div className="ppt-export-preview__stage">
              {previewSlide && (
                <div className="ppt-export-preview__scaler">
                  <SlideRenderer slide={previewSlide} theme={deck.theme} mode="thumb" />
                </div>
              )}
            </div>
          </div>
        </div>

        {exportFeedback && (
          <div className={`ppt-export-feedback is-${exportFeedback.severity}`}>
            <strong>{exportFeedback.message}</strong>
            {exportFeedback.details.map((line, i) => (
              <span key={i}>{line}</span>
            ))}
          </div>
        )}

        <div className="ppt-export-modal__footer">
          <button type="button" className="ppt-btn ppt-btn--ghost" onClick={() => setExportOpen(false)}>取消</button>
          <button
            type="button"
            className="ppt-btn ppt-btn--primary"
            disabled={exportBusy || slides.length === 0}
            onClick={() => void exportDeckByFormat(exportFormat)}
          >
            {exportBusy ? '导出中…' : `导出 ${exportFormat.toUpperCase()}`}
          </button>
        </div>
      </div>
    </div>
  );
};
