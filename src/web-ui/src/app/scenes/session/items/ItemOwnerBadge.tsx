/**
 * ItemOwnerBadge — who is doing this item.
 *
 * v3 items carry an owner actor; older hosts carry only `madeBy`/`origin`.
 * The badge never invents an identity: with no actor it says "Assistant" and
 * shows no session reference. A compact variant fits list rows.
 */

import { Bot } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import {
  flintItemActorRef,
  flintItemOwner,
  flintItemSessionRef,
  type FlintItem,
} from '@/core/orchestration/types';

export interface ItemOwnerBadgeProps {
  item: FlintItem;
  compact?: boolean;
}

export function ItemOwnerBadge({ item, compact = false }: ItemOwnerBadgeProps) {
  const { t } = useI18n('components');
  const owner = flintItemOwner(item);
  const fallback = t('itemsPanel.owner.assistant');
  const name = owner?.name?.trim() || fallback;
  const kind = owner?.kind ?? 'agent';
  const reference = flintItemActorRef(owner) ?? flintItemSessionRef(item)?.slice(-8) ?? null;
  const initial = Array.from(name.trim())[0]?.toUpperCase() ?? '?';

  return (
    <span
      className={`flint-items-panel__owner${compact ? ' is-compact' : ''}`}
      data-openbitfun-component="items-panel"
      data-openbitfun-part="ownerBadge"
      data-openbitfun-actor-kind={kind}
      data-testid="item-owner-badge"
      title={reference ? `${name} · ${t('itemsPanel.owner.session', { id: reference })}` : name}
    >
      <span className="flint-items-panel__owner-avatar" aria-hidden="true">
        {owner?.name ? initial : <Bot size={11} />}
      </span>
      <span className="flint-items-panel__owner-name">{name}</span>
      {reference && !compact && (
        <span className="flint-items-panel__owner-ref" data-openbitfun-component="items-panel" data-openbitfun-part="ownerRef">
          {t('itemsPanel.owner.session', { id: reference })}
        </span>
      )}
    </span>
  );
}
