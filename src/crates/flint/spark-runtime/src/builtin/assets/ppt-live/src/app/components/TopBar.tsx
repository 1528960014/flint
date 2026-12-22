import React, { useState } from 'react';
import { cancelTrackedBackendRuns, newDeck } from '../host-controller';
import { selectOrderedSlides, useDeckStore } from '../store';
import {
  IconCanvas,
  IconExport,
  IconGrid,
  IconHistory,
  IconOutline,
  IconPlay,
  IconPlus,
  IconRedo,
  IconStop,
  IconUndo,
} from './Icons';

export const TopBar: React.FC = () => {
  const deck = useDeckStore((s) => s.deck);
  const orderedCount = useDeckStore((s) => selectOrderedSlides(s).length);
  const viewMode = useDeckStore((s) => s.viewMode);
  const canUndo = useDeckStore((s) => s.past.length > 0);
  const canRedo = useDeckStore((s) => s.future.length > 0);
  const busy = useDeckStore((s) => s.busy);
  const historyOpen = useDeckStore((s) => s.historyOpen);

  const setDeckTitle = useDeckStore((s) => s.setDeckTitle);
  const setViewMode = useDeckStore((s) => s.setViewMode);
  const undo = useDeckStore((s) => s.undo);
  const redo = useDeckStore((s) => s.redo);
  const setHistoryOpen = useDeckStore((s) => s.setHistoryOpen);
  const openPresenter = useDeckStore((s) => s.openPresenter);
  const setExportOpen = useDeckStore((s) => s.setExportOpen);

  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState(deck.title);

  const commitTitle = () => {
    setEditingTitle(false);
    const cleaned = draftTitle.trim();
    if (cleaned && cleaned !== deck.title) setDeckTitle(cleaned);
    else setDraftTitle(deck.title);
  };

  return (
    <header className="ppt-topbar">
      <div className="ppt-topbar__left">
        <button
          type="button"
          className={`ppt-icon-btn ${historyOpen ? 'is-active' : ''}`}
          onClick={() => setHistoryOpen(!historyOpen)}
          title="历史稿件"
          aria-label="历史稿件"
        >
          <IconHistory />
        </button>

        <span className="ppt-topbar__divider" aria-hidden="true" />

        {editingTitle ? (
          <input
            className="ppt-topbar__title-input"
            value={draftTitle}
            autoFocus
            onChange={(e) => setDraftTitle(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitTitle();
              if (e.key === 'Escape') {
                setDraftTitle(deck.title);
                setEditingTitle(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="ppt-topbar__title"
            onDoubleClick={() => {
              setDraftTitle(deck.title);
              setEditingTitle(true);
            }}
            title="双击重命名演示文稿"
          >
            {deck.title || '未命名演示文稿'}
          </button>
        )}

        <span className="ppt-topbar__count">
          {orderedCount > 0 ? `${orderedCount} 页` : deck.outline.length > 0 ? `大纲 ${deck.outline.length} 页` : '空白'}
        </span>
      </div>

      <div className="ppt-topbar__center" role="tablist" aria-label="视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === 'canvas'}
          className={`ppt-seg-btn ${viewMode === 'canvas' ? 'is-active' : ''}`}
          onClick={() => setViewMode('canvas')}
        >
          <IconCanvas size={14} />
          <span>画布</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === 'outline'}
          className={`ppt-seg-btn ${viewMode === 'outline' ? 'is-active' : ''}`}
          onClick={() => setViewMode('outline')}
        >
          <IconOutline size={14} />
          <span>大纲</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === 'grid'}
          className={`ppt-seg-btn ${viewMode === 'grid' ? 'is-active' : ''}`}
          onClick={() => setViewMode('grid')}
          title="鸟瞰网格视图 (G)"
        >
          <IconGrid size={14} />
          <span>网格</span>
        </button>
      </div>

      <div className="ppt-topbar__right">
        <div className="ppt-btn-pair">
          <button
            type="button"
            className="ppt-icon-btn"
            disabled={!canUndo}
            onClick={undo}
            title="撤销 (⌘Z)"
            aria-label="撤销"
          >
            <IconUndo />
          </button>
          <button
            type="button"
            className="ppt-icon-btn"
            disabled={!canRedo}
            onClick={redo}
            title="重做 (⌘⇧Z)"
            aria-label="重做"
          >
            <IconRedo />
          </button>
        </div>

        {busy && (
          <button
            type="button"
            className="ppt-btn ppt-btn--ghost ppt-btn--danger"
            onClick={() => void cancelTrackedBackendRuns()}
          >
            <IconStop size={12} />
            <span>停止</span>
          </button>
        )}

        <button
          type="button"
          className="ppt-btn ppt-btn--ghost"
          onClick={() => void newDeck()}
          title="新建主题"
        >
          <IconPlus size={14} />
          <span>新主题</span>
        </button>

        <button
          type="button"
          id="presentDeck"
          className="ppt-btn ppt-btn--secondary"
          disabled={orderedCount === 0}
          onClick={() => openPresenter()}
          title="全屏演示与演讲者视图"
        >
          <IconPlay size={12} />
          <span>演示</span>
        </button>

        <button
          type="button"
          id="exportPptx"
          className="ppt-btn ppt-btn--primary"
          disabled={orderedCount === 0}
          onClick={() => setExportOpen(true)}
        >
          <IconExport size={13} />
          <span>导出</span>
        </button>
      </div>
    </header>
  );
};
