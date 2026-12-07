import React, { memo } from 'react';
import { Card, CardFooter, CardHeader, OverflowText, StatusPill } from '@openbitfun/ui';
import type { AIModelConfig as AIModelConfigType } from '@/infrastructure/config/types';
import { getModelDisplayName, getProviderDisplayName } from '@/infrastructure/config/services/modelConfigs';
import { getModelTags } from '@/infrastructure/config/services/modelTags';
import { ModelPoolCardActions } from '../ModelPoolCardActions';

export interface ModelPoolGridActions {
  onEdit: (config: AIModelConfigType) => void;
  onTest: (config: AIModelConfigType) => void;
  onDelete: (config: AIModelConfigType, trigger?: HTMLElement) => void;
  onToggleEnabled: (config: AIModelConfigType, enabled: boolean) => void;
}

export interface ModelPoolGridProps {
  models: AIModelConfigType[];
  poolRoles: ReadonlyArray<{ modelId?: string | null; label: string }>;
  testingConfigs: Record<string, boolean>;
  testResults: Record<string, { success: boolean; message: string } | null>;
  currentActivation: boolean;
  connectionTestSupported: boolean;
  testingLabel: string;
  actionsRef: React.MutableRefObject<ModelPoolGridActions>;
}

export const ModelPoolGrid = memo(function ModelPoolGrid({
  models,
  poolRoles,
  testingConfigs,
  testResults,
  currentActivation,
  connectionTestSupported,
  testingLabel,
  actionsRef,
}: ModelPoolGridProps) {
  return (
    <div
      className="openbitfun-model-settings__pool-grid"
      data-openbitfun-component="model-settings"
      data-openbitfun-part="collection"
      data-testid="settings-model-pool"
    >
      {models.map(config => {
        const testResult = currentActivation && config.id ? testResults[config.id] : null;
        const isTesting = currentActivation && config.id ? !!testingConfigs[config.id] : false;
        const providerDisplayName = getProviderDisplayName(config);
        const modelDisplayName = getModelDisplayName(config);
        const modelLabel = config.model_name || modelDisplayName;
        const testStatusLabel = isTesting
          ? testingLabel
          : testResult?.message.split('\n', 1)[0];
        const roles = poolRoles.filter(role => role.modelId && role.modelId === config.id);
        const roleLabels = new Set(roles.map(role => role.label));
        const tags = getModelTags(config).filter(tag => !roleLabels.has(tag));

        return (
          <div
            key={config.id}
            className="openbitfun-model-settings__pool-item"
            data-openbitfun-component="model-settings"
            data-openbitfun-part="modelItem"
            data-openbitfun-state={!config.enabled ? 'disabled' : undefined}
            data-testid="settings-model-row"
            data-config-id={config.id || ''}
            data-model-id={config.model_name}
            data-model-name={config.model_name}
          >
            <Card appearance="subtle" padding="md" gap="sm" className="openbitfun-model-settings__pool-card">
              <CardHeader
                className="openbitfun-model-settings__pool-card-header"
                contentAlign="start"
                title={(
                  <div className="openbitfun-model-settings__pool-card-title">
                    <OverflowText>{modelLabel}</OverflowText>
                    {(isTesting || testResult) && (
                      <span
                        data-testid="settings-model-test-status"
                        data-config-id={config.id || ''}
                        data-model-id={config.model_name}
                        data-model-name={config.model_name}
                        data-status={isTesting ? 'testing' : testResult?.success ? 'success' : 'error'}
                        className={`openbitfun-model-settings__status-dot ${isTesting ? 'is-testing' : testResult?.success ? 'is-success' : 'is-error'}`}
                        role="status"
                        aria-live="polite"
                        aria-label={testStatusLabel}
                        title={isTesting ? testStatusLabel : testResult?.message}
                      />
                    )}
                  </div>
                )}
                description={(roles.length > 0 || tags.length > 0) ? (
                  <div className="openbitfun-model-settings__pool-tags">
                    {roles.map(role => <StatusPill key={role.label} tone="neutral">{role.label}</StatusPill>)}
                    {tags.map(tag => <StatusPill key={tag} tone="neutral">{tag}</StatusPill>)}
                  </div>
                ) : undefined}
              />
              <CardFooter align="between" className="openbitfun-model-settings__pool-card-footer">
                <OverflowText className="openbitfun-model-settings__pool-card-source">
                  {providerDisplayName}
                </OverflowText>
                <ModelPoolCardActions
                  modelLabel={modelLabel}
                  enabled={config.enabled}
                  isTesting={isTesting}
                  connectionTestSupported={connectionTestSupported}
                  onEdit={() => actionsRef.current.onEdit(config)}
                  onTest={() => actionsRef.current.onTest(config)}
                  onDelete={trigger => actionsRef.current.onDelete(config, trigger)}
                  onEnabledChange={enabled => actionsRef.current.onToggleEnabled(config, enabled)}
                />
              </CardFooter>
            </Card>
          </div>
        );
      })}
    </div>
  );
});
