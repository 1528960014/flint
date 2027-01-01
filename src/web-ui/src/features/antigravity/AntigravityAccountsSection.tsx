import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  UserPlus,
} from 'lucide-react';
import {
  Alert,
  Button,
  IconButton,
  Input,
  Spinner,
  StatusPill,
  Tooltip,
} from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { antigravityErrorKey } from './antigravityErrors';
import {
  clampQuotaPercent,
  formatWindowQuotaValue,
  pickActiveAntigravityAccount,
  resolveAccountAvatarTone,
  resolveAccountInitial,
  resolveMetricResetHint,
  resolveWindowQuotaTone,
} from './antigravityAccountUi';
import {
  formatUsageStatusNotice,
  summarizeAccountUsage,
} from './antigravityUsageApi';
import { AntigravitySignInPanel } from './AntigravitySignInPanel';
import { useAntigravityAuthStore } from './useAntigravityAuthStore';
import type { AntigravityAccountRecord, AntigravityAuthKind, AntigravityAuthStatus } from './types';
import './AntigravityAccountsSection.scss';

type PillTone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger';

function isGenericAccountLabel(
  value: string | null | undefined,
  t: (key: string) => string,
): boolean {
  if (!value) return true;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  return normalized === 'antigravity account'
    || normalized === 'antigravity'
    || normalized === t('antigravity.accountFallback').trim().toLowerCase()
    || normalized === t('antigravity.legacyPlaceholder').trim().toLowerCase();
}

function resolveAccountPrimaryLabel(
  account: AntigravityAccountRecord,
  t: (key: string) => string,
): string {
  if (account.email?.trim()) return account.email.trim();
  if (account.displayName?.trim() && !isGenericAccountLabel(account.displayName, t)) {
    return account.displayName.trim();
  }
  if (account.authKind === 'api_key') return t('antigravity.authKind.apiKey');
  if (account.authKind === 'vertex') return t('antigravity.authKind.vertex');
  return t('antigravity.systemDefaultGoogleAccount');
}

function statusPresentation(
  status: AntigravityAuthStatus,
  t: (key: string) => string,
): { tone: PillTone; label: string } {
  switch (status) {
    case 'signed_in':
      return { tone: 'success', label: t('antigravity.status.signedIn') };
    case 'signed_out':
      return { tone: 'warning', label: t('antigravity.status.signedOut') };
    case 'expired':
      return { tone: 'danger', label: t('antigravity.status.expired') };
    case 'cli_missing':
      return { tone: 'warning', label: t('antigravity.status.cliMissing') };
    case 'checking':
      return { tone: 'neutral', label: t('antigravity.status.checking') };
    default:
      return { tone: 'neutral', label: t('antigravity.status.unavailable') };
  }
}

export function AntigravityAccountsSection() {
  const { t, formatDate } = useI18n('settings/acp-agents');
  const snapshot = useAntigravityAuthStore(state => state.snapshot);
  const signIn = useAntigravityAuthStore(state => state.signIn);
  const errorCode = useAntigravityAuthStore(state => state.errorCode);
  const refreshing = useAntigravityAuthStore(state => state.refreshing);
  const refreshingUsageAccountId = useAntigravityAuthStore(state => state.refreshingUsageAccountId);
  const switchingAccountId = useAntigravityAuthStore(state => state.switchingAccountId);
  const pendingAccountId = useAntigravityAuthStore(state => state.pendingAccountId);
  const initialize = useAntigravityAuthStore(state => state.initialize);
  const refresh = useAntigravityAuthStore(state => state.refresh);
  const refreshAccountUsage = useAntigravityAuthStore(state => state.refreshAccountUsage);
  const retry = useAntigravityAuthStore(state => state.retry);
  const startSignIn = useAntigravityAuthStore(state => state.startSignIn);
  const switchAccount = useAntigravityAuthStore(state => state.switchAccount);
  const removeAccount = useAntigravityAuthStore(state => state.removeAccount);
  const submitApiKey = useAntigravityAuthStore(state => state.setApiKey);

  const [pickedMethod, setPickedMethod] = useState<AntigravityAuthKind | null>(null);
  const [startingSignIn, setStartingSignIn] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [geminiDir, setGeminiDir] = useState('');
  const [savingApiKey, setSavingApiKey] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  useEffect(() => {
    initialize();
  }, [initialize]);

  // Older hosts describe the active method only on the selected account row.
  const activeAuthKind = snapshot.authKind === undefined
    ? snapshot.accounts.find(account => account.id === snapshot.activeAccountId || account.active)?.authKind
    : snapshot.authKind;
  const selectedMethod = pickedMethod ?? activeAuthKind ?? 'google_oauth';

  const googleAccounts = useMemo(
    () => snapshot.accounts.filter(account => account.authKind === 'google_oauth'),
    [snapshot.accounts],
  );
  const apiKeyAccounts = useMemo(
    () => snapshot.accounts.filter(account => account.authKind === 'api_key'),
    [snapshot.accounts],
  );
  const vertexAccounts = useMemo(
    () => snapshot.accounts.filter(account => account.authKind === 'vertex'),
    [snapshot.accounts],
  );
  const adcAvailable = snapshot.adcAvailable ?? vertexAccounts.length > 0;
  const nativeGoogleSignedIn = snapshot.status === 'signed_in'
    && (activeAuthKind === 'google_oauth' || activeAuthKind === undefined);
  const hasGoogleAccount = googleAccounts.length > 0 || nativeGoogleSignedIn;
  const activeAccount = useMemo(
    () => pickActiveAntigravityAccount(snapshot.accounts, snapshot.activeAccountId),
    [snapshot.accounts, snapshot.activeAccountId],
  );

  const methodTabs = useMemo(() => [
    {
      value: 'google_oauth' as const,
      label: t('antigravity.authKind.google'),
      count: googleAccounts.length > 0 ? googleAccounts.length : null,
      ready: hasGoogleAccount,
      activeKind: activeAuthKind === 'google_oauth' || (activeAuthKind === undefined && nativeGoogleSignedIn),
    },
    {
      value: 'api_key' as const,
      label: t('antigravity.authKind.apiKey'),
      count: apiKeyAccounts.length > 0 ? apiKeyAccounts.length : null,
      ready: apiKeyAccounts.length > 0,
      activeKind: activeAuthKind === 'api_key',
    },
    {
      value: 'vertex' as const,
      label: t('antigravity.authKind.vertex'),
      count: null,
      ready: adcAvailable,
      activeKind: activeAuthKind === 'vertex',
    },
  ], [
    activeAuthKind,
    adcAvailable,
    apiKeyAccounts.length,
    googleAccounts.length,
    hasGoogleAccount,
    nativeGoogleSignedIn,
    t,
  ]);

  const status = statusPresentation(snapshot.status, t);
  const unavailable = snapshot.status === 'unavailable';
  const cliMissing = snapshot.status === 'cli_missing';
  const busy = refreshing || Boolean(switchingAccountId) || Boolean(pendingAccountId);

  const headerSubtitle = useMemo(() => {
    if (activeAccount && snapshot.accounts.length > 0) {
      return t('antigravity.poolSummary', {
        count: snapshot.accounts.length,
        active: resolveAccountPrimaryLabel(activeAccount, t),
        defaultValue: `共 ${snapshot.accounts.length} 个账号 · 当前使用 ${resolveAccountPrimaryLabel(activeAccount, t)}`,
      });
    }
    return t('antigravity.poolSummaryEmpty', {
      defaultValue: '独立隔离账号池，支持多 Google 账号无缝切换与配额监控。',
    });
  }, [activeAccount, snapshot.accounts.length, t]);

  const handleMethodChange = (next: AntigravityAuthKind) => {
    setPickedMethod(next);
    setConfirmRemoveId(null);
  };

  const handleStartGoogleSignIn = async () => {
    if (startingSignIn || unavailable || cliMissing) return;
    setStartingSignIn(true);
    try {
      await startSignIn({ intent: hasGoogleAccount ? 'add_account' : 'sign_in' });
    } finally {
      setStartingSignIn(false);
    }
  };

  const handleSetApiKey = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!apiKey.trim() || savingApiKey) return;
    setSavingApiKey(true);
    try {
      const saved = await submitApiKey(apiKey, geminiDir);
      if (saved) {
        setApiKey('');
        setGeminiDir('');
      }
    } finally {
      setSavingApiKey(false);
    }
  };

  const renderQuotaTrack = (
    windowLabel: string,
    remaining: number | null,
    resetPassed: boolean,
  ) => {
    const valueText = formatWindowQuotaValue(remaining, resetPassed);
    if (!valueText) return null;
    const percent = clampQuotaPercent(remaining);
    const tone = resolveWindowQuotaTone(remaining, resetPassed);
    return (
      <div className="openbitfun-antigravity-accounts__track-row">
        <span className="openbitfun-antigravity-accounts__track-window">{windowLabel}</span>
        <div
          className="openbitfun-antigravity-accounts__track-bar"
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`${windowLabel} ${valueText}`}
        >
          <span
            className={`openbitfun-antigravity-accounts__track-fill openbitfun-antigravity-accounts__track-fill--${tone}`}
            style={{ transform: `scaleX(${percent / 100})` }}
          />
        </div>
        <span className={`openbitfun-antigravity-accounts__track-val openbitfun-antigravity-accounts__track-val--${tone}`}>
          {valueText}
        </span>
      </div>
    );
  };

  const renderAccountRow = (account: AntigravityAccountRecord) => {
    const primary = resolveAccountPrimaryLabel(account, t);
    const displayNameDetail = account.displayName?.trim()
      && account.displayName.trim() !== primary
      && !isGenericAccountLabel(account.displayName, t)
      ? account.displayName.trim()
      : null;
    const isActive = account.id === snapshot.activeAccountId || account.active;
    const isSwitching = switchingAccountId === account.id;
    const isPending = pendingAccountId === account.id;
    const isRefreshingUsage = refreshingUsageAccountId === account.id;
    const canProbeUsage = account.authKind === 'google_oauth';
    const usageSummary = canProbeUsage ? summarizeAccountUsage(account.usage) : null;
    const lastVerifiedAt = account.lastVerifiedAt ? Date.parse(account.lastVerifiedAt) : NaN;
    const lastVerified = Number.isNaN(lastVerifiedAt)
      ? null
      : formatDate(new Date(lastVerifiedAt), {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
        });
    const detailText = [
      displayNameDetail,
      lastVerified ? t('antigravity.lastVerified', { date: lastVerified }) : null,
    ].filter(Boolean).join(' · ');

    const avatarInitial = resolveAccountInitial(primary);
    const avatarTone = resolveAccountAvatarTone(account.email || account.id);
    const hasUsageMetrics = Boolean(
      usageSummary && usageSummary.status === 'ok' && usageSummary.metrics.length > 0,
    );

    return (
      <div
        key={account.id}
        className="openbitfun-antigravity-accounts__row"
        role="listitem"
        data-active={isActive ? 'true' : 'false'}
        data-testid={`antigravity-account-row-${account.id}`}
      >
        <div className="openbitfun-antigravity-accounts__row-header">
          <div className="openbitfun-antigravity-accounts__row-lead">
            <span
              className={`openbitfun-antigravity-accounts__avatar openbitfun-antigravity-accounts__avatar--${avatarTone}`}
              aria-hidden="true"
            >
              {account.authKind === 'api_key' ? (
                <KeyRound size={13} />
              ) : account.authKind === 'vertex' ? (
                <Terminal size={13} />
              ) : (
                avatarInitial
              )}
            </span>

            <div className="openbitfun-antigravity-accounts__identity">
              <div className="openbitfun-antigravity-accounts__primary-line">
                <span className="openbitfun-antigravity-accounts__name" title={primary}>
                  {primary}
                </span>
                {isActive && (
                  <StatusPill tone="success">{t('antigravity.active')}</StatusPill>
                )}
              </div>
              {detailText && (
                <span className="openbitfun-antigravity-accounts__meta">{detailText}</span>
              )}
            </div>
          </div>

          <div className="openbitfun-antigravity-accounts__actions">
            {canProbeUsage && (
              <Tooltip content={t('antigravity.probeUsageTooltip', { defaultValue: '仅查询该账号当前配额（按需单查，不批量请求）' })}>
                <IconButton
                  variant="quiet"
                  size="xs"
                  aria-label="查询该账号配额"
                  disabled={busy || Boolean(refreshingUsageAccountId)}
                  icon={isRefreshingUsage
                    ? <Loader2 size={13} className="openbitfun-antigravity-accounts__spin" aria-hidden="true" />
                    : <RefreshCw size={13} aria-hidden="true" />}
                  onClick={() => void refreshAccountUsage?.(account.id, { force: true })}
                />
              </Tooltip>
            )}
            {isSwitching && <Spinner size="xs" />}
            {!isActive && (
              <>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void switchAccount(account.id)}
                >
                  {t('antigravity.switch')}
                </Button>
                {confirmRemoveId === account.id ? (
                  <div className="openbitfun-antigravity-accounts__confirm-group">
                    <Button
                      variant="secondary"
                      tone="danger"
                      size="xs"
                      loading={isPending}
                      onClick={() => {
                        void removeAccount(account.id).then(removed => {
                          if (removed) setConfirmRemoveId(null);
                        });
                      }}
                    >
                      {t('antigravity.confirmRemove')}
                    </Button>
                    <Button
                      variant="quiet"
                      size="xs"
                      disabled={isPending}
                      onClick={() => setConfirmRemoveId(null)}
                    >
                      {t('antigravity.cancel')}
                    </Button>
                  </div>
                ) : (
                  <Button
                    variant="quiet"
                    size="xs"
                    disabled={busy}
                    className="openbitfun-antigravity-accounts__remove-btn"
                    leadingIcon={<Trash2 size={12} aria-hidden="true" />}
                    onClick={() => setConfirmRemoveId(account.id)}
                  >
                    {t('antigravity.remove')}
                  </Button>
                )}
              </>
            )}
          </div>
        </div>

        {canProbeUsage && (
          <div className="openbitfun-antigravity-accounts__quota-panel">
            {hasUsageMetrics && usageSummary ? (
              <>
                <div className="openbitfun-antigravity-accounts__quota-grid">
                  {usageSummary.metrics.map(metric => {
                    const resetHint = resolveMetricResetHint(metric);
                    return (
                      <div
                        key={metric.shortLabel}
                        className="openbitfun-antigravity-accounts__quota-card"
                        data-tone={metric.tone}
                      >
                        <div className="openbitfun-antigravity-accounts__quota-card-head">
                          <span className="openbitfun-antigravity-accounts__quota-group">
                            {metric.shortLabel}
                          </span>
                          {resetHint && (
                            <span className="openbitfun-antigravity-accounts__quota-reset">
                              <Clock size={10} aria-hidden="true" />
                              <span>{resetHint}</span>
                            </span>
                          )}
                        </div>
                        <div className="openbitfun-antigravity-accounts__quota-tracks">
                          {renderQuotaTrack('5h', metric.fiveHourRemaining, metric.fiveHourResetPassed)}
                          {renderQuotaTrack('7d', metric.weeklyRemaining, metric.weeklyResetPassed)}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {usageSummary.staleLabel && (
                  <div className="openbitfun-antigravity-accounts__quota-foot">
                    <span className="openbitfun-antigravity-accounts__meta">
                      {t('antigravity.usageUpdatedAt', {
                        age: usageSummary.staleLabel,
                        defaultValue: `${usageSummary.staleLabel}更新`,
                      })}
                    </span>
                  </div>
                )}
              </>
            ) : (() => {
              const notice = formatUsageStatusNotice(usageSummary, 'detailed');
              return (
                <div
                  className={`openbitfun-antigravity-accounts__quota-notice openbitfun-antigravity-accounts__quota-notice--${notice.tone}`}
                  title={notice.title}
                >
                  <span className="openbitfun-antigravity-accounts__quota-notice-text">
                    {notice.text}
                  </span>
                  {notice.tone !== 'danger' && (
                    <button
                      type="button"
                      className="openbitfun-antigravity-accounts__quota-probe-link"
                      disabled={busy || Boolean(refreshingUsageAccountId)}
                      onClick={() => void refreshAccountUsage?.(account.id, { force: true })}
                    >
                      {isRefreshingUsage
                        ? <Loader2 size={11} className="openbitfun-antigravity-accounts__spin" aria-hidden="true" />
                        : <RefreshCw size={11} aria-hidden="true" />}
                      <span>{t('antigravity.probeUsageNow', { defaultValue: '立即查额度' })}</span>
                    </button>
                  )}
                </div>
              );
            })()}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="openbitfun-antigravity-accounts"
      data-openbitfun-component="antigravity-accounts"
      data-openbitfun-part="root"
    >
      <div
        className="openbitfun-antigravity-accounts__card"
        data-testid="antigravity-unified-card"
      >
        {/* Pool header: identity + live status + primary CTA */}
        <div className="openbitfun-antigravity-accounts__header">
          <div className="openbitfun-antigravity-accounts__header-main">
            <div className="openbitfun-antigravity-accounts__title-row">
              <span className="openbitfun-antigravity-accounts__brand-badge" aria-hidden="true">
                <Sparkles size={14} />
              </span>
              <h3 className="openbitfun-antigravity-accounts__title">
                {t('antigravity.title')}
              </h3>
              <StatusPill tone={status.tone}>{status.label}</StatusPill>
              {snapshot.cliVersion && (
                <span className="openbitfun-antigravity-accounts__version-pill">
                  {t('antigravity.cliVersion', { version: snapshot.cliVersion })}
                </span>
              )}
            </div>
            <p className="openbitfun-antigravity-accounts__subtitle">
              {headerSubtitle}
            </p>
          </div>

          <div className="openbitfun-antigravity-accounts__header-actions">
            {!unavailable && selectedMethod === 'google_oauth' && !signIn && (
              <Button
                variant={hasGoogleAccount ? 'secondary' : 'primary'}
                size="sm"
                loading={startingSignIn}
                disabled={cliMissing || busy}
                leadingIcon={<UserPlus size={14} aria-hidden="true" />}
                data-testid="antigravity-add-account-btn"
                onClick={() => void handleStartGoogleSignIn()}
              >
                {hasGoogleAccount
                  ? t('antigravity.signIn.addAccount')
                  : t('antigravity.signIn.signInWithGoogle')}
              </Button>
            )}
            <Tooltip content={t('antigravity.refresh')}>
              <IconButton
                variant="quiet"
                size="sm"
                aria-label={t('antigravity.refresh')}
                disabled={unavailable || refreshing}
                icon={refreshing
                  ? <Loader2 size={14} className="openbitfun-antigravity-accounts__spin" aria-hidden="true" />
                  : <RefreshCw size={14} aria-hidden="true" />}
                onClick={() => void refresh({ force: true })}
              />
            </Tooltip>
          </div>
        </div>

        {/* Auth method segmented switcher */}
        <div className="openbitfun-antigravity-accounts__method-bar">
          <div
            className="openbitfun-antigravity-accounts__segmented"
            role="tablist"
            aria-label={t('antigravity.signInMethod.label')}
            data-testid="antigravity-sign-in-method"
          >
            {methodTabs.map(tab => {
              const selected = selectedMethod === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  disabled={unavailable}
                  data-method={tab.value}
                  data-testid={`antigravity-method-${tab.value}`}
                  className={[
                    'openbitfun-antigravity-accounts__seg-btn',
                    selected ? 'openbitfun-antigravity-accounts__seg-btn--active' : '',
                  ].filter(Boolean).join(' ')}
                  onClick={() => handleMethodChange(tab.value)}
                >
                  {tab.activeKind && (
                    <span className="openbitfun-antigravity-accounts__seg-dot" aria-hidden="true" />
                  )}
                  <span>{tab.label}</span>
                  {tab.count !== null && (
                    <span className="openbitfun-antigravity-accounts__seg-count">{tab.count}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {unavailable && (
          <div className="openbitfun-antigravity-accounts__alert-row">
            <Alert
              tone="warning"
              message={t('antigravity.unavailable')}
              description={t('antigravity.unavailableDescription')}
            />
            <Button variant="secondary" size="xs" loading={refreshing} onClick={() => void retry()}>
              {t('antigravity.retry')}
            </Button>
          </div>
        )}

        {cliMissing && (
          <div className="openbitfun-antigravity-accounts__alert-row">
            <Alert
              tone="warning"
              message={t('antigravity.cliMissing')}
              description={t('antigravity.cliMissingDescription')}
            />
          </div>
        )}

        {errorCode && !unavailable && !cliMissing && !signIn && (
          <div className="openbitfun-antigravity-accounts__alert-row">
            <Alert tone="error" message={t(antigravityErrorKey(errorCode))} />
          </div>
        )}

        {/* Google Account mode */}
        {!unavailable && selectedMethod === 'google_oauth' && (
          <>
            {signIn && (
              <div className="openbitfun-antigravity-accounts__sign-in-band">
                <AntigravitySignInPanel compact />
              </div>
            )}

            {googleAccounts.length > 0 ? (
              <div className="openbitfun-antigravity-accounts__rows" role="list">
                {googleAccounts.map(renderAccountRow)}
              </div>
            ) : !signIn ? (
              <div className="openbitfun-antigravity-accounts__empty-state">
                <span className="openbitfun-antigravity-accounts__empty-title">
                  {nativeGoogleSignedIn
                    ? t('antigravity.nativeLoginOnly')
                    : t('antigravity.noAccounts')}
                </span>
                <span className="openbitfun-antigravity-accounts__meta">
                  {hasGoogleAccount
                    ? t('antigravity.addAccountHint')
                    : t('antigravity.signInHint')}
                </span>
              </div>
            ) : null}
          </>
        )}

        {/* Gemini API key mode */}
        {!unavailable && selectedMethod === 'api_key' && (
          <>
            {apiKeyAccounts.length > 0 && (
              <div className="openbitfun-antigravity-accounts__rows" role="list">
                {apiKeyAccounts.map(renderAccountRow)}
              </div>
            )}
            <form
              className="openbitfun-antigravity-accounts__key-form"
              data-testid="antigravity-api-key-form"
              onSubmit={event => void handleSetApiKey(event)}
            >
              <div className="openbitfun-antigravity-accounts__key-inputs">
                <Input
                  type="password"
                  size="sm"
                  value={apiKey}
                  onValueChange={setApiKey}
                  placeholder={t('antigravity.apiKey.placeholder')}
                  aria-label={t('antigravity.apiKey.placeholder')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={cliMissing || savingApiKey}
                />
                <Input
                  size="sm"
                  value={geminiDir}
                  onValueChange={setGeminiDir}
                  placeholder={
                    snapshot.defaultGeminiDir
                      ? t('antigravity.apiKey.geminiDirDefault', { path: snapshot.defaultGeminiDir })
                      : t('antigravity.apiKey.geminiDirPlaceholder')
                  }
                  aria-label={t('antigravity.apiKey.geminiDirLabel')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={cliMissing || savingApiKey}
                />
              </div>
              <div className="openbitfun-antigravity-accounts__key-actions">
                <span className="openbitfun-antigravity-accounts__meta">
                  {t('antigravity.apiKey.storageNote')}
                </span>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={savingApiKey}
                  disabled={cliMissing || !apiKey.trim()}
                >
                  {t('antigravity.apiKey.save')}
                </Button>
              </div>
            </form>
          </>
        )}

        {/* gcloud ADC mode */}
        {!unavailable && selectedMethod === 'vertex' && (
          <>
            {vertexAccounts.length > 0 && (
              <div className="openbitfun-antigravity-accounts__rows" role="list">
                {vertexAccounts.map(renderAccountRow)}
              </div>
            )}
            <div className="openbitfun-antigravity-accounts__adc-row" data-testid="antigravity-adc-panel">
              <div className="openbitfun-antigravity-accounts__adc-lead">
                <span
                  className={[
                    'openbitfun-antigravity-accounts__adc-icon',
                    adcAvailable ? 'openbitfun-antigravity-accounts__adc-icon--ready' : '',
                  ].filter(Boolean).join(' ')}
                  aria-hidden="true"
                >
                  {adcAvailable ? <CheckCircle2 size={16} /> : <Terminal size={16} />}
                </span>
                <div className="openbitfun-antigravity-accounts__identity">
                  <span className="openbitfun-antigravity-accounts__name">
                    {t('antigravity.adc.title')}
                  </span>
                  <span className="openbitfun-antigravity-accounts__meta">
                    {adcAvailable
                      ? t('antigravity.adc.detected')
                      : t('antigravity.adc.notDetected')}
                  </span>
                </div>
              </div>
              <Button
                variant="secondary"
                size="sm"
                loading={refreshing}
                disabled={cliMissing}
                onClick={() => void refresh({ force: true })}
              >
                {t('antigravity.adc.recheck')}
              </Button>
            </div>
          </>
        )}
      </div>

      <p className="openbitfun-antigravity-accounts__note">
        <ShieldCheck size={13} className="openbitfun-antigravity-accounts__note-icon" aria-hidden="true" />
        <span>{t('antigravity.isolationNote')}</span>
      </p>
    </div>
  );
}
