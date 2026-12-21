// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollabAutopilotBar } from './CollabAutopilotBar';
import type { RoomAutopilotStateView, RoomWorktreeView } from './types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, options?: Record<string, unknown>) => {
  if (options && 'hop' in options && 'max' in options) {
    return `${key}:${options.hop}/${options.max}`;
  }
  if (options && 'count' in options) return `${key}:${options.count}`;
  return key;
};

const autopilot: RoomAutopilotStateView = {
  autopilotRunId: 'ap1',
  status: 'running',
  goal: 'ship lane 4',
  maxHandoffHops: 6,
  currentHop: 2,
  stagnationCount: 0,
  updatedAt: 100,
};

const worktree: RoomWorktreeView = {
  roomId: 'r1',
  worktreeId: 'wt1',
  worktreePath: 'C:/repo/.worktrees/wt1',
  branch: 'collab/r1/lane4',
  headSha: 'abcdef1',
  dirty: true,
  aheadCount: 3,
  repoRoot: 'C:/repo',
};

async function mountBar(
  props: Partial<Parameters<typeof CollabAutopilotBar>[0]> = {},
): Promise<{ container: HTMLDivElement; root: Root; onPublishArtifact: ReturnType<typeof vi.fn>; onAutopilotControl: ReturnType<typeof vi.fn> }> {
  const onPublishArtifact = vi.fn(async () => {});
  const onAutopilotControl = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <CollabAutopilotBar
        autopilot={autopilot}
        worktree={worktree}
        workspaces={[{ workspaceId: 'ws-1', displayName: 'Flint repo' }]}
        selectedWorkspaceId="ws-1"
        busy={false}
        t={t}
        onWorkspaceChange={vi.fn()}
        onAutopilotControl={onAutopilotControl}
        onPublishArtifact={onPublishArtifact}
        {...props}
      />,
    );
  });
  return { container, root, onPublishArtifact, onAutopilotControl };
}

describe('CollabAutopilotBar', () => {
  let mounted: ReturnType<typeof mountBar> | null = null;

  afterEach(() => {
    if (mounted) act(() => mounted.root.unmount());
    mounted?.container.remove();
  });

  it('renders the running status pill, hop counter and worktree chip', async () => {
    mounted = await mountBar();
    const el = mounted.container;
    expect(el.querySelector('[data-testid="collab-autopilot-status"]')?.textContent).toBe(
      'collabRoom.autopilot.status.running',
    );
    expect(el.querySelector('[data-testid="collab-autopilot-hops"]')?.textContent).toBe(
      'collabRoom.autopilot.hops:2/6',
    );
    expect(el.querySelector('[data-testid="collab-worktree-chip"]')?.textContent).toContain(
      'collab/r1/lane4',
    );
    expect(el.querySelector('.is-dirty')?.textContent).toBe('collabRoom.autopilot.worktreeDirty');
    expect(el.textContent).toContain('collabRoom.autopilot.ahead:3');
  });

  it('falls back to idle + no worktree when nothing is projected', async () => {
    mounted = await mountBar({ autopilot: null, worktree: null });
    const el = mounted.container;
    expect(el.querySelector('[data-testid="collab-autopilot-status"]')?.textContent).toBe(
      'collabRoom.autopilot.status.idle',
    );
    expect(el.querySelector('[data-testid="collab-worktree-empty"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="collab-autopilot-start"]')).not.toBeNull();
  });

  it('routes control buttons to onAutopilotControl', async () => {
    mounted = await mountBar();
    const el = mounted.container;
    const pause = el.querySelector<HTMLButtonElement>('[data-testid="collab-autopilot-pause"]');
    pause?.click();
    expect(mounted.onAutopilotControl).toHaveBeenCalledWith('pause');
    const stop = el.querySelector<HTMLButtonElement>('[data-testid="collab-autopilot-stop"]');
    stop?.click();
    expect(mounted.onAutopilotControl).toHaveBeenCalledWith('stop');
  });

  it('shows pause/resume/stop actions for paused_for_human', async () => {
    mounted = await mountBar({ autopilot: { ...autopilot, status: 'paused_for_human', pauseReason: 'needs approval' } });
    const el = mounted.container;
    expect(el.querySelector('[data-testid="collab-autopilot-resume"]')).not.toBeNull();
    expect(el.querySelector('.collab-room__autopilot-pause-reason')?.textContent).toBe(
      'needs approval',
    );
  });

  it('publishes a delivery card from the dialog', async () => {
    mounted = await mountBar();
    const el = mounted.container;
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="collab-publish-open"]')?.click();
    });
    expect(el.querySelector('[data-testid="collab-publish-dialog"]')).not.toBeNull();
    const summary = el.querySelector<HTMLTextAreaElement>('[data-testid="collab-publish-summary"]');
    const textareaSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    textareaSetter.call(summary!, 'Lane 4 delivered');
    summary!.dispatchEvent(new Event('input', { bubbles: true }));
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="collab-publish-submit"]')?.click();
    });
    expect(mounted!.onPublishArtifact).toHaveBeenCalledWith({
      summary: 'Lane 4 delivered',
      workspaceId: 'ws-1',
      autoCommit: true,
      pushBranch: false,
    });
  });

  it('renders multi-worktree count badge from worktrees array', async () => {
    const wt2: RoomWorktreeView = {
      ...worktree,
      worktreeId: 'wt2',
      branch: 'collab/r1/review',
      dirty: false,
      aheadCount: 0,
    };
    mounted = await mountBar({ worktree: null, worktrees: [worktree, wt2] });
    const chip = mounted.container.querySelector('[data-testid="collab-worktree-chip"]');
    expect(chip?.textContent).toContain('collab/r1/lane4');
    expect(chip?.getAttribute('title')).toContain('collab/r1/review');
    expect(
      mounted.container.querySelector('[data-testid="collab-worktree-extra-count"]')?.textContent,
    ).toBe('collabRoom.badges.moreCapabilities:1');
  });
});
