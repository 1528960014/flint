// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CollabDiffViewer } from './CollabDiffViewer';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, options?: Record<string, unknown>) =>
  options && 'count' in options ? `${key}:${options.count}` : key;

let container: HTMLDivElement;
let root: Root;

async function render(diffText: string, props: Partial<Parameters<typeof CollabDiffViewer>[0]> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<CollabDiffViewer diffText={diffText} t={t} {...props} />);
  });
  return container;
}

describe('CollabDiffViewer', () => {
  beforeEach(() => {
    container = document.createElement('div');
  });

  afterEach(() => {
    if (root) act(() => root.unmount());
    container?.remove();
  });

  const diffText = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 83db48f..bf269f4 100644',
    '@@ -1,3 +1,4 @@',
    ' const one = 1;',
    '-const two = 2;',
    '+const two = 22;',
    '+const three = 3;',
  ].join('\n');

  it('starts collapsed and expands on toggle', async () => {
    const el = await render(diffText);
    expect(el.querySelector('[data-testid="collab-diff-code"]')).toBeNull();
    const toggle = el.querySelector<HTMLButtonElement>('.collab-room__diff-toggle');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      toggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const code = el.querySelector('[data-testid="collab-diff-code"]');
    expect(code).not.toBeNull();
    const lines = code?.querySelectorAll('.collab-room__diff-line');
    expect(lines?.length).toBe(7);
    expect(code?.querySelector('.is-added')?.textContent).toBe('+const two = 22;');
    expect(code?.querySelector('.is-removed')?.textContent).toBe('-const two = 2;');
  });

  it('respects defaultExpanded', async () => {
    const el = await render(diffText, { defaultExpanded: true });
    expect(el.querySelector('[data-testid="collab-diff-code"]')).not.toBeNull();
  });

  it('counts added/removed lines into the summary', async () => {
    const el = await render(diffText);
    const stats = el.querySelector('.collab-room__diff-stats');
    expect(stats?.textContent).toContain('collabRoom.diff.added:2');
    expect(stats?.textContent).toContain('collabRoom.diff.removed:1');
  });

  it('shows the empty placeholder for blank diffs', async () => {
    const el = await render('', { defaultExpanded: true });
    expect(el.querySelector('.collab-room__diff-empty')?.textContent).toContain(
      'collabRoom.diff.empty',
    );
  });
});
