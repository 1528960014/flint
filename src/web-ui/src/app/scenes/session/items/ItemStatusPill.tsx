/**
 * Status presentation shared by the inspector list, the inbox, and the kanban.
 * `ItemStatusPill` keeps the exported `items-panel.statusPill` appearance
 * contract; the glyph is a compact shape for dense rows where a pill would
 * crowd the title.
 */

import { CircleCheck, CircleDashed, CircleX, LoaderCircle, PauseCircle, UserCheck } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import type { FlintItemStatus } from '@/core/orchestration/types';

export type ItemStatusTone = 'planned' | 'working' | 'attention' | 'waiting' | 'success' | 'neutral';

export const ITEM_STATUS_TONE: Record<FlintItemStatus, ItemStatusTone> = {
  planned: 'planned',
  in_progress: 'working',
  needs_you: 'attention',
  waiting: 'waiting',
  done: 'success',
  cancelled: 'neutral',
};

const STATUS_GLYPH = {
  planned: CircleDashed,
  in_progress: LoaderCircle,
  needs_you: UserCheck,
  waiting: PauseCircle,
  done: CircleCheck,
  cancelled: CircleX,
} satisfies Record<FlintItemStatus, typeof CircleDashed>;

export function itemAppearanceState(status: FlintItemStatus): string {
  return status === 'needs_you' ? 'needs-you' : status;
}

/** Small pill mapping a FlintItemStatus to a semantic tone. */
export function ItemStatusPill({
  status,
  onOpenMenu,
  menuOpen = false,
}: {
  status: FlintItemStatus;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  const { t } = useI18n('components');
  const className = `flint-items-panel__pill is-${ITEM_STATUS_TONE[status]}${onOpenMenu ? ' is-interactive' : ''}`;
  const label = t(`itemsPanel.status.${status}`);
  const state = itemAppearanceState(status);
  if (!onOpenMenu) {
    return (
      <span
        className={className}
        data-openbitfun-component="items-panel"
        data-openbitfun-part="statusPill"
        data-openbitfun-state={state}
        data-testid="item-status-pill"
      >
        {label}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={className}
      data-openbitfun-component="items-panel"
      data-openbitfun-part="statusPill"
      data-openbitfun-state={state}
      data-testid="item-status-pill"
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      title={t('itemsPanel.statusMenu.label')}
      onClick={onOpenMenu}
    >
      {label}
    </button>
  );
}

export function ItemStatusGlyph({ status, size = 13 }: { status: FlintItemStatus; size?: number }) {
  const Glyph = STATUS_GLYPH[status];
  return (
    <span
      className={`flint-items-panel__status-glyph is-${ITEM_STATUS_TONE[status]}`}
      data-openbitfun-component="items-panel"
      data-openbitfun-part="statusGlyph"
      data-openbitfun-state={itemAppearanceState(status)}
      aria-hidden="true"
    >
      <Glyph size={size} />
    </span>
  );
}
