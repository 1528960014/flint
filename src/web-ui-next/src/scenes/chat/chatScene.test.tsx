import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentRef } from '@/domains/contracts/layout';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { PermissionApprovalBar } from './PermissionApprovalBar';
import { ReadonlyFileDiffPane } from './ReadonlyFileDiffPane';
import { ToolCallCard } from './ToolCallCard';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('scenes/chat component contracts', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useChatStreamStore.getState().resetAll();
    useChatInteractionStore.getState().resetAll();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('ToolCallCard triggers onOpenPreview for file-preview and diff-preview refs', () => {
    const opened: ContentRef[] = [];
    act(() => {
      root.render(
        <ToolCallCard
          workspaceId="ws-1"
          onOpenPreview={ref => opened.push(ref)}
          item={{
            itemId: 'i1',
            turnId: 't1',
            kind: 'tool_call',
            status: 'completed',
            text: 'Edited file',
            toolCallId: 'tc1',
            toolName: 'edit_file',
            toolInput: { filePath: 'src/app.ts' },
            toolOutput: { diff: '@@ -1,1 +1,2 @@\n-old\n+new\n+more' },
            createdAt: 1,
            updatedAt: 2,
          }}
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const diffBtn = buttons.find(b => b.textContent?.includes('Diff'));
    const previewBtn = buttons.find(b => b.textContent?.includes('预览'));
    expect(diffBtn).toBeTruthy();
    expect(previewBtn).toBeTruthy();

    act(() => {
      diffBtn?.click();
      previewBtn?.click();
    });

    expect(opened[0]?.kind).toBe('diff-preview');
    expect(opened[1]).toEqual({
      kind: 'file-preview',
      workspaceId: 'ws-1',
      path: 'src/app.ts',
    });
  });

  it('PermissionApprovalBar renders Allow Once, Allow Always, and Deny buttons for active session', () => {
    useChatInteractionStore.getState().enqueuePermission({
      requestId: 'req-1',
      sessionId: 'sess-1',
      toolName: 'run_command',
      commandPreview: 'cargo test',
      createdAt: 100,
    });

    act(() => {
      root.render(<PermissionApprovalBar sessionId="sess-1" />);
    });

    const labels = Array.from(container.querySelectorAll('button')).map(b => b.textContent?.trim());
    expect(labels).toContain('Allow Once');
    expect(labels).toContain('Allow Always');
    expect(labels).toContain('Deny');
    expect(container.textContent).toContain('cargo test');
  });

  it('ReadonlyFileDiffPane renders inline unified diff with zero Monaco dependency', () => {
    const onClose = vi.fn();
    act(() => {
      root.render(
        <ReadonlyFileDiffPane
          onClose={onClose}
          contentRef={{
            kind: 'diff-preview',
            workspaceId: 'ws-1',
            path: 'src/demo.ts',
            diffText: '@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;',
          }}
        />,
      );
    });

    expect(container.textContent).toContain('src/demo.ts');
    expect(container.textContent).toContain('+1');
    expect(container.textContent).toContain('-1');
    expect(container.querySelector('[data-diff-kind="add"]')).toBeTruthy();
    expect(container.querySelector('[data-diff-kind="del"]')).toBeTruthy();
  });
});
