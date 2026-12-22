import React, { useState } from 'react';
import { submitInstruction } from '../host-controller';
import { SMART_LAYOUT_LIST } from '../layout-meta';
import { useDeckStore } from '../store';
import type { SlideLayoutId } from '../types';
import { IconPlus, IconSparkles, IconTrash } from './Icons';

export const OutlineReview: React.FC = () => {
  const deck = useDeckStore((s) => s.deck);
  const busy = useDeckStore((s) => s.busy);
  const updateOutlineCard = useDeckStore((s) => s.updateOutlineCard);
  const addOutlineCard = useDeckStore((s) => s.addOutlineCard);
  const deleteOutlineCard = useDeckStore((s) => s.deleteOutlineCard);
  const reorderOutline = useDeckStore((s) => s.reorderOutline);
  const setDeckTitle = useDeckStore((s) => s.setDeckTitle);

  const [dragIdx, setDragIdx] = useState<number | null>(null);

  const handleConfirmGenerate = () => {
    void submitInstruction(
      `请按已确认的大纲（共 ${deck.outline.length} 页）生成完整的 Semantic Slide IR v2 幻灯片。`,
      '确认大纲并生成全部幻灯片',
      deck.referenceImages.length ? deck.referenceImages : undefined,
      { mode: 'from_outline' },
    );
  };

  return (
    <div className="ppt-outline-studio">
      <div className="ppt-outline-studio__header">
        <div>
          <span className="ppt-eyebrow">Outline Review · 交互式大纲审阅</span>
          <input
            className="ppt-outline-studio__title"
            value={deck.title}
            onChange={(e) => setDeckTitle(e.target.value)}
            aria-label="演示文稿标题"
          />
          <p>拖拽调整顺序、修改每页断言式标题与推荐版式；确认后并发生成全部可编辑页面。</p>
        </div>

        <div className="ppt-outline-studio__actions">
          <button
            type="button"
            className="ppt-btn ppt-btn--ghost"
            onClick={() => addOutlineCard()}
          >
            <IconPlus size={13} />
            <span>加一页</span>
          </button>
          <button
            type="button"
            className="ppt-btn ppt-btn--primary"
            disabled={busy || deck.outline.length === 0}
            onClick={handleConfirmGenerate}
          >
            <IconSparkles size={13} />
            <span>确认并生成 {deck.outline.length} 页</span>
          </button>
        </div>
      </div>

      {deck.outline.length === 0 ? (
        <div className="ppt-outline-empty">
          <p>尚未生成大纲</p>
          <span>可点击右上角「加一页」手动构建，或在画布首屏点击「先看大纲」。</span>
        </div>
      ) : (
        <div className="ppt-outline-list">
          {deck.outline.map((card, idx) => (
            <div
              key={card.id}
              className={`ppt-outline-card ${dragIdx === idx ? 'is-dragging' : ''}`}
              draggable
              onDragStart={() => setDragIdx(idx)}
              onDragEnd={() => setDragIdx(null)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                if (dragIdx !== null && dragIdx !== idx) reorderOutline(dragIdx, idx);
                setDragIdx(null);
              }}
            >
              <div className="ppt-outline-card__index">{String(idx + 1).padStart(2, '0')}</div>
              <div className="ppt-outline-card__body">
                <div className="ppt-outline-card__top">
                  <input
                    className="ppt-outline-card__title-input"
                    value={card.title}
                    onChange={(e) => updateOutlineCard(card.id, { title: e.target.value })}
                    placeholder="断言式页面标题"
                  />
                  <select
                    className="ppt-select ppt-select--compact"
                    value={card.layoutHint || 'bento-grid'}
                    onChange={(e) => updateOutlineCard(card.id, { layoutHint: e.target.value as SlideLayoutId })}
                    aria-label="推荐版式"
                  >
                    {SMART_LAYOUT_LIST.map((layout) => (
                      <option key={layout.id} value={layout.id}>{layout.labelZh}</option>
                    ))}
                  </select>
                </div>

                <textarea
                  className="ppt-outline-card__bullets"
                  rows={Math.max(2, Math.min(5, card.bullets.length || 2))}
                  value={card.bullets.join('\n')}
                  placeholder="每行一条要点摘要……"
                  onChange={(e) =>
                    updateOutlineCard(card.id, {
                      bullets: e.target.value.split('\n').map((line) => line.trim()).filter(Boolean),
                    })
                  }
                />

                <div className="ppt-outline-card__meta">
                  <input
                    className="ppt-outline-card__chapter"
                    value={card.chapter || ''}
                    placeholder="章节分组（可选，用于鸟瞰网格分组）"
                    onChange={(e) => updateOutlineCard(card.id, { chapter: e.target.value })}
                  />
                  <div className="ppt-outline-card__btns">
                    <button
                      type="button"
                      className="ppt-mini-action"
                      title="在后方插入一页"
                      onClick={() => addOutlineCard(card.id)}
                    >
                      <IconPlus size={12} />
                    </button>
                    <button
                      type="button"
                      className="ppt-mini-action ppt-mini-action--danger"
                      title="删除此页"
                      onClick={() => deleteOutlineCard(card.id)}
                    >
                      <IconTrash size={12} />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
