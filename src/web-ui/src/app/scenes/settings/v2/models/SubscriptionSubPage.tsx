import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { AIModelConfig, SubscriptionProvider } from '@/infrastructure/config/types';
import type { SubscriptionAccount } from '@/infrastructure/api/service-api/AIApi';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { isPeerDeviceModeActive } from '@/infrastructure/peer-device/peerModeFlag';
import { usePeerDeviceModeOptional } from '@/infrastructure/peer-device/peerDeviceContextState';
import { canQuerySubscriptionQuotaOnSurface } from '@/infrastructure/peer-device/peerCapabilityResolution';
import { useNotification } from '@/shared/notification-system';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, ScrollArea } from '@openbitfun/ui';
import { MagpieSourceSection } from '../../pages/ai/MagpieSourceSection';
import { SubscriptionManagerView } from '../../pages/ai/model-settings/SubscriptionManagerView';
import { useSubscriptionAccountsController } from '../../pages/ai/model-settings/useSubscriptionAccountsController';
import { SettingsRowGroup } from '../primitives';
import { modelsCopy } from './copy';
import './sharedControls.scss';

export interface SubscriptionImportSeed {
  account: SubscriptionAccount;
  slot: string;
  name: string;
}

interface Props {
  models: AIModelConfig[];
  ready: boolean;
  onModelsChange: (next: AIModelConfig[]) => void;
  onOpenAddProvider: () => void;
  onImportSubscription?: (seed: SubscriptionImportSeed) => void;
  onDeleteModel: (id: string) => Promise<void>;
}

/**
 * Reuses the existing subscription controller/view and Magpie discovery section
 * without faking unsupported OAuth flows.
 */
export function SubscriptionSubPage({ models, ready, onModelsChange, onOpenAddProvider, onImportSubscription, onDeleteModel }: Props) {
  const { t, i18n } = useTranslation('settings/models');
  const copy = modelsCopy(i18n?.language);
  const notification = useNotification();
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const peerDevice = usePeerDeviceModeOptional();
  const [managingProvider, setManagingProvider] = useState<SubscriptionProvider | null>(null);
  const [dialogMode, setDialogMode] = useState<'accounts' | 'import'>('accounts');
  const [, setEditingConfig] = useState<Partial<AIModelConfig> | null>(null);
  const [, setShowManager] = useState(true);

  const subscriptions = useSubscriptionAccountsController({
    accountSurface: scope,
    aiModels: models,
    showSubscriptionManager: true,
    setShowSubscriptionManager: setShowManager,
    subscriptionDialogMode: dialogMode,
    setEditingConfig,
    setManagingSubscriptionProvider: setManagingProvider,
    t,
    notification,
  });

  const peerModeActive = Boolean(peerDevice?.peerMode.active ?? isPeerDeviceModeActive());
  const peerCapabilities = peerDevice?.currentPeerCapabilities ?? null;
  const canQueryQuota = canQuerySubscriptionQuotaOnSurface(peerModeActive, peerCapabilities);
  const logoutRequest = subscriptions.subscriptionLogoutRequest;
  const removalCopy = subscriptions.subscriptionRemovalCopy;

  return (
    <div data-settings-v2-subpage="subscriptions">
      <SettingsRowGroup
        title={copy.subscriptionsTitle}
        note={copy.subscriptionsHonest}
        actions={
          <Button size="sm" variant="outline" onClick={() => setDialogMode(prev => (prev === 'accounts' ? 'import' : 'accounts'))}>
            {dialogMode === 'accounts' ? t('subscriptionAuth.addAccount', { defaultValue: 'Add / sign in' }) : t('subscriptionAuth.manageAccounts', { defaultValue: 'Manage accounts' })}
          </Button>
        }
      >
        <div style={{ padding: '12px 16px' }}>
          <SubscriptionManagerView
            subscriptionDialogMode={dialogMode}
            subscriptionAccounts={subscriptions.subscriptionAccounts}
            accountInstances={subscriptions.accountInstances}
            providerIdentityLocked={false}
            canEditAccountPools={!peerModeActive}
            canQuerySubscriptionQuota={canQueryQuota}
            peerModeActive={peerModeActive}
            currentPeerCapabilities={peerCapabilities}
            accountSurface={scope}
            modelDiscoverySurface={scope.surfaceId}
            modelConfigReady={ready}
            showSubscriptionManager
            managingSubscriptionProvider={managingProvider}
            subscriptionLoadError={subscriptions.subscriptionLoadError}
            subscriptionUnavailable={subscriptions.subscriptionUnavailable}
            isLoadingSubscriptions={subscriptions.isLoadingSubscriptions}
            loggingInProvider={subscriptions.loggingInProvider}
            subscriptionLoginPanel={subscriptions.subscriptionLoginPanel}
            subscriptionLoginClock={subscriptions.subscriptionLoginClock}
            subscriptionLoginAccountId={subscriptions.subscriptionLoginAccountId}
            refreshingSubscriptionProviders={subscriptions.refreshingSubscriptionProviders}
            quotaRefreshVersions={subscriptions.quotaRefreshVersions}
            subscriptionName={subscriptions.subscriptionName}
            subscriptionRegionName={subscriptions.subscriptionRegionName}
            subscriptionConnectionName={subscriptions.subscriptionConnectionName}
            onRefreshAccounts={subscriptions.refreshSubscriptionAccounts}
            onLogin={subscriptions.handleSubscriptionLogin}
            onCancelLogin={subscriptions.handleCancelSubscriptionLogin}
            onResetLoginPanel={() => subscriptions.setSubscriptionLoginPanel(null)}
            onRefreshAccount={subscriptions.handleSubscriptionRefresh}
            onRequestLogout={subscriptions.requestSubscriptionLogout}
            onImportFromSubscription={(account, slot = account.provider) => {
              const seed: SubscriptionImportSeed = {
                account,
                slot,
                name: subscriptions.subscriptionConnectionName(account),
              };
              if (onImportSubscription) onImportSubscription(seed);
              else onOpenAddProvider();
            }}
            onCopyCode={subscriptions.handleCopySubscriptionCode}
            onOpenAuthorization={subscriptions.handleOpenSubscriptionAuthorization}
            onSwitchZcodeEditorRegion={() => undefined}
            t={t}
          />
        </div>
      </SettingsRowGroup>

      <SettingsRowGroup title={t('providers.magpie.name')}>
        <MagpieSourceSection
          models={models}
          ready={ready}
          onModelsChange={onModelsChange}
          onManual={onOpenAddProvider}
          onRemoveModel={model => {
            if (!model.id) return;
            void (async () => {
              const ok = await confirmDanger(
                copy.deleteModelTitle(model.model_name || model.id!),
                copy.deleteModelMsg(0),
                { confirmText: copy.confirmDelete },
              );
              if (ok) await onDeleteModel(model.id!);
            })();
          }}
        />
      </SettingsRowGroup>

      <Dialog
        open={Boolean(logoutRequest)}
        onOpenChange={nextOpen => { if (!nextOpen) subscriptions.setSubscriptionLogoutRequest(null); }}
        closeOnPointerOutside={false}
      >
        <DialogHeader>
          <DialogTitle>{t(removalCopy.title)}</DialogTitle>
          <DialogClose />
        </DialogHeader>
        <DialogBody>
          <div data-testid="subscription-logout-confirm">
            <p>
              {logoutRequest?.affectedModels.length
                ? t('subscriptionAuth.logoutAffectedModels', { count: logoutRequest.affectedModels.length })
                : t('subscriptionAuth.logoutNoAffectedModels')}
            </p>
            {Boolean(logoutRequest?.affectedModels.length) && (
              <ScrollArea>
                <ul>
                  {logoutRequest!.affectedModels.map(model => (
                    <li key={model.id}>{model.name} · {model.model_name}</li>
                  ))}
                </ul>
              </ScrollArea>
            )}
            <p>{t(removalCopy.consequence)}</p>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={() => subscriptions.setSubscriptionLogoutRequest(null)}>
            {t('subscriptionAuth.cancel')}
          </Button>
          <Button size="sm" variant="primary" tone="danger" onClick={() => void subscriptions.confirmSubscriptionLogout()}>
            {t(removalCopy.confirm)}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
