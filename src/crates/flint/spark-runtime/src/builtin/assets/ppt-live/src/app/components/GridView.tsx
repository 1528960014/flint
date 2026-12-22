import React, { useMemo, useState } from 'react';
import { LAYOUT_LABEL_MAP } from '../layout-meta';
import { selectOrderedSlides, useDeckStore } from '../store';
import type { SlideNode } from '../types';
import { IconSunMoon, IconTrash } from './Icons';
import { SlideRenderer } from './SlideRenderer';

export const GridView: React.FC = () => {
  const deck = useDeckStore((s) => s.deck);
  const slides = useDeckStore(selectOrderedSlides);
  const activeSlideId = useDeckStore((s) => s.activeSlideId);
  const selectedSlideIds = useDeckStore((s) => s.selectedSlideIds);
  const selectSlide = useDeckStore((s) => s.selectSlide);
  const toggleSlideMultiSelect = useDeckStore((s) => s.toggleSlideMultiSelect);
  const clearMultiSelect = useDeckStore((s) => s.clearMultiSelect);
  const deleteSelectedSlides = useDeckStore((s) => s.deleteSelectedSlides);
  const invertSelectedSlidesColorMode = useDeckStore((s) => s.invertSelectedSlidesColorMode);
  const reorderSlides = useDeckStore((s) => s.reorderSlides);
  const setViewMode = useDeckStore((s) => s.setViewMode);

  const [dragId, setDragId] = useState<string | null>(null);

  const groups = useMemo(() => {
    const map = new Map<string, SlideNode[]>();
    for (const slide of slides) {
      const key = slide.chapter?.trim() || '全部页面';
      const list = map.get(key) || [];
      list.push(slide);
      map.set(key, list);
    }
    return [...map.entries()];
  }, [slides]);

  return (
    <div className="ppt-grid-view">
      <div className="ppt-grid-view__bar">
        <div>
          <strong>鸟瞰网格视图</strong>
          <span>共 {slides.length} 页 · 拖拽重排，双击进入编辑，点击左上圆点多选批量操作</span>
        </div>
        {selectedSlideIds.length > 0 && (
          <div className="ppt-grid-view__batch">
            <span>已选 {selectedSlideIds.length} 页</span>
            <button type="button" className="ppt-btn ppt-btn--secondary" onClick={invertSelectedSlidesColorMode}>
              <IconSunMoon size={13} />
              <span>批量反色</span>
            </button>
            <button type="button" className="ppt-btn ppt-btn--ghost ppt-btn--danger" onClick={deleteSelectedSlides}>
              <IconTrash size={13} />
              <span>批量删除</span>
            </button>
            <button type="button" className="ppt-btn ppt-btn--ghost" onClick={clearMultiSelect}>
              取消选择
            </button>
          </div>
        )}
      </div>

      {groups.map(([chapter, chapterSlides]) => (
        <section key={chapter} className="ppt-grid-group">
          <h3 className="ppt-grid-group__title">{chapter} <span>({chapterSlides.length})</span></h3>
          <div className="ppt-grid-group__cards">
            {chapterSlides.map((slide) => {
              const globalIdx = slides.findIndex((s) => s.id === slide.id);
              const isSelected = selectedSlideIds.includes(slide.id);
              const isActive = slide.id === activeSlideId;
              return (
                <div
                  key={slide.id}
                  className={`ppt-grid-card ${isActive ? 'is-active' : ''} ${isSelected ? 'is-selected' : ''} ${dragId === slide.id ? 'is-dragging' : ''}`}
                  draggable
                  onDragStart={() => setDragId(slide.id)}
                  onDragEnd={() => setDragId(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    if (dragId && dragId !== slide.id) reorderSlides(dragId, slide.id);
                    setDragId(null);
                  }}
                  onClick={() => selectSlide(slide.id)}
                  onDoubleClick={() => {
                    selectSlide(slide.id);
                    setViewMode('canvas');
                  }}
                >
                  <button
                    type="button"
                    className={`ppt-grid-card__check ${isSelected ? 'is-checked' : ''}`}
                    aria-label="选择页面"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleSlideMultiSelect(slide.id);
                    }}
                  />
                  <div className="ppt-grid-card__viewport">
                    <div className="ppt-grid-card__scaler">
                      <SlideRenderer slide={slide} theme={deck.theme} mode="thumb" />
                    </div>
                  </div>
                  <div className="ppt-grid-card__meta">
                    <strong>{globalIdx + 1}. {slide.title}</strong>
                    <span>{LAYOUT_LABEL_MAP[slide.layout]?.zh || slide.layout}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
};
