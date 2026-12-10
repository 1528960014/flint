import { expect, it, vi } from 'vitest';
import { find, focus, input, key, mount } from '@/ui/primitives/__tests__/harness';
import { FileTreePanel, type FileTreePanelProps } from './FileTreePanel';

const base: FileTreePanelProps = {
  rootPath: '/fixture', directoryCache: {}, expandedDirs: {}, loadingDirs: {}, activeFilePath: null,
  dirtyFiles: new Set(), onToggleDir: vi.fn(), onSelectFile: vi.fn(), onRefresh: vi.fn(),
};

it('keeps only the visible part of a large file tree mounted and keyboard-navigates to its last file', async () => {
  const entries = Array.from({ length: 2000 }, (_, i) => ({ path: '/fixture/' + i, name: String(i), isDirectory: false }));
  const { host } = await mount(<FileTreePanel {...base} directoryCache={{ '/fixture': entries }} />);
  const first = find('[role="treeitem"]', host);
  await focus(first); await key(first, 'End');
  expect((document.activeElement as HTMLElement).dataset.treeEntry).toBe('/fixture/1999');
  expect(host.querySelectorAll('[role="treeitem"]').length).toBeLessThan(50);
  expect(host.querySelectorAll('[role="treeitem"][tabindex="0"]')).toHaveLength(1);
});

it('distinguishes a pending filtered listing from an acknowledged empty result', async () => {
  const { render, host } = await mount(<FileTreePanel {...base} loadingDirs={{ '/fixture': true }} />);
  await input(find<HTMLInputElement>('[aria-label="过滤文件"]'), 'missing');
  expect(host.textContent).toContain('加载中');
  expect(host.querySelector('[data-kind="no-match"]')).toBeNull();
  await render(<FileTreePanel {...base} directoryCache={{ '/fixture': [] }} />);
  expect(host.textContent).toContain('没有匹配的文件');
});
