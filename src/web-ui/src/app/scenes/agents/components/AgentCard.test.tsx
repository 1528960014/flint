import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import AgentCard from './AgentCard';
import type { AgentWithCapabilities } from '../agentsStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('@/infrastructure/config/services/CharacterPackService', () => ({
  characterPackService: {
    getSubagentPackId: () => 'heroes',
    subscribe: () => () => {},
  },
  useCharacterPacks: () => ({
    packs: [{ id: 'heroes', displayName: 'Heroes', characterCount: 25 }],
    subagentPackId: 'heroes',
  }),
}));

describe('AgentCard figurine diorama showcase', () => {
  const exploreAgent = {
    key: 'builtin::Explore',
    id: 'Explore',
    name: 'Explore',
    description: 'Fast read-only codebase explorer.',
    source: 'builtin',
    agentKind: 'subagent',
    isReadonly: true,
    isReview: false,
    toolCount: 4,
    defaultTools: ['Read', 'Grep'],
    defaultEnabled: true,
    effectiveEnabled: true,
    capabilities: [],
  } as unknown as AgentWithCapabilities;

  it('renders the diorama stage with adapted pedestal, readonly chip, and pedestal switch button', () => {
    const html = renderToStaticMarkup(
      <AgentCard agent={exploreAgent} onOpenDetails={vi.fn()} />,
    );

    expect(html).toContain('data-diorama-kind="scout-hover"');
    expect(html).toContain('agentCard.diorama.scout-hover');
    expect(html).toContain('data-agent-permission="read-only"');
    expect(html).toContain('data-testid="subagent-diorama-cycle-btn"');
    expect(html).toContain('data-testid="subagent-character-picker-trigger"');
    expect(html).toContain('data-character-pack="heroes"');
    expect(html).toContain('data-character-state="run"');
  });

  it('omits redundant builtin source chip while displaying custom source chip for user subagents', () => {
    const userAgent = {
      ...exploreAgent,
      id: 'PaperWriting',
      name: 'Paper Writing',
      source: 'user',
      isReadonly: false,
    } as unknown as AgentWithCapabilities;

    const html = renderToStaticMarkup(
      <AgentCard agent={userAgent} onOpenDetails={vi.fn()} />,
    );

    expect(html).toContain('data-diorama-kind="arcane-rune"');
    expect(html).toContain('filters.user');
    expect(html).not.toContain('data-agent-permission="read-only"');
  });
});
