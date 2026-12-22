import React from 'react';
import { deleteHistoryItem, restoreHistoryItem } from '../host-controller';
import { useDeckStore } from '../store';
import { IconClose, IconTrash } from './Icons';

export const HistoryDrawer: React.FC = () => {
  const historyOpen = useDeckStore((s) => s.historyOpen);
  const historyItems = useDeckStore((s) => s.historyItems);
  const setHistoryOpen = useDeckStore((s) => s.setHistoryOpen);

  if (!historyOpen) return null;

  return (
    <aside className="ppt-history-drawer" aria-label="历史稿件">
      <div className="ppt-history-drawer__head">
        <h2>历史稿件</h2>
        <button type="button" className="ppt-icon-btn" onClick={() => setHistoryOpen(false)} aria-label="关闭历史">
          <IconClose />
        </button>
      </div>
      <p className="ppt-history-drawer__sub">兼容恢复历史 HTML 稿件与 v2 语义稿件，并保留各自对话会话。</p>

      <div className="ppt-history-drawer__list">
        {historyItems.length === 0 ? (
          <div className="ppt-filmstrip__empty">
            <p>暂无历史记录</p>
            <span>生成或编辑后的演示文稿会自动保存到这里。</span>
          </div>
        ) : (
          historyItems.map((item) => (
            <div key={item.id} className="ppt-history-card" onClick={() => void restoreHistoryItem(item)}>
              <div className="ppt-history-card__copy">
                <strong>{item.title}</strong>
                <span>{item.slideCount} 页 · {new Date(item.updatedAt).toLocaleString()}</span>
              </div>
              <button
                type="button"
                className="ppt-mini-action ppt-mini-action--danger"
                title="删除历史"
                onClick={(e) => {
                  e.stopPropagation();
                  deleteHistoryItem(item.id);
                }}
              >
                <IconTrash size={12} />
              </button>
            </div>
          ))
        )}
      </div>
    </aside>
  );
};
