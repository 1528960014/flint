import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AgentCatalogMetrics } from './AgentCatalogCard';
import type { AgentWithCapabilities } from '../agentsStore';

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

const baseAgent = {
  key: 'user::helper',
  id: 'helper',
  name: 'Helper',
  description: 'Helps.',
  capabilities: [],
  defaultTools: [],
  isReadonly: false,
  isReview: false,
  toolCount: 0,
  defaultEnabled: true,
  effectiveEnabled: true,
} as unknown as AgentWithCapabilities;

function renderMetrics(agent: AgentWithCapabilities): string {
  return renderToStaticMarkup(<AgentCatalogMetrics agent={agent} />);
}

describe('AgentCatalogMetrics', () => {
  it('renders lean engine, access, and source facts', () => {
    const markup = renderMetrics({
      ...baseAgent,
      source: 'user',
      subagentModelDisplayName: 'Claude Sonnet',
    } as AgentWithCapabilities);

    expect(markup).toContain('data-agent-engine="Claude Sonnet"');
    expect(markup).toContain('data-agent-access="agentCard.meta.readWrite"');
    expect(markup).toContain('data-agent-source="filters.user"');
    expect(markup).not.toContain('agentCard.metrics.tools');
    expect(markup).not.toContain('agentCard.metrics.skills');
  });

  it('localizes inherit, read-only, and builtin defaults', () => {
    const markup = renderMetrics({
      ...baseAgent,
      source: 'builtin',
      model: 'inherit',
      isReadonly: true,
    } as AgentWithCapabilities);

    expect(markup).toContain('data-agent-engine="agentCard.meta.followMain"');
    expect(markup).toContain('data-agent-access="agentCard.meta.readOnly"');
    expect(markup).toContain('data-agent-source="filters.builtin"');
  });
});
