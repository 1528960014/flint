import { expect, it, vi } from 'vitest';
import { click, focus, mount } from '@/ui/primitives/__tests__/harness';
import { GitChangesPanel } from './GitChangesPanel';

it('waits for the status receipt and follows focus into the destination on stage and unstage', async () => {
  const stage = vi.fn(), unstage = vi.fn(), path = 'nested/file.txt';
  const panel = (staged: boolean, busy = false) => {
    const file = { path, status: 'M', staged };
    return <GitChangesPanel selectedFile={null} busy={busy}
      status={{ branch: 'main', ahead: 0, behind: 0, staged: staged ? [file] : [], unstaged: staged ? [] : [file], untracked: [] }}
      onSelectFile={vi.fn()} onStageFiles={stage} onUnstageFiles={unstage} onCommit={async () => {}} />;
  };
  const { host, render } = await mount(panel(false));
  const action = (group: string) => host.querySelector<HTMLButtonElement>('[data-git-group="' + group + '"] [data-git-row-action]');
  await focus(action('unstaged')!); await click(action('unstaged')!); await render(panel(false, true));
  expect(stage.mock.calls).toEqual([[[path]]]);
  expect(action('staged')).toBeNull();
  await render(panel(true));
  expect(action('unstaged')).toBeNull(); expect(document.activeElement).toBe(action('staged'));
  await click(action('staged')!); await render(panel(false));
  expect(unstage.mock.calls).toEqual([[[path]]]);
  expect(document.activeElement).toBe(action('unstaged'));
  expect(host.querySelectorAll('[data-git-change-row]')).toHaveLength(1);
});
