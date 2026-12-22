import React, { useState } from 'react';
import { buildLayoutRepairPrompt } from '../../layout-audit.js';
import { submitInstruction } from '../host-controller';
import { selectOrderedSlides, useDeckStore } from '../store';
import { IconAlert, IconCheck, IconSparkles } from './Icons';

export const StatusBar: React.FC = () => {
  const slides = useDeckStore(selectOrderedSlides);
  const activeSlideId = useDeckStore((s) => s.activeSlideId);
  const statusMessage = useDeckStore((s) => s.statusMessage);
  const busy = useDeckStore((s) => s.busy);
  const zoom = useDeckStore((s) => s.zoom);
  const layoutAudit = useDeckStore((s) => s.layoutAudit);
  const setZoom = useDeckStore((s) => s.setZoom);
  const resetViewTransform = useDeckStore((s) => s.resetViewTransform);
  const updateTheme = useDeckStore((s) => s.updateTheme);

  const [popoverOpen, setPopoverOpen] = useState(false);

  const activeIdx = Math.max(0, slides.findIndex((s) => s.id === activeSlideId));
  const activeSlide = slides[activeIdx];

  return (
    <footer className="ppt-statusbar">
      <div className="ppt-statusbar__left">
        {busy && <span className="ppt-spinner ppt-spinner--sm" />}
        <span className="ppt-statusbar__msg">{statusMessage}</span>

        <span className="ppt-statusbar__divider" />

        <div className="ppt-audit-wrap">
          <button
            type="button"
            className={`ppt-audit-pill ${layoutAudit.ok ? 'is-ok' : 'is-warn'}`}
            onClick={() => setPopoverOpen((open) => !open)}
          >
            {layoutAudit.ok ? <IconCheck size={12} /> : <IconAlert size={12} />}
            <span>
              {layoutAudit.ok
                ? '排版检查正常'
                : `排版异常 ${layoutAudit.totalIssues} 处 (越界 ${layoutAudit.overflowCount} · 重叠 ${layoutAudit.overlapCount})`}
            </span>
          </button>

          {popoverOpen && (
            <div className="ppt-audit-popover">
              <div className="ppt-audit-popover__head">
                <strong>双几何自检（1280×720）</strong>
                <button type="button" className="ppt-link-btn" onClick={() => setPopoverOpen(false)}>关闭</button>
              </div>
              {layoutAudit.ok ? (
                <p className="ppt-audit-popover__ok">当前页所有内容块均在画布安全区内且无明显重叠。</p>
              ) : (
                <>
                  <ul className="ppt-audit-popover__list">
                    {layoutAudit.issues.map((issue, idx) => (
                      <li key={idx}>
                        <strong>{issue.type === 'canvas_overflow' ? '越界' : '重叠'}</strong>
                        <span>{issue.label}：{issue.message}</span>
                      </li>
                    ))}
                  </ul>
                  <div className="ppt-audit-popover__actions">
                    <button
                      type="button"
                      className="ppt-btn ppt-btn--secondary"
                      onClick={() => {
                        updateTheme({ density: 'compact' }, true);
                        setPopoverOpen(false);
                      }}
                    >
                      调紧凑密度
                    </button>
                    <button
                      type="button"
                      className="ppt-btn ppt-btn--primary"
                      disabled={busy || !activeSlide}
                      onClick={() => {
                        if (!activeSlide) return;
                        const prompt = buildLayoutRepairPrompt(activeSlide.title, layoutAudit);
                        setPopoverOpen(false);
                        void submitInstruction(prompt, 'AI 定向修复当前页排版异常', undefined, {
                          mode: 'revise_slide',
                          slideId: activeSlide.id,
                        });
                      }}
                    >
                      <IconSparkles size={12} />
                      <span>AI 定向修排版</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="ppt-statusbar__right">
        <div className="ppt-zoom-controls">
          <button type="button" onClick={() => setZoom(zoom - 0.1)} aria-label="缩小">−</button>
          <span>{Math.round(zoom * 100)}%</span>
          <button type="button" onClick={() => setZoom(zoom + 0.1)} aria-label="放大">+</button>
          <button type="button" className="ppt-zoom-fit" onClick={resetViewTransform} title="适应窗口 (Shift+1)">适应</button>
        </div>

        <span className="ppt-statusbar__divider" />
        <span className="ppt-statusbar__pos">{slides.length ? `${activeIdx + 1} / ${slides.length}` : '0 / 0'}</span>
      </div>
    </footer>
  );
};
