import React, { type RefObject } from 'react';
import { Undo2 } from 'lucide-react';
import { Icon, IconButton, SearchField, Tooltip } from '@openbitfun/ui';
import { systemAPI } from '@/infrastructure/api';
import {
  ConfigPageContent,
  ConfigPageHeader,
  ConfigPageLayout,
} from '@/infrastructure/config/components/common';

export interface ProviderSelectionItem {
  id: string;
  name: string;
  description: string;
  helpUrl?: string;
}

export interface ProviderSelectionViewProps {
  providerSelectionRef: RefObject<HTMLDivElement>;
  providerQuery: string;
  normalizedProviderQuery: string;
  visibleProviders: ProviderSelectionItem[];
  matchedProvidersCount: number;
  canToggleProviderList: boolean;
  isProviderListCollapsed: boolean;
  onBack: () => void;
  onSelectCustom: () => void;
  onProviderQueryChange: (value: string) => void;
  onSelectProvider: (providerId: string) => void;
  onToggleProviderList: () => void;
  t: (key: string, options?: Record<string, unknown>) => string;
}

export const ProviderSelectionView: React.FC<ProviderSelectionViewProps> = ({
  providerSelectionRef,
  providerQuery,
  normalizedProviderQuery,
  visibleProviders,
  matchedProvidersCount,
  canToggleProviderList,
  isProviderListCollapsed,
  onBack,
  onSelectCustom,
  onProviderQueryChange,
  onSelectProvider,
  onToggleProviderList,
  t,
}) => (
  <ConfigPageLayout
    className="openbitfun-model-settings"
    data-openbitfun-component="model-settings"
    data-openbitfun-part="root"
    data-openbitfun-view="selection"
  >
    <ConfigPageHeader
      className="openbitfun-model-settings__selection-header"
      title={t('providerSelection.title')}
      extra={(
        <div
          className="openbitfun-model-settings__selection-actions"
          data-openbitfun-component="model-settings"
          data-openbitfun-part="selectionActions"
        >
          <Tooltip content={t('actions.back')} trigger="hover-focus">
            <IconButton
              variant="quiet"
              size="sm"
              aria-label={t('actions.back')}
              data-testid="settings-model-provider-back-btn"
              icon={<Icon glyph={Undo2} size="sm" />}
              onClick={onBack}
            />
          </Tooltip>
        </div>
      )}
    />

    <ConfigPageContent className="openbitfun-model-settings__content openbitfun-model-settings__content--selection">
      <div
        ref={providerSelectionRef}
        className="openbitfun-model-settings__provider-selection"
        data-openbitfun-component="model-settings"
        data-openbitfun-part="providerSelection"
      >
        <button
          type="button"
          data-testid="settings-model-custom-config-btn"
          data-provider-id="custom"
          className="openbitfun-model-settings__custom-option"
          onClick={onSelectCustom}
        >
          <div
            className="openbitfun-model-settings__custom-option-content"
            data-openbitfun-component="model-settings"
            data-openbitfun-part="customOption"
          >
            <Icon name="settings" size="lg" />
            <div>
              <div
                className="openbitfun-model-settings__custom-option-title"
                data-openbitfun-component="model-settings"
                data-openbitfun-part="customOptionTitle"
              >
                {t('providerSelection.customTitle')}
              </div>
              <div
                className="openbitfun-model-settings__custom-option-description"
                data-openbitfun-component="model-settings"
                data-openbitfun-part="customOptionDescription"
              >
                {t('providerSelection.customDescription')}
              </div>
            </div>
          </div>
        </button>

        <div
          className="openbitfun-model-settings__selection-divider"
          data-openbitfun-component="model-settings"
          data-openbitfun-part="selectionDivider"
        >
          <span>{t('providerSelection.orSelectProvider')}</span>
        </div>

        <SearchField
          leadingIcon={<Icon name="search" size="lg" aria-hidden />}
          size="sm"
          className="openbitfun-model-settings__provider-search"
          data-testid="settings-model-provider-search"
          data-openbitfun-component="model-settings"
          data-openbitfun-part="providerSearch"
          value={providerQuery}
          placeholder={t('providerSelection.searchProviders')}
          aria-label={t('providerSelection.searchProviders')}
          onValueChange={onProviderQueryChange}
          onSearch={() => {
            const firstMatch = visibleProviders[0];
            if (normalizedProviderQuery && firstMatch) onSelectProvider(firstMatch.id);
          }}
        />

        <div
          className="openbitfun-model-settings__provider-list"
          data-openbitfun-component="model-settings"
          data-openbitfun-part="providerList"
        >
          {visibleProviders.map(provider => (
            // The help link is a sibling of the select button, not a child:
            // a button may not contain interactive content.
            <div
              key={provider.id}
              className="openbitfun-model-settings__provider-row"
              data-openbitfun-component="model-settings"
              data-openbitfun-part="providerRow"
            >
              <button
                type="button"
                data-testid="settings-model-provider-option"
                data-provider-id={provider.id}
                className="openbitfun-model-settings__provider-select"
                data-openbitfun-component="model-settings"
                data-openbitfun-part="providerSelect"
                onClick={() => onSelectProvider(provider.id)}
              >
                <span
                  className="openbitfun-model-settings__provider-name"
                  data-openbitfun-component="model-settings"
                  data-openbitfun-part="providerName"
                >
                  {provider.name}
                </span>
                <span
                  className="openbitfun-model-settings__provider-description"
                  data-openbitfun-component="model-settings"
                  data-openbitfun-part="providerDescription"
                >
                  {provider.description}
                </span>
              </button>
              {provider.helpUrl && (
                <a
                  href={provider.helpUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="openbitfun-model-settings__provider-help-link"
                  onClick={async (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    try {
                      await systemAPI.openExternal(provider.helpUrl!);
                    } catch (error) {
                      console.error('[ModelSettings] Failed to open external URL:', error);
                    }
                  }}
                >
                  <Icon name="arrow-up-right" size="xs" />
                  {t('providerSelection.getApiKey')}
                </a>
              )}
              <Icon name="chevron-right" size="sm" className="openbitfun-model-settings__provider-chevron" aria-hidden="true" />
            </div>
          ))}

          {visibleProviders.length === 0 && (
            <div
              className="openbitfun-model-settings__provider-empty"
              data-openbitfun-component="model-settings"
              data-openbitfun-part="providerEmpty"
            >
              {t('providerSelection.noProviderMatches')}
            </div>
          )}

          {canToggleProviderList && (
            <button
              type="button"
              data-testid="settings-model-provider-expand-btn"
              className="openbitfun-model-settings__provider-more"
              data-openbitfun-component="model-settings"
              data-openbitfun-part="providerMore"
              onClick={onToggleProviderList}
            >
              {isProviderListCollapsed
                ? t('providerSelection.showAllProviders', { count: matchedProvidersCount })
                : t('providerSelection.collapseProviders')}
              {isProviderListCollapsed ? <Icon name="chevron-down" size="sm" /> : <Icon name="chevron-up" size="sm" />}
            </button>
          )}
        </div>
      </div>
    </ConfigPageContent>
  </ConfigPageLayout>
);
