// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { SuperAgentOverview } from '@/core/super-agent';
import {
  artifactToPanelContent,
  collectSuperAgentArtifacts,
  createPinnedPreviewItem,
  inferArtifactKindFromTarget,
} from './superAgentArtifacts';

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
      filePath: '/proj/banner.png',
    });
    expect(imgPanel.type).toBe('image-viewer');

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

  it('collects structured mission.artifacts reported by Phase 2 backend', () => {
    const overview = {
      missions: [
        {
          id: 'm-art',
          leadAssistantId: 'alpha',
          delegatedByChief: true,
          kind: 'solo',
          status: 'completed',
          title: 'Ship preview',
          summary: 'Done',
          artifacts: [
            {
              id: 'art-1',
              kind: 'web',
              title: 'Command Deck Demo',
              url: 'http://localhost:5173/demo',
              summary: 'Interactive preview',
              createdAt: '2026-12-05T10:00:00Z',
            },
          ],
          retryCount: 0,
          maxRetries: 2,
          createdAt: '',
          updatedAt: '',
        },
      ],
      workers: [],
      delegations: [],
      pendingApprovals: [],
    } as unknown as SuperAgentOverview;

    const collected = collectSuperAgentArtifacts({
      overview,
      assistants: [],
      pinnedItems: [],
    });
    expect(collected[0]?.kind).toBe('web');
    expect(collected[0]?.url).toBe('http://localhost:5173/demo');
    expect(collected[0]?.title).toBe('Command Deck Demo');
  });
});
