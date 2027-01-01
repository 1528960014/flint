import React, { useEffect } from 'react';
import { ChevronRight } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { summarizeAccountUsage } from './antigravityUsageApi';
import { pickActiveAntigravityAccount } from './antigravityAccountUi';
import { useAntigravityAuthStore } from './useAntigravityAuthStore';
import './AntigravityInlineAccountPill.scss';

export interface AntigravityInlineAccountPillProps {
  onOpenPool: () => void;
}

export const AntigravityInlineAccountPill: React.FC<AntigravityInlineAccountPillProps> = ({
  onOpenPool,
}) => {
  const { t } = useI18n('settings/acp-agents');
  const snapshot = useAntigravityAuthStore(state => state.snapshot);
  const initialize = useAntigravityAuthStore(state => state.initialize);

  useEffect(() => {
    initialize();
  }, [initialize]);

  if (!snapshot.backendAvailable) return null;

  const activeAccount = pickActiveAntigravityAccount(snapshot.accounts, snapshot.activeAccountId);
  const accountCount = snapshot.accounts.length;
  const activeSummary = activeAccount?.authKind === 'google_oauth'
    ? summarizeAccountUsage(activeAccount.usage)
    : null;

  const statusTone = snapshot.status === 'expired'
    ? 'danger'
    : snapshot.status === 'signed_out' || snapshot.status === 'cli_missing'
      ? 'warning'
      : activeSummary?.overallTone ?? (snapshot.status === 'signed_in' ? 'healthy' : 'muted');

  const label = activeAccount?.email?.trim()
    || activeAccount?.displayName?.trim()
    || (snapshot.status === 'signed_in'
      ? t('antigravity.systemDefaultGoogleAccount')
      : snapshot.status === 'expired'
        ? t('antigravity.status.expired')
        : t('antigravity.status.signedOut'));

  return (
    <button
      type="button"
      className="openbitfun-antigravity-inline-pill"
      data-openbitfun-component="antigravity-inline-account-pill"
      data-openbitfun-part="root"
      data-testid="antigravity-inline-pool-pill"
      onClick={onOpenPool}
      title={t('antigravity.openPoolTooltip', { defaultValue: '查看与切换 Antigravity 账号池' })}
    >
      <span
        className={`openbitfun-antigravity-inline-pill__dot openbitfun-antigravity-inline-pill__dot--${statusTone}`}
        aria-hidden="true"
      />
      <span className="openbitfun-antigravity-inline-pill__label">{label}</span>
      {accountCount > 1 && (
        <span className="openbitfun-antigravity-inline-pill__count">
          {accountCount}
        </span>
      )}
      <ChevronRight size={12} className="openbitfun-antigravity-inline-pill__arrow" aria-hidden="true" />
    </button>
  );
};
