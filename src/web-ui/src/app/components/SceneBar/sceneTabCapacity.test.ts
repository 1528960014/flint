import { describe, expect, it } from 'vitest';
import {
  computeMaxRegularTabs,
  isTrackCompressed,
  selectClearableIdleTabIds,
  selectOverflowArchiveIds,
} from './sceneTabCapacity';
import type { SceneTab } from './types';

function makeSessionTab(id: string, lastUsed: number, pinned = false): SceneTab {
  return {
    id: `session:${id}`,
    lastUsed,
    pinned,
    session: { surfaceId: 'local', workspaceKey: '["workspace","w1"]', sessionId: id },
  };
}

describe('sceneTabCapacity', () => {
  it('computes compressed state and max regular tabs without firing on unmeasured tracks', () => {
    expect(isTrackCompressed(0, 8)).toBe(false);
    expect(isTrackCompressed(600, 3)).toBe(false);
    expect(isTrackCompressed(600, 5)).toBe(true);

    expect(computeMaxRegularTabs(0, 0)).toBe(Number.POSITIVE_INFINITY);
    expect(computeMaxRegularTabs(520, 0)).toBe(5);
    expect(computeMaxRegularTabs(520, 2)).toBe(2);
  });

  it('auto-archives only the least recently used idle tabs and protects active, pinned, running, content, and miniapp tabs', () => {
    const tabs: SceneTab[] = [
      makeSessionTab('pinned', 1, true),
      makeSessionTab('running', 2, false),
      makeSessionTab('oldest-idle', 3, false),
      makeSessionTab('second-idle', 4, false),
      makeSessionTab('active', 5, false),
      { id: 'miniapp:timer', lastUsed: 1 },
      { id: 'content:doc-1', contentId: 'doc-1', lastUsed: 1 },
    ];

    // trackWidth 420, 1 pinned (116px) -> remaining 304 -> maxRegular = 2.
    // There are 6 regular tabs, excess = 4, but only 2 are unprotected idle tabs.
    const toArchive = selectOverflowArchiveIds(tabs, 420, {
      protectedIds: new Set(['session:active']),
      runningSessionIds: new Set(['running']),
    });
    expect(toArchive).toEqual(['session:oldest-idle', 'session:second-idle']);
  });

  it('selects only clearable idle tabs for one-click clear', () => {
    const tabs: SceneTab[] = [
      makeSessionTab('pinned', 1, true),
      makeSessionTab('running', 2, false),
      makeSessionTab('idle-a', 3, false),
      makeSessionTab('active', 4, false),
      { id: 'terminal', lastUsed: 2 },
    ];

    const idle = selectClearableIdleTabIds(tabs, {
      protectedIds: new Set(['session:active']),
      runningSessionIds: new Set(['running']),
    });
    expect(idle).toEqual(['session:idle-a', 'terminal']);
  });
});
