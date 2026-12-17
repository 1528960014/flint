import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, RefreshCw } from 'lucide-react';
import {
  Alert,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogHeading,
  DialogTitle,
  Input,
  Spinner,
} from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import { notificationService } from '@/shared/notification-system';
import { antigravityErrorKey } from './antigravityErrors';
import { useAntigravityAuthStore } from './useAntigravityAuthStore';
import { isSettledSignInPhase, type AntigravitySignInIntent } from './types';
import './AntigravityLoginModal.scss';

export interface AntigravityLoginModalProps {
  open: boolean;
  intent?: AntigravitySignInIntent;
  onClose: () => void;
  onSuccess?: () => void;
}

export const AntigravityLoginModal: React.FC<AntigravityLoginModalProps> = ({
  open,
  intent,
  onClose,
  onSuccess,
}) => {
  const { t } = useI18n('flow-chat');
  const { t: tAcp } = useI18n('settings/acp-agents');

  const snapshot = useAntigravityAuthStore(state => state.snapshot);
  const signIn = useAntigravityAuthStore(state => state.signIn);
  const errorCode = useAntigravityAuthStore(state => state.errorCode);
  const startSignIn = useAntigravityAuthStore(state => state.startSignIn);
  const completeSignIn = useAntigravityAuthStore(state => state.completeSignIn);
  const cancelSignIn = useAntigravityAuthStore(state => state.cancelSignIn);
  const dismissSignIn = useAntigravityAuthStore(state => state.dismissSignIn);
  const refresh = useAntigravityAuthStore(state => state.refresh);

  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [openBrowserFailed, setOpenBrowserFailed] = useState(false);

  const openedUrlRef = useRef<string | null>(null);
  const startedForOpenRef = useRef(false);
  const handledSuccessRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resolvedIntent: AntigravitySignInIntent =
    intent ?? (snapshot.status === 'signed_in' || snapshot.accounts.length > 0 ? 'add_account' : 'sign_in');
  const verificationUrl = signIn?.verificationUrl ?? null;
  const phase = signIn?.phase ?? 'starting';

  const triggerStart = useCallback(async () => {
    openedUrlRef.current = null;
    handledSuccessRef.current = false;
    setCode('');
    setCopied(false);
    setOpenBrowserFailed(false);
    await startSignIn({ intent: resolvedIntent });
  }, [resolvedIntent, startSignIn]);

  useEffect(() => {
    if (!open) {
      startedForOpenRef.current = false;
      handledSuccessRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      return;
    }

    if (!startedForOpenRef.current) {
      startedForOpenRef.current = true;
      void triggerStart();
    }
  }, [open, triggerStart]);

  useEffect(() => {
    if (!open || !verificationUrl || openedUrlRef.current === verificationUrl) return;
    openedUrlRef.current = verificationUrl;
    setOpenBrowserFailed(false);
    void systemAPI.openExternal(verificationUrl).catch(() => {
      setOpenBrowserFailed(true);
    });
  }, [open, verificationUrl]);

  useEffect(() => {
    if (!open || phase !== 'signed_in' || handledSuccessRef.current) return;
    handledSuccessRef.current = true;
    void refresh({ force: true }).finally(() => {
      dismissSignIn();
      notificationService.success(
        t('antigravityChip.loginSuccess', { defaultValue: 'Antigravity 账号已登录并切换生效' }),
      );
      onSuccess?.();
      onClose();
    });
  }, [dismissSignIn, onClose, onSuccess, open, phase, refresh, t]);

  const handleClose = useCallback(() => {
    if (submitting) return;
    const currentFlow = useAntigravityAuthStore.getState().signIn;
    if (currentFlow && !isSettledSignInPhase(currentFlow.phase)) {
      void cancelSignIn();
    } else {
      dismissSignIn();
    }
    onClose();
  }, [cancelSignIn, dismissSignIn, onClose, submitting]);

  const handleCopyUrl = useCallback(async () => {
    if (!verificationUrl) return;
    try {
      await navigator.clipboard.writeText(verificationUrl);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      notificationService.error(t('antigravityChip.copyFailed', { defaultValue: '复制链接失败，请手动打开浏览器' }));
    }
  }, [t, verificationUrl]);

  const handleOpenBrowser = useCallback(() => {
    if (!verificationUrl) return;
    setOpenBrowserFailed(false);
    void systemAPI.openExternal(verificationUrl).catch(() => {
      setOpenBrowserFailed(true);
    });
  }, [verificationUrl]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = code.trim();
    if (!trimmed || submitting || phase !== 'waiting') return;
    setSubmitting(true);
    try {
      const accepted = await completeSignIn(trimmed);
      if (accepted) {
        setCode('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const flowError = signIn?.error ? tAcp(antigravityErrorKey(signIn.error)) : null;
  const topError = errorCode ? tAcp(antigravityErrorKey(errorCode)) : null;
  const activeError = flowError || topError;
  const isRetryableError = phase === 'failed' || phase === 'expired' || phase === 'cancelled';

  return (
    <Dialog
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen) handleClose();
      }}
      size="sm"
      className="openbitfun-antigravity-login-modal"
    >
      <DialogHeader>
        <DialogHeading>
          <DialogTitle>
            {resolvedIntent === 'add_account'
              ? t('antigravityChip.addAccountTitle', { defaultValue: '添加 Antigravity 账号' })
              : t('antigravityChip.signInTitle', { defaultValue: '登录 Antigravity 账号' })}
          </DialogTitle>
          <DialogDescription>
            {t('antigravityChip.loginDescription', {
              defaultValue: '完全独立于本机 Antigravity 客户端，每个账号单独隔离保存；若添加其他 Google 账号，建议复制链接在无痕窗口或切换账号后授权。',
            })}
          </DialogDescription>
        </DialogHeading>
        <DialogClose />
      </DialogHeader>

      <DialogBody>
        <div
          data-openbitfun-component="antigravity-login-modal"
          data-openbitfun-part="root"
        >
          <div
            className="openbitfun-antigravity-login-modal__body"
            data-openbitfun-component="antigravity-login-modal"
            data-openbitfun-part="body"
          >
        {phase === 'starting' && (
          <div className="openbitfun-antigravity-login-modal__status-box" data-openbitfun-component="antigravity-login-modal" data-openbitfun-part="status">
            <Spinner size="sm" />
            <span>{t('antigravityChip.startingLogin', { defaultValue: '正在生成 Google 授权链接…' })}</span>
          </div>
        )}

        {phase === 'verifying' && (
          <div className="openbitfun-antigravity-login-modal__status-box" data-openbitfun-component="antigravity-login-modal" data-openbitfun-part="status">
            <Spinner size="sm" />
            <span>{t('antigravityChip.verifyingCode', { defaultValue: '正在校验授权码并保存账号…' })}</span>
          </div>
        )}

        {phase === 'waiting' && (
          <form
            id="antigravity-login-modal-form"
            className="openbitfun-antigravity-login-modal__form"
            data-openbitfun-component="antigravity-login-modal"
            data-openbitfun-part="form"
            onSubmit={event => void handleSubmit(event)}
          >
            <div className="openbitfun-antigravity-login-modal__step-card">
              <div className="openbitfun-antigravity-login-modal__step-title">
                {t('antigravityChip.step1Title', { defaultValue: '1. 在浏览器完成 Google 授权' })}
              </div>
              <div className="openbitfun-antigravity-login-modal__step-actions">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={!verificationUrl}
                  onClick={handleOpenBrowser}
                >
                  <ExternalLink size={13} aria-hidden />
                  <span>{t('antigravityChip.openBrowser', { defaultValue: '打开浏览器' })}</span>
                </Button>
                <Button
                  type="button"
                  variant="quiet"
                  size="sm"
                  disabled={!verificationUrl}
                  onClick={() => void handleCopyUrl()}
                >
                  {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                  <span>
                    {copied
                      ? t('antigravityChip.copied', { defaultValue: '已复制链接' })
                      : t('antigravityChip.copyLink', { defaultValue: '复制授权链接' })}
                  </span>
                </Button>
              </div>
              {openBrowserFailed && (
                <p className="openbitfun-antigravity-login-modal__hint">
                  {t('antigravityChip.openBrowserHint', {
                    defaultValue: '未能自动拉起浏览器，请点击「复制授权链接」后手动粘贴到浏览器打开。',
                  })}
                </p>
              )}
            </div>

            <div className="openbitfun-antigravity-login-modal__step-field">
              <label
                className="openbitfun-antigravity-login-modal__step-title"
                htmlFor="antigravity-auth-code-input"
              >
                {t('antigravityChip.step2Title', { defaultValue: '2. 粘贴回调页显示的授权码' })}
              </label>
              <Input
                id="antigravity-auth-code-input"
                size="sm"
                value={code}
                onValueChange={setCode}
                placeholder={t('antigravityChip.codePlaceholder', { defaultValue: '粘贴授权码（Authorization code）' })}
                autoComplete="one-time-code"
                spellCheck={false}
                disabled={submitting}
              />
            </div>
          </form>
        )}

        {activeError && (
          <Alert
            tone="error"
            message={activeError}
            className="openbitfun-antigravity-login-modal__alert"
          />
        )}
          </div>
        </div>
      </DialogBody>

      <DialogFooter>
        <Button
          type="button"
          variant="quiet"
          size="sm"
          disabled={submitting}
          onClick={handleClose}
        >
          {t('antigravityChip.cancel', { defaultValue: '取消' })}
        </Button>

        {isRetryableError ? (
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => void triggerStart()}
          >
            <RefreshCw size={13} aria-hidden />
            <span>{t('antigravityChip.retry', { defaultValue: '重新开始' })}</span>
          </Button>
        ) : (
          <Button
            type="submit"
            form="antigravity-login-modal-form"
            variant="primary"
            size="sm"
            loading={submitting || phase === 'verifying'}
            disabled={phase !== 'waiting' || !code.trim()}
          >
            {t('antigravityChip.verifyAndSignIn', { defaultValue: '验证并登录' })}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
};

export default AntigravityLoginModal;
