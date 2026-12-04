import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { Alert, Button, Input, Spinner } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import { antigravityErrorKey } from './antigravityErrors';
import { useAntigravityAuthStore } from './useAntigravityAuthStore';
import { isSettledSignInPhase } from './types';
import './AntigravitySignInPanel.scss';

export interface AntigravitySignInPanelProps {
  compact?: boolean;
  className?: string;
}

export function AntigravitySignInPanel({
  compact = false,
  className,
}: AntigravitySignInPanelProps) {
  const { t } = useI18n('settings/acp-agents');
  const snapshot = useAntigravityAuthStore(state => state.snapshot);
  const signIn = useAntigravityAuthStore(state => state.signIn);
  const errorCode = useAntigravityAuthStore(state => state.errorCode);
  const startSignIn = useAntigravityAuthStore(state => state.startSignIn);
  const completeSignIn = useAntigravityAuthStore(state => state.completeSignIn);
  const cancelSignIn = useAntigravityAuthStore(state => state.cancelSignIn);
  const dismissSignIn = useAntigravityAuthStore(state => state.dismissSignIn);

  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [openError, setOpenError] = useState(false);
  const openedUrlRef = useRef<string | null>(null);
  const verificationUrl = signIn?.verificationUrl ?? null;

  useEffect(() => {
    if (!verificationUrl || openedUrlRef.current === verificationUrl) return;
    openedUrlRef.current = verificationUrl;
    setOpenError(false);
    void systemAPI.openExternal(verificationUrl).catch(() => {
      setOpenError(true);
    });
  }, [verificationUrl]);

  const handleStart = async () => {
    if (busy) return;
    setBusy(true);
    setCode('');
    try {
      await startSignIn({
        intent: snapshot.accounts.length > 0 || snapshot.status === 'signed_in'
          ? 'add_account'
          : 'sign_in',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleComplete = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    try {
      const accepted = await completeSignIn(code);
      if (accepted) setCode('');
    } finally {
      setBusy(false);
    }
  };

  const errorAlert = errorCode ? (
    <Alert
      tone="error"
      message={t(antigravityErrorKey(errorCode))}
      className="openbitfun-antigravity-sign-in__alert"
    />
  ) : null;

  if (!signIn) {
    const disabled = !snapshot.backendAvailable || snapshot.status === 'cli_missing';
    return (
      <div
        className={[
          'openbitfun-antigravity-sign-in',
          compact ? 'openbitfun-antigravity-sign-in--compact' : '',
          className ?? '',
        ].filter(Boolean).join(' ')}
      >
        {errorAlert}
        <div className="openbitfun-antigravity-sign-in__start">
          <Button
            variant="primary"
            size={compact ? 'sm' : 'md'}
            loading={busy}
            disabled={disabled}
            onClick={() => void handleStart()}
          >
            {snapshot.status === 'signed_in'
              ? t('antigravity.signIn.addAccount')
              : t('antigravity.signIn.signInWithGoogle')}
          </Button>
          {snapshot.status === 'cli_missing' && (
            <span className="openbitfun-antigravity-sign-in__hint">
              {t('antigravity.signIn.installCliHint')}
            </span>
          )}
        </div>
      </div>
    );
  }

  const phase = signIn.phase;
  const flowError = signIn.error
    ? t(antigravityErrorKey(signIn.error))
    : null;

  return (
    <div
      className={[
        'openbitfun-antigravity-sign-in',
        compact ? 'openbitfun-antigravity-sign-in--compact' : '',
        className ?? '',
      ].filter(Boolean).join(' ')}
      data-openbitfun-component="antigravity-sign-in"
      data-openbitfun-part="root"
      data-phase={phase}
    >
      {(phase === 'starting' || phase === 'waiting' || phase === 'verifying') && (
        <div className="openbitfun-antigravity-sign-in__heading">
          <Spinner size="sm" />
          <span className="openbitfun-antigravity-sign-in__title">
            {phase === 'starting'
              ? t('antigravity.signIn.starting')
              : phase === 'waiting'
                ? t('antigravity.signIn.waiting')
                : t('antigravity.signIn.verifying')}
          </span>
        </div>
      )}

      {phase === 'waiting' && (
        <>
          <p className="openbitfun-antigravity-sign-in__description">
            {t('antigravity.signIn.waitingDescription')}
          </p>
          {verificationUrl && (
            <div className="openbitfun-antigravity-sign-in__browser">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setOpenError(false);
                  void systemAPI.openExternal(verificationUrl).catch(() => setOpenError(true));
                }}
              >
                <ExternalLink size={13} aria-hidden />
                <span>{t('antigravity.signIn.openBrowser')}</span>
              </Button>
              <Button
                variant="quiet"
                size="sm"
                onClick={() => {
                  void navigator.clipboard.writeText(verificationUrl).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  });
                }}
              >
                {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                <span>{copied ? '已复制链接' : '复制授权链接'}</span>
              </Button>
            </div>
          )}
          {openError && (
            <Alert
              tone="warning"
              message={t('antigravity.signIn.openBrowserFailed')}
              description={t('antigravity.signIn.openBrowserFailedHint')}
            />
          )}
          <form className="openbitfun-antigravity-sign-in__code-form" onSubmit={event => void handleComplete(event)}>
            <Input
              value={code}
              onValueChange={setCode}
              placeholder={t('antigravity.signIn.codePlaceholder')}
              aria-label={t('antigravity.signIn.codeLabel')}
              autoComplete="one-time-code"
              spellCheck={false}
              disabled={busy}
            />
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={busy}
              disabled={!code.trim()}
            >
              {t('antigravity.signIn.verify')}
            </Button>
          </form>
          <div className="openbitfun-antigravity-sign-in__footer">
            <Button variant="quiet" size="xs" onClick={() => void cancelSignIn()}>
              {t('antigravity.signIn.cancel')}
            </Button>
          </div>
        </>
      )}

      {phase === 'verifying' && (
        <>
          <p className="openbitfun-antigravity-sign-in__description">
            {t('antigravity.signIn.verifyingDescription')}
          </p>
          <Button variant="quiet" size="xs" onClick={() => void cancelSignIn()}>
            {t('antigravity.signIn.cancel')}
          </Button>
        </>
      )}

      {phase === 'signed_in' && (
        <Alert
          tone="success"
          message={t('antigravity.signIn.complete')}
          description={t('antigravity.signIn.completeDescription')}
        />
      )}

      {isSettledSignInPhase(phase) && phase !== 'signed_in' && (
        <Alert
          tone={phase === 'cancelled' ? 'warning' : 'error'}
          message={
            phase === 'cancelled'
              ? t('antigravity.signIn.cancelled')
              : phase === 'expired'
                ? t('antigravity.signIn.expired')
                : t('antigravity.signIn.failed')
          }
          description={flowError ?? t('antigravity.signIn.failedDescription')}
        />
      )}

      {isSettledSignInPhase(phase) && (
        <div className="openbitfun-antigravity-sign-in__footer">
          {phase !== 'signed_in' && (
            <Button
              variant="secondary"
              size="sm"
              loading={busy}
              onClick={() => void handleStart()}
            >
              {t('antigravity.signIn.retry')}
            </Button>
          )}
          <Button variant="quiet" size="xs" onClick={dismissSignIn}>
            {t('antigravity.signIn.dismiss')}
          </Button>
        </div>
      )}

      {!signIn.error && errorAlert}
    </div>
  );
}
