import React, { useState } from 'react';
import { LAYOUT_LABEL_MAP, SMART_LAYOUT_LIST } from '../layout-meta';
import { selectOrderedSlides, useDeckStore } from '../store';
import type { SmartLayoutId } from '../types';
import { IconCopy, IconPlus, IconTrash } from './Icons';
import { SlideRenderer } from './SlideRenderer';

export const Filmstrip: React.FC = () => {
  const deck = useDeckStore((s) => s.deck);
  const slides = useDeckStore(selectOrderedSlides);
  const activeSlideId = useDeckStore((s) => s.activeSlideId);
  const selectSlide = useDeckStore((s) => s.selectSlide);
  const addSlide = useDeckStore((s) => s.addSlide);
  const duplicateSlide = useDeckStore((s) => s.duplicateSlide);
  const deleteSlide = useDeckStore((s) => s.deleteSlide);
  const reorderSlides = useDeckStore((s) => s.reorderSlides);
  const addOutlineCard = useDeckStore((s) => s.addOutlineCard);
  const reorderOutline = useDeckStore((s) => s.reorderOutline);
  const setViewMode = useDeckStore((s) => s.setViewMode);

  const [tab, setTab] = useState<'slides' | 'outline'>('slides');
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOutlineIdx, setDragOutlineIdx] = useState<number | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const handleInsertLayout = (layout: SmartLayoutId) => {
    addSlide(layout, activeSlideId || undefined);
    setPickerOpen(false);
  };

  return (
    <aside className="ppt-filmstrip" aria-label="幻灯片列表">
      <div className="ppt-filmstrip__tabs">
        <button
          type="button"
          className={`ppt-tab-btn ${tab === 'slides' ? 'is-active' : ''}`}
          onClick={() => setTab('slides')}
        >
          幻灯片 ({slides.length})
        </button>
        <button
          type="button"
          className={`ppt-tab-btn ${tab === 'outline' ? 'is-active' : ''}`}
          onClick={() => setTab('outline')}
        >
          大纲 ({deck.outline.length})
        </button>
      </div>

      {tab === 'slides' ? (
        <div className="ppt-filmstrip__list">
          {slides.length === 0 ? (
            <div className="ppt-filmstrip__empty">
              <p>暂无幻灯片</p>
              <span>在中央创作台输入主题，或点击下方新增页面。</span>
            </div>
          ) : (
            slides.map((slide, idx) => {
              const active = slide.id === activeSlideId;
              return (
                <div
                  key={slide.id}
                  className={`ppt-thumb-item ${active ? 'is-active' : ''} ${dragId === slide.id ? 'is-dragging' : ''}`}
                  draggable
                  onDragStart={() => setDragId(slide.id)}
                  onDragEnd={() => setDragId(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    if (dragId && dragId !== slide.id) reorderSlides(dragId, slide.id);
                    setDragId(null);
                  }}
                  onClick={() => {
                    selectSlide(slide.id);
                    setViewMode('canvas');
                  }}
                >
                  <div className="ppt-thumb-item__num">{idx + 1}</div>
                  <div className="ppt-thumb-item__card">
                    <div className="ppt-thumb-item__viewport">
                      <div className="ppt-thumb-item__scaler">
                        <SlideRenderer slide={slide} theme={deck.theme} mode="thumb" />
                      </div>
                    </div>
                    <div className="ppt-thumb-item__actions">
                      <button
                        type="button"
                        className="ppt-mini-action"
                        title="复制页"
                        onClick={(e) => {
                          e.stopPropagation();
                          duplicateSlide(slide.id);
                        }}
                      >
                        <IconCopy size={11} />
                      </button>
                      <button
                        type="button"
                        className="ppt-mini-action ppt-mini-action--danger"
                        title="删除页"
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteSlide(slide.id);
                        }}
                      >
                        <IconTrash size={11} />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : (
        <div className="ppt-filmstrip__outline">
          {deck.outline.length === 0 ? (
            <div className="ppt-filmstrip__empty">
              <p>暂无大纲</p>
              <span>生成「先看大纲」后可在此快速排序。</span>
            </div>
          ) : (
            deck.outline.map((card, idx) => (
              <div
                key={card.id}
                className={`ppt-outline-tree-item ${card.slide_id === activeSlideId ? 'is-active' : ''}`}
                draggable
                onDragStart={() => setDragOutlineIdx(idx)}
                onDragEnd={() => setDragOutlineIdx(null)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => {
                  if (dragOutlineIdx !== null && dragOutlineIdx !== idx) reorderOutline(dragOutlineIdx, idx);
                  setDragOutlineIdx(null);
                }}
                onClick={() => {
                  if (slides.some((s) => s.id === card.slide_id)) {
                    selectSlide(card.slide_id);
                    setViewMode('canvas');
                  } else {
                    setViewMode('outline');
                  }
                }}
              >
                <span className="ppt-outline-tree-item__idx">{String(idx + 1).padStart(2, '0')}</span>
                <div className="ppt-outline-tree-item__copy">
                  <strong>{card.title}</strong>
                  <span>{LAYOUT_LABEL_MAP[card.layoutHint || 'bento-grid']?.zh || '智能版式'}</span>
                </div>
              </div>
            ))
          )}
          <button
            type="button"
            className="ppt-btn ppt-btn--ghost ppt-btn--full"
            onClick={() => {
              addOutlineCard();
              setViewMode('outline');
            }}
          >
            <IconPlus size={13} />
            <span>添加大纲页</span>
          </button>
        </div>
      )}

      <div className="ppt-filmstrip__footer">
        <button
          type="button"
          className="ppt-btn ppt-btn--secondary ppt-btn--full"
          onClick={() => setPickerOpen((open) => !open)}
        >
          <IconPlus size={13} />
          <span>新增页面</span>
        </button>

        {pickerOpen && (
          <div className="ppt-layout-popover" role="menu">
            <div className="ppt-layout-popover__title">选择智能版式插入</div>
            <div className="ppt-layout-popover__grid">
              {SMART_LAYOUT_LIST.map((layout) => (
                <button
                  key={layout.id}
                  type="button"
                  className="ppt-layout-popover__item"
                  onClick={() => handleInsertLayout(layout.id)}
                >
                  <strong>{layout.labelZh}</strong>
                  <span>{layout.shortDescZh}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
