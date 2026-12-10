import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Button, ConnectionBanner, EmptyState, ErrorCard, Skeleton } from '@/ui';
import { click, find, mount, slot } from '../primitives/__tests__/harness';

describe.each(['normal', 'reduce'])('feedback under %s motion', policy => {
  it('keeps a single content tree across mask → ready → mask and never exposes a masked action', async () => {
    document.documentElement.dataset.flintReducedMotion = policy;
    try {
      const tree = (loading: boolean) => <Skeleton loading={loading}><Button>查看内容</Button></Skeleton>;
      const v = await mount(tree(true)), button = slot('button');
      expect(button.closest('[inert]')).toBe(slot('skeleton-content'));
      expect(slot('skeleton-mask').getAttribute('aria-hidden')).toBe('true');
      await v.render(tree(false));
      expect(slot('button')).toBe(button);
      expect(button.closest('[inert], [aria-hidden=true]')).toBeNull();
      expect(slot('skeleton').getAttribute('aria-busy')).toBe('false');
      await v.render(tree(true));
      expect(slot('button')).toBe(button);
      await v.render(<Skeleton className="h-8" />);
      expect(slot('skeleton').getAttribute('aria-hidden')).toBe('true');
    } finally { await act(async () => { delete document.documentElement.dataset.flintReducedMotion; }); }
  });

  it('provides a recovery path independent of color, motion or hover', async () => {
    document.documentElement.dataset.flintReducedMotion = policy;
    try {
      const retry = vi.fn();
      const v = await mount(<EmptyState kind="no-match" action={<Button onClick={retry}>清除条件</Button>} />);
      expect(slot('empty-state').textContent).toContain('关键词');
      await click(slot('button'));
      await v.render(<ErrorCard title="目录未读取" detail="网络中断，请重新连接。" action={<Button onClick={retry}>重新连接</Button>} />);
      expect(find('[role=alert]').textContent).toContain('网络中断');
      await click(slot('button'));
      await v.render(<ConnectionBanner state="recovering" onRetry={retry} />);
      await click(slot('button'));
      expect(retry).toHaveBeenCalledTimes(2);
      await v.render(<ConnectionBanner state="disconnected" detail="套接字已关闭" onRetry={retry} />);
      expect(find('[role=status]').textContent).toContain('套接字已关闭');
      await click(slot('button'));
      expect(retry).toHaveBeenCalledTimes(3);
    } finally { await act(async () => { delete document.documentElement.dataset.flintReducedMotion; }); }
  });
});
