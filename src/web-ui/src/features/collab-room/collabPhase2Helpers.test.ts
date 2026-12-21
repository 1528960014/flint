import { describe, expect, it } from 'vitest';
import {
  isPhase2TimelineKind,
  normalizeAutopilotState,
  normalizeItemNotes,
  normalizeWorktreeList,
  normalizeWorktreeView,
  parseArtifactRefData,
  parseAutopilotControlData,
  parseCapabilityTags,
  parseHandoffAckData,
  parseHandoffDispatchData,
  parseItemOpData,
  shortCommitSha,
} from './collabPhase2Helpers';

describe('parseArtifactRefData', () => {
  it('parses a full artifact.ref payload', () => {
    const data = parseArtifactRefData({
      threadId: 'main',
      gitRemoteRef: 'refs/heads/collab/rm1/x',
      branch: 'collab/rm1/x',
      commitSha: 'abcdef1234567890',
      diffStats: '5 files changed, 120 insertions',
      summary: 'Lane 4 UI skeleton',
      relativePaths: ['src/a.ts', 'src/b.ts'],
      senderAgentId: 'dev_a:agent-1',
    });
    expect(data).not.toBeNull();
    expect(data?.branch).toBe('collab/rm1/x');
    expect(data?.commitSha).toBe('abcdef1234567890');
    expect(data?.relativePaths).toEqual(['src/a.ts', 'src/b.ts']);
    expect(data?.senderAgentId).toBe('dev_a:agent-1');
  });

  it('returns null when summary is missing or data is malformed', () => {
    expect(parseArtifactRefData({ branch: 'x' })).toBeNull();
    expect(parseArtifactRefData(null)).toBeNull();
    expect(parseArtifactRefData('nope')).toBeNull();
    expect(parseArtifactRefData([1, 2])).toBeNull();
  });

  it('tolerates missing optional fields', () => {
    const data = parseArtifactRefData({ summary: 'only summary' });
    expect(data?.branch).toBeNull();
    expect(data?.commitSha).toBeNull();
    expect(data?.relativePaths).toEqual([]);
  });
});

describe('parseItemOpData', () => {
  it('parses valid item.op payloads', () => {
    expect(parseItemOpData({ action: 'add', itemId: 'i1', title: 'Fix sync' })).toMatchObject({
      action: 'add',
      itemId: 'i1',
      title: 'Fix sync',
    });
    expect(
      parseItemOpData({ action: 'status', itemId: 'i1', status: 'review' })?.status,
    ).toBe('review');
  });

  it('rejects unknown actions and malformed data', () => {
    expect(parseItemOpData({ action: 'explode', itemId: 'i1' })).toBeNull();
    expect(parseItemOpData({ action: 'add' })).toBeNull();
    expect(parseItemOpData(undefined)).toBeNull();
  });

  it('drops non-enum status values', () => {
    expect(parseItemOpData({ action: 'status', itemId: 'i1', status: 'weird' })?.status).toBeNull();
  });
});

describe('parseHandoffDispatchData / parseHandoffAckData', () => {
  const dispatch = {
    handoffId: 'h1',
    autopilotRunId: 'ap1',
    hopIndex: 2,
    targetAgentId: 'dev_a:agent-1',
    objective: 'Fix the build',
    expectedAction: 'patch + gate',
    doneCriteria: ['tsc green', 'vitest green'],
    summary: 'go',
    artifactRefs: ['ev-1'],
  };

  it('parses a full dispatch payload', () => {
    expect(parseHandoffDispatchData(dispatch)).toMatchObject({
      handoffId: 'h1',
      hopIndex: 2,
      doneCriteria: ['tsc green', 'vitest green'],
    });
  });

  it('requires handoffId/autopilotRunId/targetAgentId/objective', () => {
    expect(parseHandoffDispatchData({ ...dispatch, handoffId: '' })).toBeNull();
    expect(parseHandoffDispatchData({ ...dispatch, autopilotRunId: null })).toBeNull();
    expect(parseHandoffDispatchData({ ...dispatch, targetAgentId: undefined })).toBeNull();
    expect(parseHandoffDispatchData({ ...dispatch, objective: '' })).toBeNull();
  });

  it('defaults hopIndex to 0 when absent', () => {
    const { hopIndex, ...rest } = dispatch;
    expect(parseHandoffDispatchData(rest)?.hopIndex).toBe(0);
  });

  it('parses ack payloads and rejects unknown statuses', () => {
    expect(parseHandoffAckData({ handoffId: 'h1', status: 'completed', note: 'done' }))
      .toMatchObject({ status: 'completed', note: 'done' });
    expect(parseHandoffAckData({ handoffId: 'h1', status: 'exploded' })).toBeNull();
    expect(parseHandoffAckData({ status: 'claimed' })).toBeNull();
  });
});

describe('parseAutopilotControlData', () => {
  it('parses start/pause/resume/stop payloads', () => {
    expect(
      parseAutopilotControlData({
        autopilotRunId: 'ap1',
        action: 'start',
        maxHandoffHops: 6,
        goal: 'ship lane 4',
      }),
    ).toMatchObject({ action: 'start', maxHandoffHops: 6, goal: 'ship lane 4' });
  });

  it('rejects unknown actions', () => {
    expect(parseAutopilotControlData({ autopilotRunId: 'ap1', action: 'explode' })).toBeNull();
    expect(parseAutopilotControlData(null)).toBeNull();
  });
});

describe('normalizeAutopilotState / normalizeWorktreeView', () => {
  it('normalizes a valid autopilot projection', () => {
    const view = normalizeAutopilotState({
      autopilotRunId: 'ap1',
      status: 'running',
      goal: 'go',
      maxHandoffHops: 6,
      currentHop: 2,
      stagnationCount: 0,
      updatedAt: 123,
    });
    expect(view?.status).toBe('running');
    expect(view?.currentHop).toBe(2);
  });

  it('returns null for unknown statuses or malformed shapes', () => {
    expect(normalizeAutopilotState({ autopilotRunId: 'a', status: 'flying' })).toBeNull();
    expect(normalizeAutopilotState({ status: 'running' })).toBeNull();
    expect(normalizeAutopilotState('x')).toBeNull();
  });

  it('normalizes a valid worktree projection', () => {
    const view = normalizeWorktreeView({
      roomId: 'r1',
      worktreeId: 'wt1',
      worktreePath: '/tmp/wt',
      branch: 'collab/r1/x',
      dirty: true,
      aheadCount: 3,
      repoRoot: '/repo',
    });
    expect(view?.dirty).toBe(true);
    expect(view?.aheadCount).toBe(3);
  });

  it('requires room/worktree/path/branch/repoRoot', () => {
    expect(
      normalizeWorktreeView({ roomId: 'r1', worktreeId: 'wt1', branch: 'b', repoRoot: '/r' }),
    ).toBeNull();
  });

  it('normalizes worktree arrays and legacy single objects', () => {
    const wt = {
      roomId: 'r1',
      worktreeId: 'wt1',
      worktreePath: '/tmp/wt1',
      branch: 'flint-collab/r1-a',
      dirty: false,
      aheadCount: 1,
      repoRoot: '/repo',
    };
    expect(normalizeWorktreeList([wt, { bad: true }])).toHaveLength(1);
    expect(normalizeWorktreeList(wt)).toHaveLength(1);
    expect(normalizeWorktreeList(null)).toEqual([]);
  });

  it('normalizes structured, JSON-string, legacy plain-text, and malformed item notes', () => {
    expect(normalizeItemNotes([{ author: 'Alice', body: 'ok', createdAt: 5 }])).toEqual([
      { author: 'Alice', body: 'ok', createdAt: 5 },
    ]);
    expect(
      normalizeItemNotes(JSON.stringify([{ author: 'Bob', body: 'json', createdAt: 9 }])),
    ).toEqual([{ author: 'Bob', body: 'json', createdAt: 9 }]);
    expect(normalizeItemNotes('line 1\n\nline 2', 77)).toEqual([
      { author: 'legacy', body: 'line 1', createdAt: 77 },
      { author: 'legacy', body: 'line 2', createdAt: 77 },
    ]);
    expect(normalizeItemNotes(null)).toEqual([]);
    expect(normalizeItemNotes(123)).toEqual([]);
  });
});

describe('timeline kind helpers', () => {
  it('recognizes Phase 2 kinds and rejects chat.message', () => {
    for (const kind of ['artifact.ref', 'item.op', 'handoff.dispatch', 'handoff.ack', 'autopilot.control']) {
      expect(isPhase2TimelineKind(kind)).toBe(true);
    }
    expect(isPhase2TimelineKind('chat.message')).toBe(false);
    expect(isPhase2TimelineKind('room.meta')).toBe(false);
  });
});

describe('shortCommitSha', () => {
  it('truncates long shas to 7 chars', () => {
    expect(shortCommitSha('abcdef1234567890')).toBe('abcdef1');
  });

  it('keeps short shas and returns null for empty input', () => {
    expect(shortCommitSha('abc')).toBe('abc');
    expect(shortCommitSha('')).toBeNull();
    expect(shortCommitSha(null)).toBeNull();
    expect(shortCommitSha(undefined)).toBeNull();
  });
});

describe('parseCapabilityTags', () => {
  it('splits on commas and whitespace and dedupes', () => {
    expect(parseCapabilityTags('macos-arm64, gpu05-gate  macos-arm64\nelectron-build')).toEqual([
      'macos-arm64',
      'gpu05-gate',
      'electron-build',
    ]);
  });

  it('returns an empty list for blank input', () => {
    expect(parseCapabilityTags('  ')).toEqual([]);
  });
});
