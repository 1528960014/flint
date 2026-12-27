import { useCallback, useState } from 'react';
import { Button, StatusPill } from '@openbitfun/ui';
import { Layers, Plus, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { ProductBrandIcon } from '@/shared/ui/ProductBrandIcon';
import { labels } from '../../catalog/labels';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsPageProps } from '../../settingsTypes';
import { openHome, useRoute } from '../navigation';
import { SettingsDrillRow, SettingsPageHeader, SettingsRowGroup, SettingsSubPage } from '../primitives';
import { parentDrillIdFor } from '../subPageStack';
import { modelsCopy } from './copy';
import { DefaultRoutingGroup } from './DefaultRoutingGroup';
import { ModelPoolSubPage } from './ModelPoolSubPage';
import {
  aggregateProviderTestState,
  parseProviderGroupKey,
  POOL_SUBPAGE,
  providerSubPageId,
  SUBSCRIPTIONS_SUBPAGE,
} from './modelsState';
import { AddProviderDialog } from './ProviderDialogs';
import { ProviderDetailSubPage } from './ProviderDetailSubPage';
import { StreamTimeoutsGroup } from './StreamTimeoutsGroup';
import { SubscriptionSubPage, type SubscriptionImportSeed } from './SubscriptionSubPage';
import { useModelsData } from './useModelsData';
import './models.scss';

export default function ModelsPage(_props: SettingsPageProps) {
  const { i18n } = useTranslation('settings/models');
  const copy = modelsCopy(i18n?.language);
  const navLabels = labels(i18n?.language);
  const route = useRoute();
  const data = useModelsData();
  const [addingProvider, setAddingProvider] = useState(false);
  const [importSeed, setImportSeed] = useState<SubscriptionImportSeed | null>(null);

  const openSubPage = useCallback((subPage: string, rowId: string) => {
    useSettingsStore.getState().openDestination(
      { pageId: 'ai.models' },
      getInteractionMotion(),
      { subPage, rowId },
    );
  }, []);

  const backToOverview = useCallback(() => {
    openHome('models', parentDrillIdFor(route));
  }, [route]);

  const activeProviderKey = parseProviderGroupKey(route.subPage);
  const activeProvider = activeProviderKey
    ? data.providers.find(item => item.key === activeProviderKey)
    : undefined;
  const enabledTotal = data.models.filter(model => model.enabled).length;

  const dialog = (addingProvider || importSeed) && (
    <AddProviderDialog
      key={importSeed ? `sub:${importSeed.account.provider}:${importSeed.slot}` : 'manual'}
      existingModels={data.models}
      initialSubscription={importSeed ? {
        provider: importSeed.account.provider,
        accountId: importSeed.slot,
        name: importSeed.name,
        format: importSeed.account.suggested_format || 'openai',
        baseUrl: importSeed.account.provider === 'opencode'
          ? 'https://opencode.ai/zen/v1'
          : (importSeed.account.suggested_base_url || ''),
      } : undefined}
      onCreate={data.appendModels}
      onClose={() => { setAddingProvider(false); setImportSeed(null); }}
    />
  );

  if (route.subPage === POOL_SUBPAGE) {
    return (
      <SettingsSubPage parent={navLabels.models} onBack={backToOverview}>
        <div className="sv-sheet">
          <SettingsPageHeader title={copy.poolTitle} />
          <ModelPoolSubPage
            models={data.models}
            providers={data.providers}
            defaults={data.defaults}
            taskModels={data.taskModels}
            testing={data.testing}
            testResults={data.testResults}
            connectionTestSupported={data.connectionTestSupported}
            onTest={data.testModel}
            onToggleEnabled={data.toggleModelEnabled}
            onDeleteModel={data.deleteModel}
          />
        </div>
        {dialog}
      </SettingsSubPage>
    );
  }

  if (route.subPage === SUBSCRIPTIONS_SUBPAGE) {
    return (
      <SettingsSubPage parent={navLabels.models} onBack={backToOverview}>
        <div className="sv-sheet">
          <SettingsPageHeader title={copy.subscriptionsTitle} />
          <SubscriptionSubPage
            models={data.models}
            ready={data.status === 'ready'}
            onModelsChange={data.setModels}
            onOpenAddProvider={() => { setImportSeed(null); setAddingProvider(true); }}
            onImportSubscription={seed => { setImportSeed(seed); setAddingProvider(true); }}
            onDeleteModel={data.deleteModel}
          />
        </div>
        {dialog}
      </SettingsSubPage>
    );
  }

  if (activeProvider) {
    return (
      <SettingsSubPage parent={navLabels.models} onBack={backToOverview}>
        <div className="sv-sheet">
          <ProviderDetailSubPage
            key={activeProvider.key}
            summary={activeProvider}
            defaults={data.defaults}
            taskModels={data.taskModels}
            testing={data.testing}
            testResults={data.testResults}
            connectionTestSupported={data.connectionTestSupported}
            onTest={data.testModel}
            onToggleEnabled={data.toggleModelEnabled}
            onAddModels={data.addModelsToProvider}
            onDeleteModel={data.deleteModel}
            onDeleteProvider={data.deleteProvider}
            onUpdateConnection={data.updateProviderConnection}
            onUpdateModel={data.updateModel}
            onBack={backToOverview}
          />
        </div>
        {dialog}
      </SettingsSubPage>
    );
  }

  return (
    <div className="sv-sheet" data-settings-v2-page="models" data-testid="model-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader
        title={navLabels.models}
        description={copy.pageHint}
      />

      {data.status === 'loading' && <ConfigLoadingState label={copy.loading} rows={5} />}
      {data.status === 'error' && (
        <ConfigRetryState message={copy.loadFailed} retryLabel={copy.retry} onRetry={() => void data.reload()} />
      )}
      {data.status === 'ready' && (
        <>
          <DefaultRoutingGroup
            models={data.models}
            defaults={data.defaults}
            taskModels={data.taskModels}
            disabled={false}
            onDefaultsChange={data.setDefaults}
            onTaskModelsChange={data.setTaskModels}
          />

          <SettingsRowGroup
            title={copy.providersGroup}
            count={data.providers.length}
            actions={(
              <Button size="sm" variant="outline" leadingIcon={<Plus size={13} />}
                onClick={() => setAddingProvider(true)}>
                {copy.addProvider}
              </Button>
            )}
          >
            {data.providers.length === 0 ? (
              <div className="sv-models-empty">{copy.noProviders}</div>
            ) : data.providers.map(provider => {
              const testState = aggregateProviderTestState(provider, data.testing, data.testResults);
              const drillId = providerSubPageId(provider.key);
              return (
                <SettingsDrillRow
                  key={provider.key}
                  id={drillId}
                  title={provider.name}
                  icon={provider.providerId
                    ? <ProductBrandIcon productId={provider.providerId} size={17} />
                    : <span>{provider.name.slice(0, 2).toUpperCase()}</span>}
                  summary={provider.host || provider.format}
                  status={(
                    <StatusPill tone={testState === 'error' ? 'danger' : testState === 'ok' ? 'success' : 'neutral'}>
                      {provider.isSubscription ? copy.subscriptionFormat : copy.enabledCount(provider.enabledCount, provider.totalCount)}
                    </StatusPill>
                  )}
                  onClick={() => openSubPage(drillId, drillId)}
                />
              );
            })}
          </SettingsRowGroup>

          <SettingsRowGroup title={copy.poolGroup}>
            <SettingsDrillRow
              id="models.pool"
              title={copy.poolTitle}
              icon={<Layers size={16} aria-hidden="true" />}
              summary={copy.poolSummary(enabledTotal, data.models.length)}
              count={data.models.length}
              onClick={() => openSubPage(POOL_SUBPAGE, 'models.pool')}
            />
            <SettingsDrillRow
              id="models.subscriptions"
              title={copy.subscriptionsTitle}
              icon={<RefreshCw size={16} aria-hidden="true" />}
              summary={copy.subscriptionsSummary}
              onClick={() => openSubPage(SUBSCRIPTIONS_SUBPAGE, 'models.subscriptions')}
            />
          </SettingsRowGroup>

          <StreamTimeoutsGroup />
        </>
      )}
      {dialog}
    </div>
  );
}
