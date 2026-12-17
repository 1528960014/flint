/**
 * ArchitectureBentoView
 * Native DOM Bento-card renderer for hierarchical architectures & feature trees
 * embedded inside chat messages. Zero wheel-hijacking, full text selection,
 * responsive multi-column grid, optional category filter pills, and fullscreen dialog.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Layers, Maximize2, Minimize2 } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import type {
  ArchitectureBentoModel,
  ArchitectureGroup,
  ArchitectureItem,
} from './mermaidArchitectureParser';
import './ArchitectureBentoView.scss';

export interface ArchitectureBentoViewProps {
  model: ArchitectureBentoModel;
  /** Optional extra controls rendered at the right side of the top bar (e.g. view toggle, source, copy). */
  headerActions?: React.ReactNode;
  /** Whether the underlying fenced block is still streaming (for native `arch` blocks). */
  isStreaming?: boolean;
  /** Hide built-in fullscreen button if parent handles it externally. */
  hideFullscreenButton?: boolean;
}

const ACCENT_SLOTS = 6;

/** Check whether a group's leaf items are concise enough for a compact chip/tile flow. */
function isCompactChipGroup(group: ArchitectureGroup): boolean {
  if (group.items.length < 3) return false;
  for (const item of group.items) {
    if (item.subtitle || item.edgeLabel || (item.children && item.children.length > 0)) {
      return false;
    }
    if (item.label.length > 16) {
      return false;
    }
  }
  return true;
}

function renderSubItems(children: ArchitectureItem[]): React.ReactNode {
  return (
    <div className="arch-bento__subitems">
      {children.map(child => (
        <span key={child.id} className="arch-bento__subchip" title={child.subtitle}>
          <span className="arch-bento__subchip-label">{child.label}</span>
          {child.subtitle && (
            <span className="arch-bento__subchip-sub">{child.subtitle}</span>
          )}
          {child.children && child.children.length > 0 && (
            <span className="arch-bento__subchip-nested">
              ({child.children.map(g => g.label).join(' · ')})
            </span>
          )}
        </span>
      ))}
    </div>
  );
}

export const ArchitectureBentoView: React.FC<ArchitectureBentoViewProps> = ({
  model,
  headerActions,
  isStreaming = false,
  hideFullscreenButton = false,
}) => {
  const { t } = useI18n('components');
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expanded, setExpanded] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  // Reset filter if the selected group disappears during streaming or prop updates
  useEffect(() => {
    if (selectedGroupId && !model.groups.some(g => g.id === selectedGroupId)) {
      setSelectedGroupId(null);
    }
  }, [model.groups, selectedGroupId]);

  useEffect(() => {
    if (expanded) {
      dialogRef.current?.showModal();
    }
  }, [expanded]);

  const showFilterBar = model.groups.length >= 3 && model.totalItems >= 12;
  const visibleGroups = useMemo(() => {
    if (!selectedGroupId) return model.groups;
    return model.groups.filter(g => g.id === selectedGroupId);
  }, [model.groups, selectedGroupId]);

  const isSingleFocus = visibleGroups.length === 1;

  const toggleGroupCollapsed = (groupId: string) => {
    setCollapsedIds(prev => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const allCollapsed = visibleGroups.length > 0 && visibleGroups.every(g => collapsedIds.has(g.id));
  const toggleAllCollapsed = () => {
    if (allCollapsed) {
      setCollapsedIds(new Set());
    } else {
      setCollapsedIds(new Set(model.groups.map(g => g.id)));
    }
  };

  const groupsCountLabel = t('mermaidBlock.groupsCount', { count: model.totalGroups });
  const itemsCountLabel = t('mermaidBlock.itemsCount', { count: model.totalItems });

  const renderSurface = (inFullscreen: boolean) => (
    <div
      className={`arch-bento ${inFullscreen ? 'arch-bento--fullscreen' : ''} ${isStreaming ? 'arch-bento--streaming' : ''}`}
      data-testid="arch-bento-view"
      data-openbitfun-component="mermaid-block"
      data-openbitfun-part="bento"
    >
      <div className="arch-bento__header" data-openbitfun-component="mermaid-block" data-openbitfun-part="bentoHeader">
        <div className="arch-bento__title-wrap">
          <span className="arch-bento__title-icon" aria-hidden="true">
            <Layers size={14} />
          </span>
          <div className="arch-bento__title-text">
            {model.title ? (
              <span className="arch-bento__title">{model.title}</span>
            ) : (
              <span className="arch-bento__title">{t('mermaidBlock.architectureTitle')}</span>
            )}
            {model.subtitle && (
              <span className="arch-bento__subtitle">{model.subtitle}</span>
            )}
          </div>
          <span className="arch-bento__stats" aria-label={`${groupsCountLabel} ${itemsCountLabel}`}>
            <span>{groupsCountLabel}</span>
            {model.totalItems > 0 && (
              <>
                <span className="arch-bento__stats-dot" aria-hidden="true">·</span>
                <span>{itemsCountLabel}</span>
              </>
            )}
          </span>
          {isStreaming && (
            <span className="arch-bento__streaming-dot" aria-hidden="true" />
          )}
        </div>

        <div className="arch-bento__controls">
          {!inFullscreen && headerActions}
          {!hideFullscreenButton && (
            <button
              type="button"
              className="arch-bento__icon-btn"
              aria-label={t(inFullscreen ? 'mermaidBlock.closeFullscreen' : 'mermaidBlock.fullscreen')}
              title={t(inFullscreen ? 'mermaidBlock.closeFullscreen' : 'mermaidBlock.fullscreen')}
              onClick={() => {
                if (inFullscreen) {
                  dialogRef.current?.close();
                } else {
                  setExpanded(true);
                }
              }}
            >
              {inFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          )}
        </div>
      </div>

      {showFilterBar && (
        <div className="arch-bento__filter-bar" data-openbitfun-component="mermaid-block" data-openbitfun-part="bentoFilterBar" role="tablist" aria-label={model.title || t('mermaidBlock.architectureTitle')}>
          <button
            type="button"
            role="tab"
            aria-selected={selectedGroupId === null}
            className={`arch-bento__filter-pill ${selectedGroupId === null ? 'is-active' : ''}`}
            onClick={() => setSelectedGroupId(null)}
          >
            <span>{t('mermaidBlock.allGroups')}</span>
            <span className="arch-bento__filter-count">{model.totalItems}</span>
          </button>
          {model.groups.map((group, idx) => {
            const active = selectedGroupId === group.id;
            return (
              <button
                key={group.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`arch-bento__filter-pill ${active ? 'is-active' : ''}`}
                data-accent-slot={idx % ACCENT_SLOTS}
                onClick={() => setSelectedGroupId(active ? null : group.id)}
              >
                <span className="arch-bento__accent-dot" aria-hidden="true" />
                <span className="arch-bento__filter-label">{group.title}</span>
                {group.totalItemCount > 0 && (
                  <span className="arch-bento__filter-count">{group.totalItemCount}</span>
                )}
              </button>
            );
          })}
          {selectedGroupId === null && model.totalItems > 24 && (
            <button
              type="button"
              className="arch-bento__collapse-toggle"
              onClick={toggleAllCollapsed}
            >
              {allCollapsed ? t('mermaidBlock.expandAll') : t('mermaidBlock.collapseAll')}
            </button>
          )}
        </div>
      )}

      <div className={`arch-bento__grid ${isSingleFocus ? 'arch-bento__grid--single' : ''}`} data-openbitfun-component="mermaid-block" data-openbitfun-part="bentoGrid">
        {visibleGroups.map((group) => {
          const originalIdx = model.groups.findIndex(g => g.id === group.id);
          const accentSlot = (originalIdx >= 0 ? originalIdx : 0) % ACCENT_SLOTS;
          const isCollapsed = !isSingleFocus && collapsedIds.has(group.id);
          const useChipLayout = !isSingleFocus && isCompactChipGroup(group);

          return (
            <section
              key={group.id}
              className={`arch-bento__card ${isCollapsed ? 'is-collapsed' : ''}`}
              data-accent-slot={accentSlot}
            >
              <button
                type="button"
                className="arch-bento__card-header"
                aria-expanded={!isCollapsed}
                onClick={() => {
                  if (!isSingleFocus) toggleGroupCollapsed(group.id);
                }}
              >
                <span className="arch-bento__card-accent" aria-hidden="true" />
                <span className="arch-bento__card-title-wrap">
                  <span className="arch-bento__card-title">{group.title}</span>
                  {group.subtitle && (
                    <span className="arch-bento__card-subtitle">{group.subtitle}</span>
                  )}
                </span>
                {group.edgeLabel && (
                  <span className="arch-bento__edge-badge">{group.edgeLabel}</span>
                )}
                {group.totalItemCount > 0 && (
                  <span className="arch-bento__card-count">{group.totalItemCount}</span>
                )}
                {!isSingleFocus && (
                  <span className="arch-bento__card-chevron" aria-hidden="true">
                    {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  </span>
                )}
              </button>

              {!isCollapsed && group.items.length > 0 && (
                useChipLayout ? (
                  <div className="arch-bento__chips">
                    {group.items.map(item => (
                      <span key={item.id} className="arch-bento__chip">
                        {item.label}
                      </span>
                    ))}
                  </div>
                ) : (
                  <ul className={`arch-bento__list ${isSingleFocus ? 'arch-bento__list--columns' : ''}`}>
                    {group.items.map(item => (
                      <li key={item.id} className="arch-bento__item">
                        <div className="arch-bento__item-row">
                          <span className="arch-bento__item-bullet" aria-hidden="true" />
                          <div className="arch-bento__item-content">
                            <div className="arch-bento__item-main">
                              <span className="arch-bento__item-label">{item.label}</span>
                              {item.edgeLabel && (
                                <span className="arch-bento__edge-badge">{item.edgeLabel}</span>
                              )}
                            </div>
                            {item.subtitle && (
                              <div className="arch-bento__item-subtitle">{item.subtitle}</div>
                            )}
                          </div>
                        </div>
                        {item.children && item.children.length > 0 && renderSubItems(item.children)}
                      </li>
                    ))}
                  </ul>
                )
              )}
            </section>
          );
        })}
      </div>
    </div>
  );

  return (
    <>
      {renderSurface(false)}
      {expanded && (
        <dialog
          ref={dialogRef}
          className="arch-bento__lightbox"
          aria-label={model.title || t('mermaidBlock.fullscreen')}
          onClose={() => setExpanded(false)}
          onClick={(event) => {
            if (event.target === dialogRef.current) {
              dialogRef.current?.close();
            }
          }}
        >
          {renderSurface(true)}
        </dialog>
      )}
    </>
  );
};

export default ArchitectureBentoView;
