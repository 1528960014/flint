import React from 'react';
import { LayoutGrid, Maximize2, X } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { getSnapMemberTone, useSnapDeck } from './snapDeckContext';
import type { SnapMemberId } from './workbenchSnapStore';

interface SnapPaneChromeProps {
  cell: number;
  memberId: SnapMemberId;
}

export const SnapPaneChrome: React.FC<SnapPaneChromeProps> = ({ cell, memberId }) => {
  const snap = useSnapDeck();
  const { currentLanguage } = useI18n();
  const isZh = currentLanguage?.toLowerCase().startsWith('zh');
  if (!snap || !snap.active) return null;

  const label = snap.resolveMemberLabel(memberId);
  const tone = getSnapMemberTone(memberId);
  const isFocused = snap.focusedCell === cell;

  return (
    <header
      className={`openbitfun-snap-pane-header${isFocused ? ' is-focused' : ''}`}
      data-snap-tone={tone}
      data-testid={`snap-pane-header-${cell}`}
      onPointerDown={event => {
        if ((event.target as Element).closest('button')) return;
        snap.focusCell(cell);
        snap.startMemberDrag(event, memberId, label);
      }}
      onDoubleClick={event => {
        if ((event.target as Element).closest('button')) return;
        snap.toggleMaximizeCell(cell);
      }}
    >
      <div className="openbitfun-snap-pane-header__title-group">
        <span className="openbitfun-snap-pane-header__dot" aria-hidden="true" />
        <span className="openbitfun-snap-pane-header__title" title={label}>
          {label}
        </span>
      </div>
      <div className="openbitfun-snap-pane-header__actions">
        <button
          type="button"
          className="openbitfun-snap-pane-header__btn"
          data-testid={`snap-pane-layout-btn-${cell}`}
          aria-label={isZh ? '最大化或悬停选择布局' : 'Maximize or hover for snap layouts'}
          title={isZh ? '单击最大化 · 悬停选择 6 宫格布局' : 'Click to maximize · Hover for snap layouts'}
          onClick={event => {
            event.stopPropagation();
            snap.toggleMaximizeCell(cell);
          }}
          onMouseEnter={event => {
            snap.schedulePickerForCell(event.currentTarget, memberId, cell, label);
          }}
          onMouseLeave={() => {
            snap.scheduleHidePicker();
          }}
        >
          <Maximize2 size={12} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="openbitfun-snap-pane-header__btn"
          data-testid={`snap-pane-picker-btn-${cell}`}
          aria-label={isZh ? '选择分屏位置' : 'Choose snap slot'}
          title={isZh ? '选择布局和位置' : 'Choose layout & slot'}
          onClick={event => {
            event.stopPropagation();
            snap.openPickerForCell(event.currentTarget, memberId, cell, label);
          }}
        >
          <LayoutGrid size={12} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="openbitfun-snap-pane-header__btn"
          data-testid={`snap-pane-close-btn-${cell}`}
          aria-label={isZh ? '从分屏移出' : 'Remove from layout'}
          title={isZh ? '从当前分屏移出（保留内容状态）' : 'Remove from split (keeps state)'}
          onClick={event => {
            event.stopPropagation();
            snap.removeCell(cell);
          }}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
};
