import { describe, expect, it } from 'vitest';
import { isAgentInOverviewZone, isSubagentCatalogEntry } from './agentVisibility';

describe('agentVisibility', () => {
  it('hides review agents from backend-provided hidden ids', () => {
    expect(
      isAgentInOverviewZone(
        { id: 'ReviewDocs' },
        new Set(['ReviewDocs']),
      ),
    ).toBe(false);
  });

  it('strictly includes only visible thin subagents in the subagent catalog', () => {
    expect(isSubagentCatalogEntry({ id: 'Explore', agentKind: 'subagent' })).toBe(true);
    expect(isSubagentCatalogEntry({ id: 'custom-subagent', agentKind: 'subagent' })).toBe(true);
    expect(isSubagentCatalogEntry({ id: 'xiaoying', agentKind: 'agent' })).toBe(false);
    expect(isSubagentCatalogEntry({ id: 'Claw', agentKind: 'agent' })).toBe(false);
    expect(isSubagentCatalogEntry({ id: 'Standard', agentKind: 'harness' })).toBe(false);
    expect(isSubagentCatalogEntry({ id: 'ReviewWorker', agentKind: 'subagent' })).toBe(false);
  });
});
