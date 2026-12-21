// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CollabArtifactCard } from './CollabArtifactCard';
import type { CollabArtifactDiffResponse } from './types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, options?: Record<string, unknown>) =>
  options && 'count' in options ? `${key}:${options.count}` : key;

const artifact = {
  branch: 'collab/rm1/lane4',
  commitSha: 'abcdef1234567890',
  diffStats: '5 files changed',
  summary: 'Lane 4 delivery',
  relativePaths: ['src/a.ts', 'src/b.ts'],
  gitRemoteRef: 'refs/heads/collab/rm1/lane4',
  senderAgentId: 'dev_a:agent-1',
};

async function mountCard(
  props: Partial<Parameters<typeof CollabArtifactCard>[0]> = {},
): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <CollabArtifactCard eventId="ev-1" artifact={artifact} t={t} {...props} />,
    );
  });
  return { container, root };
}

describe('CollabArtifactCard', () => {
  let mounted: { container: HTMLDivElement; root: Root } | null = null;

  beforeEach(() => {
    mounted = null;
  });

  afterEach(() => {
    if (mounted) act(() => mounted.root.unmount());
    mounted?.container.remove();
  });

  it('renders branch, short commit sha, diffStats and file chips', async () => {
    mounted = await mountCard();
    const el = mounted.container;
    expect(el.querySelector('[data-testid="collab-artifact-card-ev-1"]')).not.toBeNull();
    expect(el.querySelector('.collab-room__artifact-branch')?.textContent).toContain(
      'collab/rm1/lane4',
    );
    expect(el.querySelector('.collab-room__artifact-sha')?.textContent).toBe('abcdef1');
    expect(el.querySelector('.collab-room__artifact-diffstats')?.textContent).toBe(
      '5 files changed',
    );
    const files = el.querySelector('[data-testid="collab-artifact-files"]');
    expect(files?.textContent).toContain('src/a.ts');
  });

  it('truncates long file lists with a more-count chip', async () => {
    const many = Array.from({ length: 15 }, (_, i) => `src/file${i}.ts`);
    mounted = await mountCard({ artifact: { ...artifact, relativePaths: many } });
    expect(mounted.container.textContent).toContain('collabRoom.artifact.moreFiles:3');
  });

  it('lazily fetches and renders the diff behind the view-diff toggle', async () => {
    const onGetDiff = vi.fn(async (): Promise<CollabArtifactDiffResponse> => ({
      diffText: ['-old', '+new'].join('\n'),
      diffStats: null,
      files: ['src/a.ts'],
    }));
    mounted = await mountCard({ onGetDiff });
    const el = mounted.container;
    expect(el.querySelector('[data-testid="collab-artifact-diff"]')).toBeNull();

    await act(async () => {
      el
        .querySelectorAll<HTMLButtonElement>('.collab-room__artifact-actions button')
        .forEach(b => {
          if (b.textContent?.includes('collabRoom.artifact.viewDiff')) b.click();
        });
    });
    expect(onGetDiff).toHaveBeenCalledWith('ev-1');
    const viewer = el.querySelector('[data-testid="collab-diff-viewer"]');
    expect(viewer).not.toBeNull();
    // The unified diff renderer starts collapsed; expand its own toggle.
    await act(async () => {
      viewer!.querySelector<HTMLButtonElement>('.collab-room__diff-toggle')?.click();
    });
    const code = el.querySelector('[data-testid="collab-diff-code"]');
    expect(code).not.toBeNull();
    expect(code?.textContent).toContain('+new');
  });

  it('shows a fetch error placeholder when the diff fetch rejects', async () => {
    const onGetDiff = vi.fn(async () => null);
    mounted = await mountCard({ onGetDiff });
    const el = mounted.container;
    await act(async () => {
      el
        .querySelectorAll<HTMLButtonElement>('.collab-room__artifact-actions button')
        .forEach(b => {
          if (b.textContent?.includes('collabRoom.artifact.viewDiff')) b.click();
        });
    });
    expect(el.querySelector('[data-testid="collab-artifact-diff"]')?.textContent).toContain(
      'collabRoom.artifact.diffUnavailable',
    );
  });

  it('fires the checkout callback once and shows the queued state', async () => {
    const onCheckout = vi.fn();
    mounted = await mountCard({ onCheckout });
    const el = mounted.container;
    const btn = () =>
      el.querySelector<HTMLButtonElement>('[data-testid="collab-artifact-checkout-ev-1"]');
    await act(async () => {
      btn()?.click();
    });
    expect(onCheckout).toHaveBeenCalledWith('ev-1');
    expect(btn()?.textContent).toContain('collabRoom.artifact.checkoutQueued');
  });
});
