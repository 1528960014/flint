/**
 * ItemLinkChips — compact 1–2 line projection of an item's links.
 *
 * Ports Orca's `BotItemLinkChips`: the full link row model rendered as slim
 * chips with a `+N` overflow popover listing complete rows. Opening goes
 * through the existing Flint openers (systemAPI) — never raw `window.open`.
 */

import React, { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, FileText, GitBranch, GitPullRequest, Link as LinkIcon, MessageSquare, Send, Wrench, Zap } from 'lucide-react';
import { OverflowText, Tooltip } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import { createLogger } from '@/shared/utils/logger';
import type { FlintItem, FlintItemLink } from '@/core/orchestration/types';

const log = createLogger('ItemLinkChips');

const CHIP_ICON: Record<FlintItemLink['kind'], React.ComponentType<{ size?: number | string }>> = {
  worker: Wrench,
  pr: GitPullRequest,
  url: LinkIcon,
  session: MessageSquare,
  worktree: GitBranch,
  dispatch: Send,
  file: FileText,
  automation: Zap,
};

/** Kinds whose target is an address the opener can navigate to. */
function isOpenerKind(kind: FlintItemLink['kind']): boolean {
  return kind === 'url' || kind === 'pr';
}

function openLinkTarget(link: FlintItemLink): void {
  if (!isOpenerKind(link.kind)) return;
  void systemAPI.openExternal(link.target).catch(error => {
    log.warn('Failed to open item link', { target: link.target, error });
  });
}

export function ItemLinkChips({ item }: { item: FlintItem }) {
  const { t } = useI18n('components');
  const [overflowOpen, setOverflowOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!overflowOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!popoverRef.current?.contains(event.target as Node)) setOverflowOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOverflowOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [overflowOpen]);

  const links = item.links;
  const head = links.slice(0, 2);
  const tail = links.slice(2);

  return (
    <div
      className="flint-items-panel__link-chips"
      data-openbitfun-component="items-panel"
      data-openbitfun-part="linkChips"
      data-testid="item-link-chips"
    >
      {head.map(link => {
        const icon = CHIP_ICON[link.kind] ?? LinkIcon;
        const label = link.label || link.target;
        const title = `${t(`itemsPanel.linkKind.${link.kind}`)}: ${link.target}`;
        return (
          <Tooltip key={`${link.kind}:${link.target}`} content={title}>
            <button
              type="button"
              className="flint-items-panel__link-chip"
              data-openbitfun-component="items-panel"
              data-openbitfun-part="linkChip"
              data-openbitfun-link-kind={link.kind}
              data-openbitfun-state={link.status ?? undefined}
              title={title}
              data-testid="item-link-chip"
              onClick={() => openLinkTarget(link)}
            >
              {React.createElement(icon, { size: 11 })}
              <OverflowText className="flint-items-panel__link-chip-label">{label}</OverflowText>
              {link.status && <span className="flint-items-panel__link-chip-status">{link.status}</span>}
              {isOpenerKind(link.kind) && <ArrowUpRight size={10} aria-hidden="true" />}
            </button>
          </Tooltip>
        );
      })}
      {tail.length > 0 && (
        <div className="flint-items-panel__link-chip-more" ref={popoverRef}>
          <button
            type="button"
            className="flint-items-panel__link-chip"
            data-openbitfun-component="items-panel"
            data-openbitfun-part="linkChipOverflow"
            aria-expanded={overflowOpen}
            aria-label={t('itemsPanel.linkMore', { count: tail.length })}
            data-testid="item-link-chip-more"
            onClick={() => setOverflowOpen(open => !open)}
          >
            +{tail.length}
          </button>
          {overflowOpen && (
            <div
              className="flint-items-panel__link-chip-popover"
              role="dialog"
              aria-label={t('itemsPanel.linkMore', { count: tail.length })}
              data-testid="item-link-chip-popover"
            >
              {tail.map(link => {
                const icon = CHIP_ICON[link.kind] ?? LinkIcon;
                const label = link.label || link.target;
                const title = `${t(`itemsPanel.linkKind.${link.kind}`)}: ${link.target}`;
                return (
                  <button
                    key={`${link.kind}:${link.target}`}
                    type="button"
                    className="flint-items-panel__link-row"
                    data-openbitfun-component="items-panel"
                    data-openbitfun-part="linkChip"
                    data-openbitfun-link-kind={link.kind}
                    data-openbitfun-state={link.status ?? undefined}
                    title={title}
                    onClick={() => {
                      openLinkTarget(link);
                      setOverflowOpen(false);
                    }}
                  >
                    {React.createElement(icon, { size: 11 })}
                    <OverflowText className="flint-items-panel__link-row-label">{label}</OverflowText>
                    {link.status && <span className="flint-items-panel__link-row-status">{link.status}</span>}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
