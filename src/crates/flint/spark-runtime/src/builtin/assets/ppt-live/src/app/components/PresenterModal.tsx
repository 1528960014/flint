import React, { useEffect, useState } from 'react';
import { selectOrderedSlides, useDeckStore } from '../store';
import { IconChevronLeft, IconChevronRight, IconClose } from './Icons';
import { SlideRenderer } from './SlideRenderer';

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const PresenterModal: React.FC = () => {
  const deck = useDeckStore((s) => s.deck);
  const slides = useDeckStore(selectOrderedSlides);
  const presenterOpen = useDeckStore((s) => s.presenterOpen);
  const presenterIndex = useDeckStore((s) => s.presenterIndex);
  const presenterNotesView = useDeckStore((s) => s.presenterNotesView);
  const presenterTransition = useDeckStore((s) => s.presenterTransition);

  const closePresenter = useDeckStore((s) => s.closePresenter);
  const setPresenterIndex = useDeckStore((s) => s.setPresenterIndex);
  const setPresenterNotesView = useDeckStore((s) => s.setPresenterNotesView);
  const setPresenterTransition = useDeckStore((s) => s.setPresenterTransition);

  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!presenterOpen) {
      setElapsedSec(0);
      return;
    }
    const timer = window.setInterval(() => setElapsedSec((v) => v + 1), 1000);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePresenter();
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') {
        e.preventDefault();
        setPresenterIndex(presenterIndex + 1);
      }
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        setPresenterIndex(presenterIndex - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [presenterOpen, presenterIndex, closePresenter, setPresenterIndex]);

  if (!presenterOpen || !slides.length) return null;

  const current = slides[presenterIndex] || slides[0];
  const next = slides[presenterIndex + 1];

  return (
    <div className={`ppt-presenter ${presenterNotesView ? 'is-notes-view' : ''}`} role="dialog" aria-modal="true" aria-label="全屏演示">
      <div className="ppt-presenter__topbar">
        <div className="ppt-presenter__info">
          <strong>{deck.title}</strong>
          <span>{presenterIndex + 1} / {slides.length}</span>
          <span className="ppt-presenter__timer">{formatTimer(elapsedSec)}</span>
        </div>

        <div className="ppt-presenter__controls">
          <button
            type="button"
            className={`ppt-pill-btn ${!presenterNotesView ? 'is-active' : ''}`}
            onClick={() => setPresenterNotesView(false)}
          >
            全屏放映
          </button>
          <button
            type="button"
            className={`ppt-pill-btn ${presenterNotesView ? 'is-active' : ''}`}
            onClick={() => setPresenterNotesView(true)}
          >
            演讲者视图
          </button>
          <select
            className="ppt-select ppt-select--compact"
            value={presenterTransition}
            onChange={(e) => setPresenterTransition(e.target.value as 'fade' | 'slide' | 'none')}
            aria-label="翻页过渡"
          >
            <option value="fade">淡入</option>
            <option value="slide">滑动</option>
            <option value="none">无过渡</option>
          </select>
          <button type="button" className="ppt-icon-btn" onClick={closePresenter} aria-label="退出演示">
            <IconClose />
          </button>
        </div>
      </div>

      {presenterNotesView ? (
        <div className="ppt-presenter__split">
          <div className="ppt-presenter__current-pane">
            <div className="ppt-presenter__frame-scaler">
              <SlideRenderer slide={current} theme={deck.theme} mode="present" />
            </div>
          </div>
          <div className="ppt-presenter__side">
            <div className="ppt-presenter__next-box">
              <span className="ppt-eyebrow">下一页预览</span>
              {next ? (
                <div className="ppt-presenter__next-frame">
                  <SlideRenderer slide={next} theme={deck.theme} mode="thumb" />
                </div>
              ) : (
                <p className="ppt-presenter__end">已是最后一页</p>
              )}
            </div>
            <div className="ppt-presenter__notes-box">
              <span className="ppt-eyebrow">演讲者备注</span>
              <p>{current.speakerNotes?.trim() || '当前页暂无演讲者备注。'}</p>
            </div>
          </div>
        </div>
      ) : (
        <div className="ppt-presenter__stage">
          <div key={current.id} className={`ppt-presenter__transition ppt-tr--${presenterTransition}`}>
            <SlideRenderer slide={current} theme={deck.theme} mode="present" />
          </div>
        </div>
      )}

      <div className="ppt-presenter__footer">
        <button
          type="button"
          className="ppt-btn ppt-btn--secondary"
          disabled={presenterIndex === 0}
          onClick={() => setPresenterIndex(presenterIndex - 1)}
        >
          <IconChevronLeft size={14} />
          <span>上一页</span>
        </button>
        <button
          type="button"
          className="ppt-btn ppt-btn--primary"
          disabled={presenterIndex >= slides.length - 1}
          onClick={() => setPresenterIndex(presenterIndex + 1)}
        >
          <span>下一页</span>
          <IconChevronRight size={14} />
        </button>
      </div>
    </div>
  );
};
