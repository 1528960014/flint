import type { ReactNode } from 'react';
import type { SubscriptionProvider } from '@/infrastructure/config/types';
import styles from './SubscriptionQuotaPanel.module.scss';

interface Props {
  provider: SubscriptionProvider;
  accountId?: string;
  identity: string;
  active: boolean;
  supported: boolean;
  refreshVersion?: number;
  compact?: boolean;
  inline?: boolean;
  modelId?: string;
  accountLabel?: ReactNode;
  headerLeading?: ReactNode;
  headerActions?: ReactNode;
  /** Place the plan beside the account while keeping one account-scoped observation. */
  renderInline?: (parts: { plan: ReactNode; quota: ReactNode; loading: boolean }) => ReactNode;
}

export function SubscriptionQuotaPanel({ accountLabel, headerLeading, headerActions, renderInline }: Props) {
  // 5-hour / 7-day subscription rate-limit probing and display are intentionally disabled.
  if (renderInline) {
    return renderInline({ plan: null, quota: null, loading: false });
  }
  if (accountLabel || headerLeading || headerActions) {
    return (
      <div className={styles.header} data-openbitfun-component="model-settings" data-openbitfun-part="quotaHeader">
        {headerLeading}
        <div className={styles.title}>
          {accountLabel ? <span className={styles.accountLabel}>{accountLabel}</span> : null}
        </div>
        {headerActions ? <div className={styles.actions}>{headerActions}</div> : null}
      </div>
    );
  }
  return null;
}
