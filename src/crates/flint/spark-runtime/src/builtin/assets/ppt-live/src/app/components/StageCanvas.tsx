import React, { useEffect, useRef, useState } from 'react';
import { auditSlideDom } from '../../layout-audit.js';
import { createBlock } from '../layout-meta';
import { selectOrderedSlides, useDeckStore } from '../store';
import type { ContentBlock } from '../types';
import { IconSparkles } from './Icons';
import { SlideRenderer } from './SlideRenderer';

const INSERT_ITEMS: Array<{ type: ContentBlock['type']; label: string }> = [
  { type: 'text', label: '文本' },
  { type: 'bullets', label: '要点' },
  { type: 'metric', label: '指标' },
  { type: 'chart', label: '图表' },
  { type: 'table', label: '表格' },
  { type: 'quote', label: '引用' },
  { type: 'code', label: '代码' },
  { type: 'image', label: '图片' },
];

export const StageCanvas: React.FC = () => {
  const deck = useDeckStore((s) => s.deck);
  const slides = useDeckStore(selectOrderedSlides);
  const activeSlideId = useDeckStore((s) => s.activeSlideId);
  const selectedBlockId = useDeckStore((s) => s.selectedBlockId);
  const zoom = useDeckStore((s) => s.zoom);
  const pan = useDeckStore((s) => s.pan);
  const generation = useDeckStore((s) => s.generation);
  const layoutAudit = useDeckStore((s) => s.layoutAudit);

  const selectBlock = useDeckStore((s) => s.selectBlock);
  const updateSlide = useDeckStore((s) => s.updateSlide);
  const updateBlock = useDeckStore((s) => s.updateBlock);
  const deleteBlock = useDeckStore((s) => s.deleteBlock);
  const moveBlock = useDeckStore((s) => s.moveBlock);
  const addBlock = useDeckStore((s) => s.addBlock);
  const openCommandBar = useDeckStore((s) => s.openCommandBar);
  const setZoom = useDeckStore((s) => s.setZoom);
  const setPan = useDeckStore((s) => s.setPan);
  const setLayoutAudit = useDeckStore((s) => s.setLayoutAudit);

  const activeSlide = slides.find((s) => s.id === activeSlideId) || slides[0];
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [fitScale, setFitScale] = useState(0.75);
  const [spaceDown, setSpaceDown] = useState(false);
  const panOriginRef = useRef<{ startX: number; startY: number; panX: number; panY: number } | null>(null);

  // Measure available viewport and auto-fit 1280×720 stage.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const recalc = () => {
      const w = Math.max(240, el.clientWidth - 64);
      const h = Math.max(160, el.clientHeight - 88);
      const scale = Math.min(w / 1280, h / 720);
      setFitScale(Math.max(0.2, Math.min(1.4, scale)));
    };
    recalc();
    const ro = new ResizeObserver(recalc);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Space + drag pan handling.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !isTypingTarget(e.target)) {
        setSpaceDown(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        setSpaceDown(false);
        panOriginRef.current = null;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);

  // Live DOM geometry audit (canvas_overflow + block_overlap).
  useEffect(() => {
    if (!activeSlide || activeSlide.layout === 'custom-html') {
      setLayoutAudit({ ok: true, totalIssues: 0, overflowCount: 0, overlapCount: 0, affectedBlockIds: [], issues: [] });
      return;
    }
    const timer = window.setTimeout(() => {
      if (stageRef.current) {
        const report = auditSlideDom(stageRef.current);
        setLayoutAudit(report);
      }
    }, 120);
    return () => window.clearTimeout(timer);
  }, [activeSlide, deck.theme, zoom, fitScale, setLayoutAudit]);

  if (!activeSlide) return null;

  const effectiveScale = fitScale * zoom;

  return (
    <div className="ppt-stage-shell">
      <div className="ppt-insert-pill" role="toolbar" aria-label="插入内容块">
        {INSERT_ITEMS.map((item) => (
          <button
            key={item.type}
            type="button"
            className="ppt-insert-pill__btn"
            disabled={activeSlide.layout === 'custom-html'}
            onClick={() => addBlock(activeSlide.id, createBlock(item.type))}
          >
            {item.label}
          </button>
        ))}
        <span className="ppt-insert-pill__divider" />
        <button
          type="button"
          className="ppt-insert-pill__btn ppt-insert-pill__btn--ai"
          onClick={() => openCommandBar(selectedBlockId ? 'block' : 'slide', activeSlide.id, selectedBlockId || undefined)}
        >
          <IconSparkles size={12} />
          <span>AI ⌘K</span>
        </button>
      </div>

      <div
        ref={viewportRef}
        className={`ppt-canvas-viewport ${spaceDown ? 'is-pannable' : ''}`}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            const delta = e.deltaY > 0 ? -0.1 : 0.1;
            setZoom(zoom + delta);
          }
        }}
        onPointerDown={(e) => {
          if (!spaceDown) return;
          e.preventDefault();
          panOriginRef.current = { startX: e.clientX, startY: e.clientY, panX: pan.x, panY: pan.y };
        }}
        onPointerMove={(e) => {
          if (!panOriginRef.current) return;
          setPan({
            x: panOriginRef.current.panX + (e.clientX - panOriginRef.current.startX),
            y: panOriginRef.current.panY + (e.clientY - panOriginRef.current.startY),
          });
        }}
        onPointerUp={() => {
          panOriginRef.current = null;
        }}
      >
        <div
          className="ppt-canvas-transform"
          style={{
            width: `${1280 * effectiveScale}px`,
            height: `${720 * effectiveScale}px`,
            transform: `translate(${pan.x}px, ${pan.y}px)`,
          }}
        >
          <div
            className="ppt-canvas-scaler"
            style={{
              width: '1280px',
              height: '720px',
              transform: `scale(${effectiveScale})`,
              transformOrigin: 'top left',
            }}
          >
            <SlideRenderer
              slide={activeSlide}
              theme={deck.theme}
              mode="edit"
              stageRef={stageRef}
              selectedBlockId={selectedBlockId}
              affectedBlockIds={layoutAudit.affectedBlockIds}
              onSelectBlock={selectBlock}
              onUpdateSlide={(patch) => updateSlide(activeSlide.id, patch)}
              onUpdateBlock={(blockId, patch) => updateBlock(activeSlide.id, blockId, patch)}
              onDeleteBlock={(blockId) => deleteBlock(activeSlide.id, blockId)}
              onMoveBlock={(blockId, dir) => moveBlock(activeSlide.id, blockId, dir)}
              onOpenCommandBar={(scope, blockId) => openCommandBar(scope, activeSlide.id, blockId)}
            />
          </div>
        </div>

        {generation.active && (
          <div className="ppt-gen-toast">
            <span className="ppt-spinner" />
            <span>
              {generation.message || '正在生成…'}
              {generation.progressTotal > 0 ? ` (${generation.progressDone}/${generation.progressTotal})` : ''}
            </span>
          </div>
        )}
      </div>
    </div>
  );
};

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.isContentEditable
    || target.tagName === 'INPUT'
    || target.tagName === 'TEXTAREA'
    || target.tagName === 'SELECT',
  );
}
