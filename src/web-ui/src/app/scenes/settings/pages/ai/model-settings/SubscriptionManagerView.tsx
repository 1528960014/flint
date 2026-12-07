import React from 'react';
import { Wifi } from 'lucide-react';
import { Button, FieldGroup, Icon } from '@openbitfun/ui';
import type {
  SubscriptionAccount,
  SubscriptionAccountInstance,
} from '@/infrastructure/api/service-api/AIApi';
import {
  ConfigEmptyState,
  ConfigPageRow,
  ConfigRetryState,
} from '@/infrastructure/config/components/common';
import { newAccountSlotId } from '@/infrastructure/config/components/modelRouting';
import type { AIModelConfig as AIModelConfigType, SubscriptionProvider } from '@/infrastructure/config/types';
import type { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { canQueryGrokQuotaOnSurface } from '@/infrastructure/peer-device/peerCapabilityResolution';
import { ProductBrandIcon } from '@/shared/ui/ProductBrandIcon';
import { getProductBrandIcon } from '@/shared/ui/productBrandIcons';
import { SubscriptionAuthorizationExpiry } from '../SubscriptionAuthorizationExpiry';
import { SubscriptionProviderPicker } from '../SubscriptionProviderPicker';
import { SubscriptionQuotaPanel } from '../SubscriptionQuotaPanel';
import { SubscriptionAccountList, SubscriptionServiceGroup } from '../SubscriptionServiceGroup';
import { ZcodeSubscriptionGroup } from '../ZcodeSubscriptionGroup';
import {
  groupSubscriptionServices,
  isRetiredSubscriptionProvider,
  isZcodeProvider,
  managedSubscriptionAccounts,
  retainedSubscriptionAccountId,
  subscriptionLoginPlaceholder,
  subscriptionManagerAccounts,
} from '../subscriptionServices';
import type { SelectedModelDraft, SubscriptionLoginPanelState } from '../modelSettingsDraftHelpers';

export interface SubscriptionLoginPanelProps {
  loginPanel: SubscriptionLoginPanelState;
  subscriptionLoginClock: number;
  onCopyCode: (code: string) => Promise<void> | void;
  onOpenAuthorization: (url: string) => Promise<void> | void;
  t: (key: string, options?: Record<string, unknown>) => string;
}

export const SubscriptionLoginPanel: React.FC<SubscriptionLoginPanelProps> = ({
  loginPanel,
  subscriptionLoginClock,
  onCopyCode,
  onOpenAuthorization,
  t,
}) => {
  const remainingSeconds = loginPanel?.deadlineMs
    ? Math.max(0, Math.ceil((loginPanel.deadlineMs - subscriptionLoginClock) / 1000))
    : 0;
  const countdown = `${Math.floor(remainingSeconds / 60)}:${String(remainingSeconds % 60).padStart(2, '0')}`;

  return (
    <div
      className={`openbitfun-model-settings__subscription-login-panel openbitfun-model-settings__subscription-login-panel--${loginPanel.status}`}
      data-openbitfun-component="model-settings"
      data-openbitfun-part="subscriptionPanel"
      data-openbitfun-status={loginPanel.status}
      role={loginPanel.status === 'failed' ? 'alert' : undefined}
    >
      <div
        className="openbitfun-model-settings__subscription-login-summary"
        data-openbitfun-component="model-settings"
        data-openbitfun-part="subscriptionSummary"
      >
        <strong role={loginPanel.status === 'failed' ? undefined : 'status'}>
          {loginPanel.status === 'failed'
            ? t('subscriptionAuth.loginNeedsRetry')
            : loginPanel.status === 'cancelling'
              ? t('subscriptionAuth.loginCancelling')
              : t('subscriptionAuth.loginPending')}
        </strong>
        {loginPanel.status === 'pending' && (
          <>
            <span>
              {t(!loginPanel.userCode
                ? 'subscriptionAuth.browserInstructions'
                : 'subscriptionAuth.deviceInstructions')}
            </span>
            <span>{t('subscriptionAuth.timeRemaining', { time: countdown })}</span>
          </>
        )}
        {loginPanel.status === 'failed' && loginPanel.error && (
          <span>{t('subscriptionAuth.loginFailedInline', { error: loginPanel.error })}</span>
        )}
      </div>

      {loginPanel.status === 'pending' && loginPanel.userCode && (
        <div
          className="openbitfun-model-settings__subscription-code"
          data-openbitfun-component="model-settings"
          data-openbitfun-part="subscriptionCode"
        >
          <span>{t('subscriptionAuth.verificationCode')}</span>
          <code>{loginPanel.userCode}</code>
        </div>
      )}

      {loginPanel.status === 'pending' && (
        <div
          className="openbitfun-model-settings__subscription-login-actions"
          data-openbitfun-component="model-settings"
          data-openbitfun-part="subscriptionActions"
        >
          {loginPanel.userCode && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void onCopyCode(loginPanel.userCode!)}
            >
              {t('subscriptionAuth.copyCode')}
            </Button>
          )}
          {loginPanel.authorizationUrl && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void onOpenAuthorization(loginPanel.authorizationUrl)}
              leadingIcon={<Icon name="arrow-up-right" size="sm" aria-hidden="true" />}
            >
              {t('subscriptionAuth.openAuthorization')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
};

export interface SubscriptionManagerViewProps {
  provider?: SubscriptionProvider;
  filter?: SubscriptionProvider | 'all';
  subscriptionDialogMode: 'import' | 'accounts';
  subscriptionAccounts: SubscriptionAccount[];
  accountInstances: SubscriptionAccountInstance[];
  providerIdentityLocked: boolean;
  canEditAccountPools: boolean;
  canQuerySubscriptionQuota: boolean;
  peerModeActive: boolean;
  currentPeerCapabilities: Parameters<typeof canQueryGrokQuotaOnSurface>[1];
  accountSurface: ReturnType<typeof getActiveSurfaceScope>;
  modelDiscoverySurface: string;
  modelConfigReady: boolean;
  showSubscriptionManager: boolean;
  managingSubscriptionProvider: SubscriptionProvider | null;
  subscriptionLoadError: boolean;
  subscriptionUnavailable: string | null;
  isLoadingSubscriptions: boolean;
  loggingInProvider: SubscriptionProvider | null;
  subscriptionLoginPanel: SubscriptionLoginPanelState | null;
  subscriptionLoginClock: number;
  subscriptionLoginAccountId: string | null;
  refreshingSubscriptionProviders: ReadonlySet<string>;
  quotaRefreshVersions: Partial<Record<SubscriptionProvider, number>>;
  subscriptionName: (account: SubscriptionAccount) => string;
  subscriptionRegionName: (provider: SubscriptionProvider) => string;
  subscriptionConnectionName: (account: SubscriptionAccount) => string;
  onRefreshAccounts: (forceQuota?: boolean) => Promise<void> | void;
  onLogin: (provider: SubscriptionProvider, accountId?: string) => Promise<void> | void;
  onCancelLogin: (provider: SubscriptionProvider) => Promise<void> | void;
  onResetLoginPanel: () => void;
  onRefreshAccount: (provider: SubscriptionProvider, slot: string) => Promise<void> | void;
  onRequestLogout: (account: SubscriptionAccount, slot: string) => void;
  onImportFromSubscription: (account: SubscriptionAccount, slot: string) => void;
  onCopyCode: (code: string) => Promise<void> | void;
  onOpenAuthorization: (url: string) => Promise<void> | void;
  onSwitchZcodeEditorRegion: (
    region: SubscriptionProvider,
    group: SubscriptionAccount[],
    currentProvider: SubscriptionProvider,
  ) => void;
  t: (key: string, options?: Record<string, unknown>) => string;
}

export const SubscriptionManagerView: React.FC<SubscriptionManagerViewProps> = ({
  provider,
  filter = 'all',
  subscriptionDialogMode,
  subscriptionAccounts,
  accountInstances,
  providerIdentityLocked,
  canEditAccountPools,
  canQuerySubscriptionQuota,
  peerModeActive,
  currentPeerCapabilities,
  accountSurface,
  modelDiscoverySurface,
  modelConfigReady,
  showSubscriptionManager,
  managingSubscriptionProvider,
  subscriptionLoadError,
  subscriptionUnavailable,
  isLoadingSubscriptions,
  loggingInProvider,
  subscriptionLoginPanel,
  subscriptionLoginClock,
  subscriptionLoginAccountId,
  refreshingSubscriptionProviders,
  quotaRefreshVersions,
  subscriptionName,
  subscriptionRegionName,
  onRefreshAccounts,
  onLogin,
  onCancelLogin,
  onResetLoginPanel,
  onRefreshAccount,
  onRequestLogout,
  onImportFromSubscription,
  onCopyCode,
  onOpenAuthorization,
  onSwitchZcodeEditorRegion,
  t,
}) => {
  const importing = !provider && subscriptionDialogMode === 'import';
  const browsingAccounts = !provider && !importing;
  const accounts = subscriptionManagerAccounts(subscriptionAccounts, provider, providerIdentityLocked)
    .filter(account => !importing || !isRetiredSubscriptionProvider(account.provider))
    .filter(account => filter === 'all' || (isZcodeProvider(filter) ? isZcodeProvider(account.provider) : account.provider === filter));
  const managed = managedSubscriptionAccounts(
    accounts,
    accountInstances,
    subscriptionLoginPlaceholder(subscriptionLoginPanel, subscriptionLoginAccountId),
  );
  const signedInAccounts = managed.filter(item => item.account.connected);

  const startAccount = (target: SubscriptionProvider) => {
    const canAdd = canEditAccountPools && accountInstances.some(instance => instance.account.provider === target && instance.supports_multiple_accounts !== false);
    const hasAccount = managed.some(item => item.account.provider === target);
    const retrySlot = importing && subscriptionLoginPanel?.provider === target && subscriptionLoginPanel.status === 'failed'
      ? subscriptionLoginAccountId : null;
    const retainedSlot = importing ? retainedSubscriptionAccountId(managed, target) : undefined;
    void onLogin(target, retrySlot
      ? (retrySlot === target ? undefined : retrySlot)
      : retainedSlot
        ? (retainedSlot === target ? undefined : retainedSlot)
        : canAdd && hasAccount ? newAccountSlotId(target) : undefined);
  };

  const renderAccount = (account: SubscriptionAccount, groupedRegion = false, slot: string = account.provider, enabled = true) => {
    const retiredAccount = isRetiredSubscriptionProvider(account.provider);
    const showQuota = account.connected && enabled && !account.vault_unavailable && !retiredAccount;
    const authorizationExpiry = !retiredAccount && account.connected && account.expires_at
      ? account.expires_at
      : null;
    const descriptionParts: string[] = browsingAccounts && isZcodeProvider(account.provider) ? [subscriptionRegionName(account.provider)] : [];
    if (slot !== account.provider) descriptionParts.push(t('subscriptionAuth.accountMarker', { marker: slot.slice(-8) }));
    if (!enabled) descriptionParts.push(t('subscriptionAuth.pool.disabled'));
    if (retiredAccount) {
      descriptionParts.push(t('subscriptionAuth.retiredProvider'));
    } else if (account.connected) {
      if (!authorizationExpiry) descriptionParts.push(t('subscriptionAuth.tokenValid'));
    } else if (account.vault_unavailable) {
      descriptionParts.push(t('subscriptionAuth.vaultUnavailable'));
    } else if (account.reauthentication_required) {
      descriptionParts.push(t('subscriptionAuth.reauthenticationRequired'));
    } else {
      descriptionParts.push(t('subscriptionAuth.notSignedIn'));
    }
    const isRefreshing = refreshingSubscriptionProviders.has(accountSurface.key('subscription-refresh', slot));
    const isLoggingIn = loggingInProvider === account.provider && (subscriptionLoginAccountId || account.provider) === slot;
    const anyLoginInProgress = loggingInProvider !== null || isLoadingSubscriptions || subscriptionLoadError;
    const loginPanel = subscriptionLoginPanel?.provider === account.provider && (subscriptionLoginAccountId || account.provider) === slot
      ? subscriptionLoginPanel
      : null;

    const renderRow = (plan: React.ReactNode = null, quota: React.ReactNode = null, quotaLoading = false) => (
      <React.Fragment key={slot}>
        <ConfigPageRow
          label={<span className="openbitfun-model-settings__cli-account-heading">
            {browsingAccounts && <span className="openbitfun-model-settings__subscription-provider-logo"
              role="img" aria-label={subscriptionName(account)} data-provider-logo={account.provider}>
              {getProductBrandIcon(account.provider)
                ? <ProductBrandIcon productId={account.provider} />
                : subscriptionName(account).slice(0, 1)}
            </span>}
            <span>{`${groupedRegion ? `${subscriptionRegionName(account.provider)} · ` : ''}${account.account || t(loginPanel ? 'subscriptionAuth.newAccount' : 'subscriptionAuth.accountIdentityUnavailable')}`}</span>
            {plan}
          </span>}
          description={<>
            {(showQuota || authorizationExpiry) && (
              <div className="openbitfun-model-settings__cli-account-summary">
                {quota}
                {authorizationExpiry && <SubscriptionAuthorizationExpiry expiresAt={authorizationExpiry}
                  active={showSubscriptionManager || !!managingSubscriptionProvider} />}
              </div>
            )}
            {descriptionParts.length > 0 && <span className="openbitfun-model-settings__cli-description-line">{descriptionParts.join(' · ')}</span>}
          </>}
          className="openbitfun-model-settings__cli-account"
          align="center"
        >
          <div className="openbitfun-model-settings__cli-actions">
            {account.connected ? (
              <>
                {!retiredAccount && (
                  <Button
                    size="sm"
                    variant="outline"
                    loading={isRefreshing || quotaLoading}
                    disabled={anyLoginInProgress || isRefreshing || quotaLoading}
                    onClick={() => void onRefreshAccount(account.provider, slot)}
                  >
                    {t('subscriptionAuth.refresh')}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={anyLoginInProgress || !modelConfigReady}
                  onClick={() => onRequestLogout(account, slot)}
                >
                  {t('subscriptionAuth.logout')}
                </Button>
                {!retiredAccount && !provider && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={anyLoginInProgress || !modelConfigReady || !enabled}
                    onClick={() => onImportFromSubscription(account, slot)}
                  >
                    {t('subscriptionAuth.import')}
                  </Button>
                )}
              </>
            ) : account.vault_unavailable ? (
              <Button
                size="sm"
                variant="outline"
                loading={isRefreshing}
                disabled={anyLoginInProgress || isRefreshing}
                onClick={() => void onRefreshAccount(account.provider, slot)}
              >
                {t('subscriptionAuth.retryVault')}
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="primary"
                  loading={isLoggingIn}
                  disabled={anyLoginInProgress}
                  onClick={() => void onLogin(account.provider, slot === account.provider ? undefined : slot)}
                >
                  {t(loginPanel?.status === 'failed'
                    ? 'subscriptionAuth.retryLogin'
                    : 'subscriptionAuth.login')}
                </Button>
                {!retiredAccount && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={anyLoginInProgress || !modelConfigReady}
                    onClick={() => onRequestLogout(account, slot)}
                  >
                    {t('subscriptionAuth.forget')}
                  </Button>
                )}
              </>
            )}
            {isLoggingIn && (
              <Button
                size="sm"
                variant="fill"
                disabled={loginPanel?.status === 'cancelling'}
                onClick={() => void onCancelLogin(account.provider)}
              >
                {t('subscriptionAuth.cancel')}
              </Button>
            )}
          </div>
        </ConfigPageRow>

        {loginPanel && (
          <SubscriptionLoginPanel
            loginPanel={loginPanel}
            subscriptionLoginClock={subscriptionLoginClock}
            onCopyCode={onCopyCode}
            onOpenAuthorization={onOpenAuthorization}
            t={t}
          />
        )}
      </React.Fragment>
    );

    return showQuota ? <SubscriptionQuotaPanel
      key={`${modelDiscoverySurface}:${slot}:quota`}
      provider={account.provider} accountId={slot}
      identity={`${account.account || ''}:${account.expires_at || ''}`}
      active={showSubscriptionManager || !!managingSubscriptionProvider}
      supported={canQuerySubscriptionQuota && (account.provider !== 'grok' || canQueryGrokQuotaOnSurface(peerModeActive, currentPeerCapabilities))}
      refreshVersion={quotaRefreshVersions[account.provider]}
      inline
      renderInline={({ plan, quota, loading }) => renderRow(plan, quota, loading)}
    /> : renderRow();
  };

  return (
    <div className="openbitfun-model-settings__subscription-content">
      {subscriptionLoadError && (
        <ConfigRetryState
          message={t('acquisition.loadFailed')}
          retryLabel={t('messages.retry')}
          loading={isLoadingSubscriptions}
          onRetry={() => void onRefreshAccounts()}
        />
      )}
      {subscriptionUnavailable && !isLoadingSubscriptions && (
        <ConfigEmptyState icon={<Wifi aria-hidden="true" />} description={subscriptionUnavailable} />
      )}
      {isLoadingSubscriptions && <p className="openbitfun-model-settings__dialog-status" role="status">{t('messages.loading')}</p>}
      {!isLoadingSubscriptions && !subscriptionLoadError && !subscriptionUnavailable && (browsingAccounts ? signedInAccounts.length === 0 : accounts.length === 0) && (
        <ConfigEmptyState
          icon={<Wifi aria-hidden="true" />}
          description={t(browsingAccounts ? 'acquisition.noSignedInAccounts' : provider ? 'subscriptionAuth.serviceUnavailable' : 'acquisition.noServices')}
        />
      )}
      {importing ? (
        <SubscriptionProviderPicker
          key={accountSurface.key('subscription-provider-picker')}
          options={groupSubscriptionServices(accounts).map(group => ({
            provider: group[0].provider,
            title: subscriptionName(group[0]),
            description: t(`subscriptionAuth.details.${isZcodeProvider(group[0].provider) ? 'zcode' : group[0].provider}`),
            ...(isZcodeProvider(group[0].provider) ? {
              regions: group.map(account => ({
                provider: account.provider,
                label: subscriptionRegionName(account.provider),
                shortLabel: t(account.provider === 'zcode_cn' ? 'subscriptionAuth.regionsShort.bigmodel' : 'subscriptionAuth.regionsShort.zai'),
              })),
            } : {}),
          }))}
          disabled={isLoadingSubscriptions || subscriptionLoadError}
          loginStatus={subscriptionLoginPanel}
          onLogin={startAccount}
          onCancel={target => { void onCancelLogin(target); }}
          onBack={onResetLoginPanel}
          renderAuthorization={target => subscriptionLoginPanel?.provider === target
            ? (
              <SubscriptionLoginPanel
                loginPanel={subscriptionLoginPanel}
                subscriptionLoginClock={subscriptionLoginClock}
                onCopyCode={onCopyCode}
                onOpenAuthorization={onOpenAuthorization}
                t={t}
              />
            ) : null}
        />
      ) : (
        <div
          className="openbitfun-model-settings__cli-discovery"
          data-openbitfun-component="model-settings"
          data-openbitfun-part="subscriptionArea"
        >
          {browsingAccounts ? signedInAccounts.length > 0 && (
            <FieldGroup appearance="subtle" dividers={false} className="openbitfun-model-settings__signed-in-accounts">
              <SubscriptionAccountList
                accounts={signedInAccounts}
                renderAccount={item => renderAccount(item.account, false, item.accountId, item.enabled)}
              />
            </FieldGroup>
          ) : groupSubscriptionServices(accounts).map(group => isZcodeProvider(group[0].provider) ? (
            <ZcodeSubscriptionGroup
              key={`${modelDiscoverySurface}:${provider || 'all'}:zcode`}
              accounts={group.map(account => ({ ...account, connected: managed.some(item => item.account.provider === account.provider && item.account.connected) }))}
              canAddAccounts={canEditAccountPools}
              visibleProviders={managed.map(item => item.account.provider)}
              accountCount={managed.filter(item => group.some(account => account.provider === item.account.provider)).length}
              busy={!!loggingInProvider || isLoadingSubscriptions || !!subscriptionLoadError}
              activeProvider={subscriptionLoginPanel?.provider}
              renderAccount={account => (
                <SubscriptionAccountList
                  accounts={managed.filter(item => item.account.provider === account.provider)}
                  renderAccount={item => renderAccount(item.account, true, item.accountId, item.enabled)}
                />
              )}
              onLogin={region => {
                if (provider && !providerIdentityLocked && region !== provider) {
                  onSwitchZcodeEditorRegion(region, group, provider);
                }
                startAccount(region);
              }}
            />
          ) : (
            <SubscriptionServiceGroup
              key={group[0].provider}
              title={`${subscriptionName(group[0])}${managed.some(item => item.account.provider === group[0].provider)
                ? ` · ${t('subscriptionAuth.accountsCount', { count: managed.filter(item => item.account.provider === group[0].provider).length })}` : ''}`}
              description={t(`subscriptionAuth.details.${group[0].provider}`)}
              actions={isRetiredSubscriptionProvider(group[0].provider) ? undefined : (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!!loggingInProvider || isLoadingSubscriptions || !!subscriptionLoadError}
                  onClick={() => startAccount(group[0].provider)}
                >
                  {t(managed.some(item => item.account.provider === group[0].provider) && canEditAccountPools
                    ? 'subscriptionAuth.pool.addAccount'
                    : 'subscriptionAuth.login')}
                </Button>
              )}
            >
              <SubscriptionAccountList
                accounts={managed.filter(item => item.account.provider === group[0].provider)}
                renderAccount={item => renderAccount(item.account, false, item.accountId, item.enabled)}
              />
            </SubscriptionServiceGroup>
          ))}
        </div>
      )}
    </div>
  );
};

// Re-export helper types used by consumers if needed.
export type { AIModelConfigType, SelectedModelDraft };
