import React from 'react';
import { Card, type CardProps } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import type { AgentWithCapabilities } from '../agentsStore';

interface AgentCatalogCardProps extends Omit<CardProps, 'onClick' | 'onKeyDown'> {
  agent: AgentWithCapabilities;
  onOpenDetails: (agent: AgentWithCapabilities) => void;
}

/** Shared catalog interaction and public Card layout; adapters own identity slots. */
const AgentCatalogCard: React.FC<AgentCatalogCardProps> = ({ agent, onOpenDetails, children, className, ...props }) => {
  const openDetails = () => onOpenDetails(agent);

  return (
    <Card data-openbitfun-reading-surface="self"
      {...props}
      className={`agent-catalog-card__surface${className ? ` ${className}` : ''}`}
      appearance="subtle"
      radius="md"
      padding="md"
      gap="sm"
      data-overflow-trigger
      role="button"
      tabIndex={0}
      aria-label={agent.name}
      onClick={openDetails}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openDetails();
        }
      }}
      data-testid="agent-list-item"
      data-agent-id={agent.id}
      data-agent-name={agent.name}
      data-agent-kind={agent.agentKind}
      data-subagent-source={agent.subagentSource ?? ''}
    >
      {children}
    </Card>
  );
};

export interface AgentCatalogMetricsProps extends React.HTMLAttributes<HTMLDivElement> {
  agent: AgentWithCapabilities;
}

function sourceLabel(agent: AgentWithCapabilities, t: (key: string) => string): string {
  switch (agent.source ?? agent.subagentSource) {
    case 'user':
      return t('filters.user');
    case 'project':
      return t('filters.project');
    case 'external':
      return t('filters.external');
    default:
      return t('filters.builtin');
  }
}

/** Lean runtime facts: engine, file access and provenance. No capability counters. */
export const AgentCatalogMetrics: React.FC<AgentCatalogMetricsProps> = ({ agent, ...props }) => {
  const { t } = useI18n('scenes/agents');
  const rawModel = agent.subagentModelDisplayName ?? agent.model?.trim();
  const engine = !rawModel || rawModel === 'inherit'
    ? t('agentCard.meta.followMain')
    : rawModel === 'primary'
      ? t('agentCard.modelSelector.primary')
      : rawModel === 'fast'
        ? t('agentCard.modelSelector.fast')
        : rawModel;
  const access = agent.isReadonly ? t('agentCard.meta.readOnly') : t('agentCard.meta.readWrite');
  const source = sourceLabel(agent, t);

  return (
    <div {...props} className="agent-catalog-card__metrics">
      <span
        className="agent-catalog-card__metric"
        data-agent-engine={engine}
        title={`${t('agentCard.meta.engine')}: ${engine}`}
      >
        <span className="agent-catalog-card__metric-label">{t('agentCard.meta.engine')}</span>
        <span className="agent-catalog-card__metric-value">{engine}</span>
      </span>
      <span
        className="agent-catalog-card__metric"
        data-agent-access={access}
        title={`${t('agentCard.meta.access')}: ${access}`}
      >
        <span className="agent-catalog-card__metric-label">{t('agentCard.meta.access')}</span>
        <span className="agent-catalog-card__metric-value">{access}</span>
      </span>
      <span
        className="agent-catalog-card__metric"
        data-agent-source={source}
        title={`${t('agentCard.meta.source')}: ${source}`}
      >
        <span className="agent-catalog-card__metric-label">{t('agentCard.meta.source')}</span>
        <span className="agent-catalog-card__metric-value">{source}</span>
      </span>
    </div>
  );
};

export default AgentCatalogCard;
