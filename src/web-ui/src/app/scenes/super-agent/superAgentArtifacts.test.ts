// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { ApprovalItem, DelegationRecord, MissionRecord, WorkerRunRecord } from '@/core/super-agent';
import {
  artifactToPanelContent,
  collectSuperAgentArtifacts,
  createPinnedPreviewItem,
  inferArtifactKindFromTarget,
} from './superAgentArtifacts';

const mission: MissionRecord = {
  id: 'm-brief', title: 'Audit shell', summary: 'Inspect the lifecycle.', leadAssistantId: 'alpha',
  kind: 'solo', status: 'completed', delegatedByChief: true, retryCount: 0, maxRetries: 2,
  createdAt: '', updatedAt: '',
};

function project(
  overrides: Partial<MissionRecord>,
  delegation?: Pick<DelegationRecord, 'status'> & Partial<Pick<DelegationRecord, 'summary' | 'lastReport'>>,
  workers: WorkerRunRecord[] = [],
  pendingApprovals: ApprovalItem[] = [],
) {
  return collectSuperAgentArtifacts({
    assistants: [], pinnedItems: [],
    overview: {
      missions: [{ ...mission, ...overrides }], workers, pendingApprovals,
      delegations: delegation ? [{
        delegationId: 'd-brief', missionId: mission.id, targetAssistantId: mission.leadAssistantId,
        title: mission.title, summary: mission.summary, createdAt: '', updatedAt: '', ...delegation,
      }] : [],
    },
  });
}

function handoff(summary: string): WorkerRunRecord {
  return {
    id: 'w-brief', missionId: mission.id, leadAssistantId: 'alpha', title: 'Shell audit',
    roleName: 'Reviewer', status: 'completed', templateId: 'review', engine: 'code', layer: 0,
    usesWorktree: false, retryRound: 0, startedAt: '', updatedAt: '',
    mandate: { goal: '', allowedPaths: [], forbiddenPaths: [], doneMeans: '', isolateWorktree: false, readonly: true },
    handoff: { workerId: 'w-brief', missionId: mission.id, leadAssistantId: 'alpha', engine: 'code', summary, filesChanged: [], pitfalls: [] },
  };
}

describe('superAgentArtifacts', () => {
  it('infers preview artifact kinds accurately across web, image, pdf, markdown, and code targets', () => {
    expect(inferArtifactKindFromTarget('http://localhost:5173/app')).toBe('web');
    expect(inferArtifactKindFromTarget('/tmp/report/index.html')).toBe('web');
    expect(inferArtifactKindFromTarget('/tmp/output/shot.png')).toBe('image');
    expect(inferArtifactKindFromTarget('/tmp/docs/spec.pdf')).toBe('pdf');
    expect(inferArtifactKindFromTarget('/tmp/docs/README.md')).toBe('markdown');
    expect(inferArtifactKindFromTarget('/tmp/src/App.tsx')).toBe('code');
  });

  it('maps artifacts to native FlexiblePanel PanelContent descriptors', () => {
    const pinnedWeb = createPinnedPreviewItem('http://localhost:4173/preview')!;
    const webPanel = artifactToPanelContent({
      id: pinnedWeb.id,
      kind: 'web',
      title: pinnedWeb.title,
      subtitle: pinnedWeb.target,
      sourceLabel: '已钉选',
      url: pinnedWeb.target,
      pinned: true,
    });
    expect(webPanel.type).toBe('browser');
    expect(webPanel.data.url).toBe('http://localhost:4173/preview');

    const htmlPanel = artifactToPanelContent({
      id: 'html-1',
      kind: 'web',
      title: 'demo.html',
      subtitle: '/proj/demo.html',
      sourceLabel: 'worker',
      filePath: '/proj/demo.html',
      workspaceId: 'ws-1',
    });
    expect(htmlPanel.type).toBe('html-preview');
    expect(htmlPanel.data.filePath).toBe('/proj/demo.html');

    const imgPanel = artifactToPanelContent({
      id: 'img-1',
      kind: 'image',
      title: 'banner.png',
      subtitle: '/proj/banner.png',
      sourceLabel: 'worker',
      workspaceId: 'ws-img',
      filePath: '/proj/banner.png',
    });
    expect(imgPanel.type).toBe('image-viewer');
    expect(imgPanel.data.workspaceId).toBe('ws-img');

    const codePanel = artifactToPanelContent({
      id: 'code-1',
      kind: 'code',
      title: 'index.ts',
      subtitle: '/proj/index.ts',
      sourceLabel: 'worker',
      filePath: '/proj/index.ts',
    });
    expect(codePanel.type).toBe('code-editor');
    expect(codePanel.data.readOnly).toBe(true);
  });

  it.each([
    '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 167h58m45s.',
    "Operation outcome is unknown: The ACP agent did not confirm the stop. Check the previous turn's work before sending it again.",
    '⚠️ NOT_FOUND (code 404): Requested entity was not found.',
    '任务已中断',
    'Worker turn cancelled',
    'Worker turn completed',
    'Host exited before the receiving turn settled',
  ])('does not promote a standalone notice even when completion was recorded: %s', notice => {
    const items = project({
      artifacts: [{ id: 'inline', kind: 'report', title: 'Report', summary: notice, createdAt: '' }],
    }, { status: 'completed', lastReport: notice }, [handoff(notice)]);
    // In particular, do not fall back to the perfectly readable *dispatch instructions*.
    expect(items).toEqual([]);
  });

  it.each(['queued', 'starting', 'running', 'waiting', 'failed', 'interrupted', 'cancelled'] as const)(
    'does not synthesize a delivery from the mandate of a %s delegation', status => {
      expect(project({}, { status })).toEqual([]);
    },
  );

  it('keeps actual files even after a failed run, without inventing a delivery brief', () => {
    const worker = handoff('Worker turn cancelled');
    worker.status = 'stopped';
    worker.handoff!.filesChanged = ['findings.md'];
    expect(project({ status: 'failed' }, { status: 'failed', lastReport: 'Engine disconnected' }, [worker]))
      .toMatchObject([{ kind: 'markdown', filePath: 'findings.md', workerId: worker.id }]);
    expect(project({ status: 'planned' })).toEqual([]);
    expect(project({}, { status: 'starting', lastReport: 'Waiting for a worker slot' })).toEqual([]);
    expect(project({}, { status: 'completed' })).toEqual([]); // only an echo of the recorded mandate
    expect(project({ status: 'running' }, { status: 'running', lastReport: 'Findings: two listeners leaked.' })[0]?.kind)
      .toBe('report');
    expect(project({ status: 'running' }, { status: 'running', lastReport: mission.summary })).toEqual([]);
  });

  it('keeps short deliveries, a legacy completed summary and a report which quotes a provider error', () => {
    const report = '⚠ NOT_FOUND (code 404): Requested entity was not found.\n\nFixed routing and verified all 12 endpoints.';
    expect(project({}, { status: 'completed', lastReport: report })[0]).toMatchObject({ subtitle: report });
    expect(project({ summary: '3/3 passed' })[0]).toMatchObject({ title: mission.title, subtitle: '3/3 passed' });
    expect(project({ summary: mission.title })).toEqual([]);
    expect(project({ summary: 'Completed: replaced the leaked listener.' })[0]?.kind).toBe('report');
    expect(project({ title: '\uFFFD' }, { status: 'completed', lastReport: report })[0]?.title)
      .toBe('Fixed routing and verified all 12 endpoints.');
  });

  it('uses the same legible title for the list, panel and generated H1 without changing the source identity', () => {
    const broken = '\uFFFD,ts...\u0007\uFFFD';
    const body = '# ' + broken + '\r\n\r\n## **Shell lifecycle audit**\n\nThree leaks were fixed.';
    const worker = { ...handoff(body), title: '\uFFFD Antigravity \uFFFD' };
    const items = project({
      title: broken,
      artifacts: [{ id: 'inline', kind: 'report', title: '\u0006□□', summary: body, createdAt: '' }],
    }, { status: 'completed', lastReport: body }, [worker]);
    expect(items.map(a => a.title)).toEqual(['Shell lifecycle audit', 'Antigravity · 交付报告', 'Shell lifecycle audit']);
    expect(items.map(a => a.id)).toEqual(['mission-artifact:m-brief:inline', 'worker-report:w-brief', 'mission-report:m-brief']);
    for (const a of items) {
      const panel = artifactToPanelContent(a);
      expect(panel.title).toBe(a.title);
      expect(panel.data).toMatch(/^# (?:Shell lifecycle audit|Antigravity)\n/);
      expect(panel.data).toContain('Three leaks were fixed.');
      expect(panel.data).not.toMatch(/[\uFFFD\u0006\u0007□]/u);
      expect(a.missionId).toBe(mission.id);
    }
  });

  it('recovers control-separated words and uses a stable ID if no readable title or summary survives', () => {
    expect(project({ title: 'Shell\u0001audit', summary: '3/3' })[0]?.title).toBe('Shell audit');
    const symbolDiff = '```diff\n- []\n+ {}\n```';
    expect(project({ title: '\uFFFD', summary: symbolDiff })[0]?.title).toBe(mission.id);
    expect(project({ title: '\uFFFD' }, { status: 'completed', lastReport: symbolDiff })[0]?.title)
      .toBe(mission.title); // readable delegation title still locates the task
    expect(project({ title: '审计 🧪 — Δ', summary: '3/3' })[0]?.title).toBe('审计 🧪 — Δ');
  });

  it('omits structured placeholder web targets but retains a real companion file and explicit pins', () => {
    const url = 'https://preview.test/aaa';
    const web = { id: 'web', kind: 'web' as const, title: 'Preview', url, createdAt: '' };
    const items = project({ summary: '', artifacts: [
      web, { ...web, id: 'bare', url: 'preview.test/aaa' }, { ...web, id: 'file', path: '/work/demo.html' },
    ] });
    expect(items).toMatchObject([{ filePath: '/work/demo.html', url: undefined }]);

    const pins = [url, '/work/notes.md'].map(target => createPinnedPreviewItem(target)!);
    const pinned = collectSuperAgentArtifacts({ overview: null, assistants: [], pinnedItems: pins });
    expect(pinned.map(artifact => artifactToPanelContent(artifact).type)).toEqual(['browser', 'markdown-editor']);
    expect(pinned[0].url).toBe(url);
  });

  it('omits an error-only review brief but keeps actionable diffs and review reports', () => {
    const review: ApprovalItem = {
      id: 'review', kind: 'accept_readonly', missionId: mission.id, leadAssistantId: 'alpha',
      title: '\uFFFD', summary: 'Individual quota reached.', createdAt: '', status: 'pending', options: [],
    };
    const items = project({ status: 'failed' }, undefined, [], [
      review, { ...review, id: 'diff', kind: 'merge_worktree', diffStats: '+2 -1' },
      { ...review, id: 'notes', summary: '## Benchmark results' },
    ]);
    expect(items).toMatchObject([
      { kind: 'diff', approvalId: 'diff' },
      { kind: 'report', approvalId: 'notes', title: 'Benchmark results' },
    ]);
  });

  it('collects structured mission.artifacts reported by backend', () => {
    const collected = project({
      title: 'Ship preview', summary: 'Done',
      artifacts: [{
        id: 'art-1', kind: 'web', title: 'Prototype Demo', url: 'http://localhost:5173/demo',
        summary: 'Interactive preview', createdAt: '2026-12-05T10:00:00Z',
      }],
    });
    expect(collected[0]?.kind).toBe('web');
    expect(collected[0]?.url).toBe('http://localhost:5173/demo');
    expect(collected[0]?.title).toBe('Prototype Demo');
  });
});
