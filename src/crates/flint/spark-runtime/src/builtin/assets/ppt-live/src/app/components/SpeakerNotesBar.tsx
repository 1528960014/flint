import React from 'react';
import { submitInstruction } from '../host-controller';
import { selectOrderedSlides, useDeckStore } from '../store';
import { IconChevronDown, IconSparkles } from './Icons';

export const SpeakerNotesBar: React.FC = () => {
  const slides = useDeckStore(selectOrderedSlides);
  const activeSlideId = useDeckStore((s) => s.activeSlideId);
  const notesOpen = useDeckStore((s) => s.notesOpen);
  const busy = useDeckStore((s) => s.busy);
  const setNotesOpen = useDeckStore((s) => s.setNotesOpen);
  const updateSlide = useDeckStore((s) => s.updateSlide);

  const activeSlide = slides.find((s) => s.id === activeSlideId);
  if (!activeSlide) return null;

  return (
    <section className={`ppt-notes-bar ${notesOpen ? 'is-open' : ''}`}>
      <div className="ppt-notes-bar__head">
        <button
          type="button"
          className="ppt-notes-bar__toggle"
          onClick={() => setNotesOpen(!notesOpen)}
        >
          <IconChevronDown size={13} className={notesOpen ? '' : 'is-rotated'} />
          <span>演讲者备注 (导出同步写入 PPTX Notes)</span>
        </button>

        <button
          type="button"
          className="ppt-link-btn"
          disabled={busy}
          onClick={() =>
            void submitInstruction(
              `为当前页面「${activeSlide.title}」生成一段自然口语化的演讲者备注（约 100–150 字），仅更新 speakerNotes 字段。`,
              'AI 生成本页演讲稿',
              undefined,
              { mode: 'revise_slide', slideId: activeSlide.id },
            )
          }
        >
          <IconSparkles size={12} />
          <span>AI 生成演讲稿</span>
        </button>
      </div>

      {notesOpen && (
        <textarea
          className="ppt-notes-bar__textarea"
          rows={2}
          placeholder="在此记录演讲提示、过渡语或补充数据口径……"
          value={activeSlide.speakerNotes || ''}
          onChange={(e) => updateSlide(activeSlide.id, { speakerNotes: e.target.value }, false)}
        />
      )}
    </section>
  );
};
