import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Button, DialogTitle, EmptyState, ModalShell, SidebarFrame, SplitPane } from '@/ui';
import { click, find, key, mount, slot } from '../primitives/__tests__/harness';

describe.each(['normal', 'reduce'])('layout under %s motion', policy => {
  it('retains the primary node, removes hidden actions, and delegates close refusal to Dialog', async () => {
    document.documentElement.dataset.flintReducedMotion = policy;
    try {
      const open = vi.fn();
      const tree = (show: boolean) => <SplitPane primary={<Button onClick={open}>主区</Button>} secondaryVisible={show}
        secondary={<SidebarFrame id="files" footer={<Button>导入</Button>}><EmptyState kind="no-match" /></SidebarFrame>} />;
      const v = await mount(tree(true)), primary = slot('split-primary').firstElementChild;
      expect(slot('sidebar-body').textContent).toContain('没有匹配');
      await v.render(tree(false));
      expect(slot('split-primary').firstElementChild).toBe(primary);
      expect(document.querySelector('[data-slot=sidebar-footer]')).toBeNull();
      await click(slot('button')); expect(open).toHaveBeenCalledTimes(1);
      await v.render(<SidebarFrame collapsed id="files"><Button>隐藏动作</Button></SidebarFrame>);
      expect(find('#files').hidden).toBe(true); expect(document.querySelector('button')).toBeNull();
      const close = vi.fn();
      await v.render(<ModalShell open onOpenChange={close} canClose={() => false} sidebarLabel="设置分区" sidebar={<Button>外观</Button>}>
        <DialogTitle>设置</DialogTitle><p>{'long/path/'.repeat(10)}</p></ModalShell>);
      expect(slot('modal-shell-nav').getAttribute('aria-label')).toBe('设置分区');
      await key(slot('button'), 'Escape');
      expect(close).not.toHaveBeenCalled();
      expect(slot('modal-shell-body').textContent).toContain('long/path');
    } finally { await act(async () => { delete document.documentElement.dataset.flintReducedMotion; }); }
  });
});
