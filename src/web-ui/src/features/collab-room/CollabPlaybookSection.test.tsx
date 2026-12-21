// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollabPlaybookSection, splitGuidePaths } from './CollabPlaybookSection';
import type { RoomPlaybook } from './types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string) => key;

const playbook: RoomPlaybook = {
  repoGuidePaths: ['AGENTS-CN.md'],
  sharedRulesMarkdown: 'Be concise.',
};

async function mountSection(
  props: Partial<Parameters<typeof CollabPlaybookSection>[0]> = {},
): Promise<{ container: HTMLDivElement; root: Root; onSave: ReturnType<typeof vi.fn> }> {
  const onSave = vi.fn(async () => {});
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <CollabPlaybookSection playbook={playbook} saving={false} t={t} onSave={onSave} {...props} />,
    );
  });
  return { container, root, onSave };
}

describe('splitGuidePaths', () => {
  it('splits on commas and newlines, trims and dedupes', () => {
    expect(splitGuidePaths('AGENTS-CN.md, docs/collab.md\nAGENTS-CN.md , readme')).toEqual([
      'AGENTS-CN.md',
      'docs/collab.md',
      'readme',
    ]);
  });

  it('drops blank fragments', () => {
    expect(splitGuidePaths('  a , , b ')).toEqual(['a', 'b']);
    expect(splitGuidePaths('')).toEqual([]);
  });
});

describe('CollabPlaybookSection', () => {
  let mounted: ReturnType<typeof mountSection> | null = null;

  afterEach(() => {
    if (mounted) act(() => mounted.root.unmount());
    mounted?.container.remove();
  });

  it('seeds drafts from the room playbook and saves the parsed paths', async () => {
    mounted = await mountSection();
    const el = mounted.container;
    const paths = el.querySelector<HTMLInputElement>('[data-testid="collab-playbook-paths"]');
    expect(paths?.value).toBe('AGENTS-CN.md');
    expect(
      (el.querySelector('[data-testid="collab-playbook-rules"]') as HTMLTextAreaElement)?.value,
    ).toBe('Be concise.');
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    nativeSetter.call(paths!, 'AGENTS-CN.md, docs/collab.md');
    paths!.dispatchEvent(new Event('input', { bubbles: true }));
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="collab-playbook-save"]')?.click();
    });
    expect(mounted!.onSave).toHaveBeenCalledWith(
      ['AGENTS-CN.md', 'docs/collab.md'],
      'Be concise.',
    );
  });

  it('defaults to AGENTS-CN.md when the room has no playbook', async () => {
    mounted = await mountSection({ playbook: null });
    const paths = mounted.container.querySelector<HTMLInputElement>(
      '[data-testid="collab-playbook-paths"]',
    );
    expect(paths?.value).toBe('AGENTS-CN.md');
  });

  it('disables saving while a save is in flight', async () => {
    mounted = await mountSection({ saving: true });
    const save = mounted.container.querySelector<HTMLButtonElement>(
      '[data-testid="collab-playbook-save"]',
    );
    expect(save?.disabled).toBe(true);
  });
});
