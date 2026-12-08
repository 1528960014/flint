import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { aiApi, systemAPI } from '@/infrastructure/api';
import type {
  SubscriptionAccount,
  SubscriptionAccountInstance,
} from '@/infrastructure/api/service-api/AIApi';
import {
  authForAccounts,
  selectedAccountIds,
  subscriptionProviderOf,
} from '@/infrastructure/config/components/modelRouting';
import {
  preferredSubscriptionLoginMethod,
  settleSubscriptionLoginStart,
  SubscriptionLoginCoordinator,
  subscriptionLoginRequiresLocalDevice,
  type SubscriptionLoginOperation,
} from '@/infrastructure/config/components/subscriptionLoginCoordinator';
import type { AIModelConfig as AIModelConfigType, SubscriptionProvider } from '@/infrastructure/config/types';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { peerHostRefusalMessage } from '@/infrastructure/peer-device/peerHostRefusal';
import { isPeerDeviceModeActive } from '@/infrastructure/peer-device/peerModeFlag';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';
import {
  isZcodeProvider,
  managedSubscriptionAccounts,
  modelsUsingSubscriptionAccount,
  subscriptionAccountBadge,
  subscriptionAccountLabel,
  subscriptionRemovalKeys,
} from '../subscriptionServices';
import {
  SUBSCRIPTION_LOGIN_TIMEOUT_MS,
  subscriptionLoginCancelledError,
  type SubscriptionLoginPanelState,
  type SubscriptionLogoutRequest,
} from '../modelSettingsDraftHelpers';

const log = createLogger('ModelSettingsSubscriptions');

export interface UseSubscriptionAccountsControllerOptions {
  accountSurface: ReturnType<typeof getActiveSurfaceScope>;
  aiModels: AIModelConfigType[];
  showSubscriptionManager: boolean;
  setShowSubscriptionManager: React.Dispatch<React.SetStateAction<boolean>>;
  subscriptionDialogMode: 'import' | 'accounts';
  setEditingConfig: React.Dispatch<React.SetStateAction<Partial<AIModelConfigType> | null>>;
  setManagingSubscriptionProvider: React.Dispatch<React.SetStateAction<SubscriptionProvider | null>>;
  t: (key: string, options?: Record<string, unknown>) => string;
  notification: {
    info: (message: string) => void;
    success: (message: string) => void;
    warning: (message: string) => void;
    error: (message: string) => void;
  };
}

export function useSubscriptionAccountsController({
  accountSurface,
  aiModels,
  showSubscriptionManager,
  setShowSubscriptionManager,
  subscriptionDialogMode,
  setEditingConfig,
  setManagingSubscriptionProvider,
  t,
  notification,
}: UseSubscriptionAccountsControllerOptions) {
  const [accountDataKey, setAccountDataKey] = useState<string | null>(null);
  const [storedSubscriptionAccounts, setSubscriptionAccounts] = useState<SubscriptionAccount[]>([]);
  const [storedAccountInstances, setAccountInstances] = useState<SubscriptionAccountInstance[]>([]);
  const [subscriptionLoadError, setSubscriptionLoadError] = useState(false);
  /** Set when the rendered peer host does not offer subscription accounts at all. */
  const [subscriptionUnavailable, setSubscriptionUnavailable] = useState<string | null>(null);
  const [quotaRefreshVersions, setQuotaRefreshVersions] = useState<Partial<Record<SubscriptionProvider, number>>>({});
  const subscriptionRefreshesRef = useRef(new Set<string>());
  const [refreshingSubscriptionProviders, setRefreshingSubscriptionProviders] = useState<ReadonlySet<string>>(new Set());
  const [isLoadingSubscriptions, setIsLoadingSubscriptions] = useState(true);
  const [loggingInProvider, setLoggingInProvider] = useState<SubscriptionProvider | null>(null);
  const [subscriptionLoginPanel, setSubscriptionLoginPanel] = useState<SubscriptionLoginPanelState | null>(null);
  const [subscriptionLoginClock, setSubscriptionLoginClock] = useState(() => Date.now());
  const [subscriptionLoginAccountId, setSubscriptionLoginAccountId] = useState<string | null>(null);
  const [subscriptionLogoutRequest, setSubscriptionLogoutRequest] = useState<SubscriptionLogoutRequest | null>(null);

  const accountDataCurrent = accountDataKey === accountSurface.key('subscription-accounts');
  const subscriptionAccounts = useMemo(
    () => (accountDataCurrent ? storedSubscriptionAccounts : []),
    [accountDataCurrent, storedSubscriptionAccounts],
  );
  const accountInstances = useMemo(
    () => (accountDataCurrent ? storedAccountInstances : []),
    [accountDataCurrent, storedAccountInstances],
  );
  const availableSubscriptionAccounts = useMemo(
    () => managedSubscriptionAccounts(subscriptionAccounts, accountInstances),
    [subscriptionAccounts, accountInstances],
  );

  const subscriptionName = useCallback((account: SubscriptionAccount): string => {
    const labels: Record<SubscriptionProvider, string> = {
      codex: t('subscriptionAuth.products.codex'),
      antigravity: t('subscriptionAuth.products.antigravity'),
      opencode: t('subscriptionAuth.products.opencode'),
      grok: t('subscriptionAuth.products.grok'),
      hermes: t('subscriptionAuth.products.hermes'),
      workbuddy: t('subscriptionAuth.products.workbuddy'),
      workbuddy_ai: t('subscriptionAuth.products.workbuddy_ai'),
      zcode: t('subscriptionAuth.products.zcode'),
      zcode_cn: t('subscriptionAuth.products.zcode'),
    };
    return labels[account.provider] || account.display_label;
  }, [t]);

  const subscriptionRegionName = useCallback((provider: SubscriptionProvider): string => (
    t(provider === 'zcode_cn' ? 'subscriptionAuth.regions.bigmodel' : 'subscriptionAuth.regions.zai')
  ), [t]);

  const subscriptionConnectionName = useCallback((account: SubscriptionAccount): string => (
    isZcodeProvider(account.provider)
      ? `${subscriptionName(account)} · ${subscriptionRegionName(account.provider)}`
      : subscriptionName(account)
  ), [subscriptionName, subscriptionRegionName]);

  // A slot's product name alone cannot distinguish a signed-in account from a
  // signed-out slot that kept the same identity, so every surface that lists a
  // slot next to a product also has to state its region, slot and state.
  const subscriptionAccountStateText = useCallback((account: SubscriptionAccount, enabled: boolean) => {
    switch (subscriptionAccountBadge(account, enabled)) {
      case 'disabled': return t('subscriptionAuth.pool.disabled');
      case 'vaultUnavailable': return t('subscriptionAuth.accountState.vaultUnavailable');
      case 'reauthenticationRequired': return t('subscriptionAuth.accountState.reauthenticationRequired');
      case 'notSignedIn': return t('subscriptionAuth.notSignedIn');
      default: return undefined;
    }
  }, [t]);

  const subscriptionAccountDescriptor = useCallback((
    account: SubscriptionAccount,
    accountId: string,
    enabled: boolean,
  ): string => subscriptionAccountLabel(account, accountId, {
    region: subscriptionRegionName(account.provider),
    identity: account.account?.trim() || t('subscriptionAuth.accountIdentityUnavailable'),
    marker: t('subscriptionAuth.accountMarker', { marker: accountId.slice(-8) }),
    state: subscriptionAccountStateText(account, enabled),
  }), [subscriptionAccountStateText, subscriptionRegionName, t]);

  const subscriptionAccountsReadRef = useRef(0);
  const refreshSubscriptionAccounts = useCallback(async (forceQuota = false) => {
    const requestId = ++subscriptionAccountsReadRef.current;
    const scope = getActiveSurfaceScope();
    const isCurrent = () => scope.isCurrent() && requestId === subscriptionAccountsReadRef.current;
    setIsLoadingSubscriptions(true);
    setSubscriptionLoadError(false);
    setSubscriptionUnavailable(null);
    try {
      const items = await aiApi.listSubscriptionAccounts();
      if (!isCurrent()) return;
      // Older hosts lack account slots; the editor then keeps the single
      // default-account row instead of offering a pool it cannot save.
      const instances = await aiApi.listSubscriptionAccountInstances().catch((error) => {
        log.warn('list_subscription_account_instances failed', { error: String(error) });
        return [] as SubscriptionAccountInstance[];
      });
      if (!isCurrent()) return;
      setSubscriptionAccounts(items);
      setAccountInstances(instances);
      setAccountDataKey(scope.key('subscription-accounts'));
      if (forceQuota) {
        const connectedProviders = new Set([
          ...items.filter(account => account.connected).map(account => account.provider),
          ...instances.filter(instance => instance.enabled && instance.account.connected).map(instance => instance.account.provider),
        ]);
        setQuotaRefreshVersions(current => ({
          ...current,
          ...Object.fromEntries([...connectedProviders].map(provider => [provider, (current[provider] || 0) + 1])),
        }));
      }
    } catch (e) {
      if (!isCurrent()) return;
      // A host that does not offer subscription accounts is not a transient
      // failure: say so instead of offering a retry that cannot succeed.
      const unavailable = peerHostRefusalMessage(e, t);
      if (unavailable) {
        setSubscriptionAccounts([]);
        setAccountInstances([]);
        setSubscriptionUnavailable(unavailable);
        log.debug('Subscription accounts are unavailable on this host', { error: String(e) });
        return;
      }
      setSubscriptionLoadError(true);
      log.warn('list_subscription_accounts failed', { error: String(e) });
    } finally {
      if (isCurrent()) setIsLoadingSubscriptions(false);
    }
  }, [t]);

  useEffect(() => {
    const refresh = () => { void refreshSubscriptionAccounts(); };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      subscriptionAccountsReadRef.current += 1;
    };
  }, [refreshSubscriptionAccounts, accountSurface]);

  useEffect(() => {
    if (!subscriptionLoginPanel || subscriptionLoginPanel.status !== 'pending') return;
    setSubscriptionLoginClock(Date.now());
    const timer = window.setInterval(() => setSubscriptionLoginClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [subscriptionLoginPanel]);

  const loginCoordinatorRef = useRef(new SubscriptionLoginCoordinator());
  const subscriptionLoginMountedRef = useRef(true);
  useEffect(() => {
    const coordinator = loginCoordinatorRef.current;
    const previous = coordinator.current();
    if (previous) coordinator.complete(previous);
    setLoggingInProvider(null);
    setSubscriptionLoginPanel(null);
    setSubscriptionLoginAccountId(null);
    setSubscriptionLogoutRequest(null);
  }, [accountSurface]);

  const pollSubscriptionLogin = useCallback(async (
    operation: SubscriptionLoginOperation,
    deadline: number,
    scope: ReturnType<typeof getActiveSurfaceScope>,
  ) => {
    while (Date.now() < deadline) {
      if (!scope.isCurrent()) throw subscriptionLoginCancelledError();
      if (!loginCoordinatorRef.current.isCurrent(operation)) {
        throw subscriptionLoginCancelledError();
      }
      const snapshot = await aiApi.getSubscriptionLoginStatus(
        operation.provider,
        operation.sessionId,
      );
      if (!scope.isCurrent()) throw subscriptionLoginCancelledError();
      if (snapshot.session_id !== operation.sessionId) {
        throw new Error('Subscription login status returned a mismatched session');
      }
      if (snapshot.status === 'authorized') {
        return snapshot;
      }
      if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
        throw new Error(snapshot.error || `Login ${snapshot.status}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    throw new Error('Login timed out');
  }, []);

  // Cancel any in-flight subscription login when the page unmounts so the
  // backend loopback server / device poll does not linger.
  useEffect(() => {
    const coordinator = loginCoordinatorRef.current;
    const scope = getActiveSurfaceScope();
    subscriptionLoginMountedRef.current = true;
    return () => {
      subscriptionLoginMountedRef.current = false;
      const pending = coordinator.current();
      if (pending && !pending.cancelled && scope.isCurrent()) {
        coordinator.requestCancel(pending.provider);
        // Cancel immediately when the backend placeholder already exists;
        // `settleSubscriptionLoginStart` retries after start returns to cover
        // the opposite command-order race.
        void aiApi.cancelSubscriptionLogin(pending.provider, pending.sessionId).catch(() => { });
      }
    };
  }, []);

  const handleSubscriptionLogin = useCallback(async (
    provider: SubscriptionProvider,
    accountId?: string,
  ) => {
    if ((!isDesktopRuntime() || isPeerDeviceModeActive()) && subscriptionLoginRequiresLocalDevice(provider)) {
      notification.error(t('subscriptionAuth.peerLoginRequiresLocalDevice'));
      return;
    }
    // The settings surface intentionally permits one authorization flow at a
    // time. This prevents a stale provider poll/finally block from clearing a
    // newer provider's state or leaving an undiscoverable backend session.
    const scope = getActiveSurfaceScope();
    const operation = loginCoordinatorRef.current.begin(provider);
    if (!operation) return;
    const requestedMethod = preferredSubscriptionLoginMethod(
      provider,
      isDesktopRuntime() && !isPeerDeviceModeActive(),
    );
    setLoggingInProvider(provider);
    setSubscriptionLoginAccountId(accountId || provider);
    setSubscriptionLoginPanel({
      provider,
      method: requestedMethod,
      authorizationUrl: '',
      status: 'starting',
    });
    try {
      // A new slot signs in beside the existing accounts instead of
      // replacing the provider's default credential.
      const started = accountId
        ? await aiApi.startSubscriptionAccountLogin(
          provider,
          accountId,
          operation.sessionId,
          requestedMethod,
        )
        : await aiApi.startSubscriptionLogin(
          provider,
          operation.sessionId,
          requestedMethod,
        );
      if (!scope.isCurrent()) return;
      const settlement = await settleSubscriptionLoginStart(
        loginCoordinatorRef.current,
        operation,
        () => aiApi.cancelSubscriptionLogin(provider, operation.sessionId),
      );
      if (!scope.isCurrent()) return;
      if (settlement.cleanupError) {
        log.warn('Failed to cancel subscription login after start settled', {
          provider,
          error: String(settlement.cleanupError),
        });
      }
      if (!settlement.shouldContinue) {
        throw subscriptionLoginCancelledError();
      }
      if (started.session_id !== operation.sessionId) {
        throw new Error('Subscription login start returned a mismatched session');
      }
      // Older backends ignore the new method request and omit `method` in the
      // response. Infer their actual flow from the returned device code so a
      // new UI never shows device instructions for a legacy browser login.
      const actualMethod = started.method || (started.user_code ? 'device' : 'browser');
      // Authorization time starts after the provider has returned its URL or
      // device code; callback binding/device-code acquisition does not consume
      // the user's five-minute completion window.
      const deadlineMs = Date.now() + SUBSCRIPTION_LOGIN_TIMEOUT_MS;
      setSubscriptionLoginPanel({
        provider,
        method: actualMethod,
        authorizationUrl: started.authorization_url,
        userCode: started.user_code,
        deadlineMs,
        status: 'pending',
      });
      if (started.authorization_url) {
        try {
          await systemAPI.openExternal(started.authorization_url);
        } catch (openError) {
          // Keep polling: the backend login session is already running. Surface
          // the URL so the user can open it manually (relative URLs / opener
          // policy failures must not abort an otherwise valid login).
          log.warn('Failed to open subscription authorization URL', {
            provider,
            url: started.authorization_url,
            error: String(openError),
          });
          notification.info(
            t('subscriptionAuth.openUrlManually', { url: started.authorization_url }),
          );
        }
      }
      if (!loginCoordinatorRef.current.isCurrent(operation)) {
        throw subscriptionLoginCancelledError();
      }
      if (started.user_code) {
        notification.info(t('subscriptionAuth.userCodeHint', { code: started.user_code }));
      }
      await pollSubscriptionLogin(operation, deadlineMs, scope);
      if (!loginCoordinatorRef.current.isCurrent(operation)) {
        throw subscriptionLoginCancelledError();
      }
      await refreshSubscriptionAccounts();
      if (!loginCoordinatorRef.current.isCurrent(operation)) {
        throw subscriptionLoginCancelledError();
      }
      setQuotaRefreshVersions(current => ({ ...current, [provider]: (current[provider] || 0) + 1 }));
      setSubscriptionLoginPanel(null);
      if (accountId) {
        // Use the account that was just added in the model being edited.
        setEditingConfig(prev => {
          if (!prev || subscriptionProviderOf(prev.auth) !== provider) return prev;
          const accounts = selectedAccountIds(prev.auth);
          if (accounts.includes(accountId)) return prev;
          return { ...prev, auth: authForAccounts(provider, [...accounts, accountId], prev.auth) };
        });
        setManagingSubscriptionProvider(null);
      }
      if (showSubscriptionManager && subscriptionDialogMode === 'import') setShowSubscriptionManager(false);
      notification.success(t('subscriptionAuth.loginSuccess'));
    } catch (e) {
      if (!scope.isCurrent()) return;
      if ((e as Error).name === 'SubscriptionLoginCancelled' || operation.cancelled) {
        if (!operation.startSettled && loginCoordinatorRef.current.owns(operation)) {
          loginCoordinatorRef.current.markStartSettled(operation);
        }
        let authorizationAlreadyCompleted = false;
        try {
          await aiApi.cancelSubscriptionLogin(provider, operation.sessionId);
        } catch (cancelError) {
          log.warn('Failed to finish subscription login cancellation', {
            provider,
            error: String(cancelError),
          });
        }
        try {
          const accounts = accountId ? await aiApi.listSubscriptionAccountInstances() : null;
          if (!scope.isCurrent()) return;
          if (accounts) authorizationAlreadyCompleted = accounts.some(item => item.account_id === accountId && item.account.connected);
          else {
            const defaults = await aiApi.listSubscriptionAccounts();
            if (!scope.isCurrent()) return;
            authorizationAlreadyCompleted = defaults.some(account => account.provider === provider && account.connected);
          }
          await refreshSubscriptionAccounts();
        } catch (refreshError) {
          log.warn('Failed to refresh subscription accounts after cancellation', {
            provider,
            error: String(refreshError),
          });
        }
        if (
          loginCoordinatorRef.current.owns(operation)
          && subscriptionLoginMountedRef.current
        ) {
          setSubscriptionLoginPanel(null);
          notification.info(t(
            authorizationAlreadyCompleted
              ? 'subscriptionAuth.loginCompletedBeforeCancel'
              : 'subscriptionAuth.loginCancelled',
          ));
        }
      } else {
        if (!operation.startSettled && loginCoordinatorRef.current.owns(operation)) {
          loginCoordinatorRef.current.markStartSettled(operation);
        }
        try {
          await aiApi.cancelSubscriptionLogin(provider, operation.sessionId);
        } catch (cancelError) {
          log.warn('Failed to stop subscription login after an operation error', {
            provider,
            sessionId: operation.sessionId,
            error: String(cancelError),
          });
        }
        if (
          loginCoordinatorRef.current.isCurrent(operation)
          && subscriptionLoginMountedRef.current
        ) {
          setSubscriptionLoginPanel({
            provider,
            method: requestedMethod,
            authorizationUrl: '',
            userCode: undefined,
            status: 'failed',
            error: String(e),
          });
          notification.error(t('subscriptionAuth.loginFailed', { error: String(e) }));
          await refreshSubscriptionAccounts();
        }
      }
    } finally {
      if (loginCoordinatorRef.current.complete(operation)) {
        if (subscriptionLoginMountedRef.current) {
          setLoggingInProvider(null);
        }
      }
    }
  }, [
    notification,
    pollSubscriptionLogin,
    refreshSubscriptionAccounts,
    setEditingConfig,
    setManagingSubscriptionProvider,
    setShowSubscriptionManager,
    showSubscriptionManager,
    subscriptionDialogMode,
    t,
  ]);

  const handleCancelSubscriptionLogin = useCallback(async (provider: SubscriptionProvider) => {
    const operation = loginCoordinatorRef.current.requestCancel(provider);
    if (!operation) return;
    setSubscriptionLoginPanel((current) => (
      current?.provider === provider
        ? { ...current, status: 'cancelling' }
        : current
    ));
    try {
      await aiApi.cancelSubscriptionLogin(provider, operation.sessionId);
    } catch (e) {
      log.warn('cancel_subscription_login failed', { error: String(e) });
    }
  }, []);

  const handleOpenSubscriptionAuthorization = useCallback(async (url: string) => {
    if (!url) return;
    try {
      await systemAPI.openExternal(url);
    } catch (error) {
      log.warn('Failed to open subscription authorization URL from pending card', {
        url,
        error: String(error),
      });
      notification.info(t('subscriptionAuth.openUrlManually', { url }));
    }
  }, [notification, t]);

  const handleCopySubscriptionCode = useCallback(async (code: string) => {
    try {
      await systemAPI.setClipboard(code);
      notification.success(t('subscriptionAuth.codeCopied'));
    } catch (error) {
      log.warn('Failed to copy subscription device code', { error: String(error) });
      notification.error(t('subscriptionAuth.copyCodeFailed'));
    }
  }, [notification, t]);

  const requestSubscriptionLogout = useCallback((account: SubscriptionAccount, accountId = account.provider as string) => {
    const affectedModels = modelsUsingSubscriptionAccount(aiModels, account.provider, accountId);
    setSubscriptionLogoutRequest({ account, accountId, affectedModels });
  }, [aiModels]);

  const confirmSubscriptionLogout = useCallback(async () => {
    const request = subscriptionLogoutRequest;
    if (!request) return;
    const scope = getActiveSurfaceScope();
    const forgetting = !request.account.connected;
    const removal = subscriptionRemovalKeys(forgetting);
    try {
      const result = request.accountId === request.account.provider
        ? await aiApi.logoutSubscriptionAccount(request.account.provider)
        : await aiApi.logoutSubscriptionAccountInstance(request.account.provider, request.accountId);
      if (!scope.isCurrent()) return;
      setAccountInstances(current => current.map(instance => instance.account_id === request.accountId
        ? { ...instance, account: { ...instance.account, connected: false } } : instance));
      setSubscriptionAccounts((current) => current.map((account) => (
        account.provider === request.account.provider && request.accountId === request.account.provider
          ? {
            ...account,
            connected: false,
            account: null,
            expires_at: null,
            reauthentication_required: false,
            vault_unavailable: false,
          }
          : account
      )));
      await refreshSubscriptionAccounts();
      if (!scope.isCurrent()) return;
      setSubscriptionLogoutRequest(null);
      if (result.cleanup_pending) {
        log.warn('Subscription logout completed with credential cleanup pending', {
          provider: request.account.provider,
          warning: result.warning,
        });
        notification.warning(t('subscriptionAuth.logoutCleanupPending'));
      } else {
        notification.success(t(removal.success));
      }
    } catch (e) {
      if (scope.isCurrent()) notification.error(t('subscriptionAuth.logoutFailed', { error: String(e) }));
    }
  }, [notification, refreshSubscriptionAccounts, subscriptionLogoutRequest, t]);

  const subscriptionRemovalCopy = subscriptionRemovalKeys(
    !!subscriptionLogoutRequest && !subscriptionLogoutRequest.account.connected,
  );

  const handleSubscriptionRefresh = useCallback(async (provider: SubscriptionProvider, accountId: string = provider) => {
    const scope = getActiveSurfaceScope();
    const refreshKey = scope.key('subscription-refresh', accountId);
    if (subscriptionRefreshesRef.current.has(refreshKey)) return;
    subscriptionRefreshesRef.current.add(refreshKey);
    setRefreshingSubscriptionProviders(new Set(subscriptionRefreshesRef.current));
    try {
      if (accountId === provider) await aiApi.refreshSubscriptionAccount(provider);
      else await aiApi.refreshSubscriptionAccountInstance(provider, accountId);
      if (!scope.isCurrent() || !subscriptionLoginMountedRef.current) return;
      await refreshSubscriptionAccounts();
      if (!scope.isCurrent() || !subscriptionLoginMountedRef.current) return;
      setQuotaRefreshVersions(current => ({ ...current, [provider]: (current[provider] || 0) + 1 }));
      notification.success(t('subscriptionAuth.refreshSuccess'));
    } catch (e) {
      if (scope.isCurrent() && subscriptionLoginMountedRef.current) {
        notification.error(t('subscriptionAuth.refreshFailed', { error: String(e) }));
      }
    } finally {
      subscriptionRefreshesRef.current.delete(refreshKey);
      if (subscriptionLoginMountedRef.current) {
        setRefreshingSubscriptionProviders(new Set(subscriptionRefreshesRef.current));
      }
    }
  }, [notification, refreshSubscriptionAccounts, t]);

  return {
    subscriptionAccounts,
    setSubscriptionAccounts,
    accountInstances,
    setAccountInstances,
    availableSubscriptionAccounts,
    subscriptionLoadError,
    subscriptionUnavailable,
    quotaRefreshVersions,
    refreshingSubscriptionProviders,
    isLoadingSubscriptions,
    loggingInProvider,
    subscriptionLoginPanel,
    setSubscriptionLoginPanel,
    subscriptionLoginClock,
    subscriptionLoginAccountId,
    setSubscriptionLoginAccountId,
    subscriptionLogoutRequest,
    setSubscriptionLogoutRequest,
    subscriptionRemovalCopy,
    subscriptionName,
    subscriptionRegionName,
    subscriptionConnectionName,
    subscriptionAccountStateText,
    subscriptionAccountDescriptor,
    refreshSubscriptionAccounts,
    handleSubscriptionLogin,
    handleCancelSubscriptionLogin,
    handleOpenSubscriptionAuthorization,
    handleCopySubscriptionCode,
    requestSubscriptionLogout,
    confirmSubscriptionLogout,
    handleSubscriptionRefresh,
  };
}
