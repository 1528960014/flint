import { useEffect, useState } from 'react';
import { Alert, Button, Select, Spinner } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { antigravityErrorKey } from './antigravityErrors';
import { AntigravitySignInPanel } from './AntigravitySignInPanel';
import { useAntigravityAuthStore } from './useAntigravityAuthStore';
import { isAntigravityAgentType } from './types';
import './AntigravityAuthRecoveryCard.scss';

export interface AntigravityAuthRecoveryCardProps {
  agentType: string | null | undefined;
  className?: string;
}

export function AntigravityAuthRecoveryCard({
  agentType,
  className,
}: AntigravityAuthRecoveryCardProps) {
  const { t } = useI18n('flow-chat');
  const enabled = isAntigravityAgentType(agentType);
  const snapshot = useAntigravityAuthStore(state => state.snapshot);
  const signIn = useAntigravityAuthStore(state => state.signIn);
  const errorCode = useAntigravityAuthStore(state => state.errorCode);
  const recoveryDismissed = useAntigravityAuthStore(state => state.recoveryDismissed);
  const switchingAccountId = useAntigravityAuthStore(state => state.switchingAccountId);
  const initialize = useAntigravityAuthStore(state => state.initialize);
  const startSignIn = useAntigravityAuthStore(state => state.startSignIn);
  const switchAccount = useAntigravityAuthStore(state => state.switchAccount);
  const dismissRecovery = useAntigravityAuthStore(state => state.dismissRecovery);

  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (enabled) initialize();
  }, [enabled, initialize]);

  const relevant =
    enabled
    && (snapshot.status === 'signed_out'
      || snapshot.status === 'expired'
      || snapshot.status === 'cli_missing');
  if (!relevant || recoveryDismissed) return null;

  const title =
    snapshot.status === 'expired'
      ? t('antigravityRecovery.expiredTitle')
      : snapshot.status === 'cli_missing'
        ? t('antigravityRecovery.cliMissingTitle')
        : t('antigravityRecovery.signedOutTitle');
  const description =
    snapshot.status === 'expired'
      ? t('antigravityRecovery.expiredDescription')
      : snapshot.status === 'cli_missing'
        ? t('antigravityRecovery.cliMissingDescription')
        : t('antigravityRecovery.signedOutDescription');

  const handleStart = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await startSignIn({
        intent: snapshot.accounts.length > 0 ? 'add_account' : 'sign_in',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={[
        'openbitfun-antigravity-recovery',
        className ?? '',
      ].filter(Boolean).join(' ')}
      data-openbitfun-component="antigravity-auth-recovery"
      data-openbitfun-part="root"
      data-status={snapshot.status}
      role="status"
    >
      <div className="openbitfun-antigravity-recovery__copy">
        <span className="openbitfun-antigravity-recovery__title">{title}</span>
        <span className="openbitfun-antigravity-recovery__description">{description}</span>
      </div>

      {!signIn && (
        <div className="openbitfun-antigravity-recovery__actions">
          {snapshot.status !== 'cli_missing' && (
            <Button variant="primary" size="sm" loading={busy} onClick={() => void handleStart()}>
              {t('antigravityRecovery.signIn')}
            </Button>
          )}
          {snapshot.accounts.length > 0 && (
            <Select
              size="sm"
              variant="pill"
              width="content"
              placeholder={t('antigravityRecovery.switchAccount')}
              aria-label={t('antigravityRecovery.switchAccount')}
              disabled={Boolean(switchingAccountId)}
              options={snapshot.accounts.map(account => ({
                value: account.id,
                label: account.displayName || account.email || t('antigravityRecovery.accountFallback'),
              }))}
              onValueChange={value => {
                void switchAccount(String(value));
              }}
            />
          )}
          {switchingAccountId && <Spinner size="xs" />}
          <Button variant="quiet" size="xs" onClick={dismissRecovery}>
            {t('antigravityRecovery.dismiss')}
          </Button>
        </div>
      )}

      {signIn && (
        <AntigravitySignInPanel compact className="openbitfun-antigravity-recovery__flow" />
      )}

      {errorCode && !signIn && (
        <Alert
          tone="error"
          message={t(antigravityErrorKey(errorCode))}
          className="openbitfun-antigravity-recovery__alert"
        />
      )}
    </div>
  );
}
