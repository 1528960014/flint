import { beforeEach, describe, expect, it } from 'vitest';
import type { ContentRef } from '@/domains/contracts/layout';
import { domainEventBus } from '@/domains/events/domainEventBus';
import {
  attachWorkbenchLayoutEventBridge,
  deriveResourceId,
  MAX_SECONDARY_WIDTH,
  MIN_SECONDARY_WIDTH,
  useWorkbenchLayoutStore,
} from '../workbenchLayoutStore';

describe('workbenchLayoutStore', () => {
  beforeEach(() => {
    window.localStorage.clear();
    domainEventBus.clear();
    useWorkbenchLayoutStore.getState().reset();
  });

  it('enforces 3-layer ID separation and shares ResourceId across file and file-preview', () => {
    const filePreviewRef: ContentRef = {
      kind: 'file-preview',
      workspaceId: 'ws-1',
      path: 'src/index.ts',
      line: 12,
    };
    const fileEditorRef: ContentRef = {
      kind: 'file',
      workspaceId: 'ws-1',
      path: 'src/index.ts',
    };

    const previewRes = deriveResourceId(filePreviewRef);
    const editorRes = deriveResourceId(fileEditorRef);
    expect(previewRes).toBe('file:ws-1:src/index.ts');
    expect(previewRes).toBe(editorRes);

    useWorkbenchLayoutStore.getState().bindPane('primary', fileEditorRef);
    useWorkbenchLayoutStore.getState().openInSecondaryPane(filePreviewRef);

    const state = useWorkbenchLayoutStore.getState();
    expect(state.panesById.primary?.paneId).toBe('primary');
    expect(state.panesById.secondary?.paneId).toBe('secondary');
    expect(state.panesById.primary?.contentRef?.kind).toBe('file');
    expect(state.panesById.secondary?.contentRef?.kind).toBe('file-preview');
    expect(state.panesById.primary?.resourceId).toBe(state.panesById.secondary?.resourceId);
  });

  it('enforces "click != spread" (点开 ≠ 摊开) when switching sessions', () => {
    const store = useWorkbenchLayoutStore.getState();

    // Selecting a session binds primary only; secondary stays collapsed.
    store.focusSessionInPrimary('sess-1', 'ws-1');
    let state = useWorkbenchLayoutStore.getState();
    expect(state.panesById.primary?.contentRef).toEqual({ kind: 'session', sessionId: 'sess-1' });
    expect(state.secondaryVisible).toBe(false);
    expect(state.layoutTree).toEqual({ type: 'single', paneId: 'primary' });

    // Explicitly opening a diff preview pops open the secondary slot for sess-1.
    store.openInSecondaryPane({
      kind: 'diff-preview',
      workspaceId: 'ws-1',
      path: 'src/app.ts',
      staged: true,
    });
    state = useWorkbenchLayoutStore.getState();
    expect(state.secondaryVisible).toBe(true);
    expect(state.layoutTree.type).toBe('split-2');

    // Switching to another session does NOT spread secondary into it (defaults to chat-only).
    store.focusSessionInPrimary('sess-2', 'ws-1');
    state = useWorkbenchLayoutStore.getState();
    expect(state.panesById.primary?.contentRef).toEqual({ kind: 'session', sessionId: 'sess-2' });
    expect(state.secondaryVisible).toBe(false);
    expect(state.layoutTree).toEqual({ type: 'single', paneId: 'primary' });

    // Switching back to sess-1 restores its remembered split mode.
    store.focusSessionInPrimary('sess-1', 'ws-1');
    expect(useWorkbenchLayoutStore.getState().secondaryVisible).toBe(true);
  });

  it('never reopens a different session’s content for a remembered split', () => {
    const store = useWorkbenchLayoutStore.getState();
    for (const id of ['one', 'two']) {
      store.focusSessionInPrimary(id, 'ws');
      store.openInSecondaryPane({ kind: 'file-preview', workspaceId: 'ws', path: id });
    }
    store.focusSessionInPrimary('one', 'ws');
    expect(useWorkbenchLayoutStore.getState().secondaryVisible).toBe(false);
    store.setSessionPaneMode('ws::one', 'split');
    expect(useWorkbenchLayoutStore.getState().secondaryVisible).toBe(false);
  });

  it('replaces secondary preview in place, toggles same preview closed, and supports Wave 2 easel grid', () => {
    const store = useWorkbenchLayoutStore.getState();
    const refA: ContentRef = { kind: 'file-preview', workspaceId: 'ws-1', path: 'a.ts' };
    const refB: ContentRef = { kind: 'diff-preview', workspaceId: 'ws-1', path: 'b.ts' };

    store.toggleSecondaryPreview(refA);
    expect(useWorkbenchLayoutStore.getState().secondaryVisible).toBe(true);
    expect(useWorkbenchLayoutStore.getState().panesById.secondary?.resourceId).toBe('file:ws-1:a.ts');

    // Opening a different preview replaces secondary slot without spawning tabs.
    store.toggleSecondaryPreview(refB);
    expect(useWorkbenchLayoutStore.getState().panesById.secondary?.resourceId).toBe(
      'diff:ws-1:b.ts:unstaged',
    );
    expect(Object.keys(useWorkbenchLayoutStore.getState().panesById)).toEqual(['primary', 'secondary']);

    // Toggling the same preview closes secondary slot cleanly.
    store.toggleSecondaryPreview(refB);
    expect(useWorkbenchLayoutStore.getState().secondaryVisible).toBe(false);
    expect(useWorkbenchLayoutStore.getState().panesById.secondary?.contentRef).toBeNull();

    // Width clamp + Wave 2 Easel reservation.
    store.setSecondaryWidth(120);
    expect(useWorkbenchLayoutStore.getState().secondaryWidth).toBe(MIN_SECONDARY_WIDTH);
    store.setSecondaryWidth(999);
    expect(useWorkbenchLayoutStore.getState().secondaryWidth).toBe(MAX_SECONDARY_WIDTH);

    store.registerEaselPane('easel-1', { kind: 'spark', sparkId: 'sp-1' });
    store.setEaselGrid(['primary', 'easel-1'], 2);
    expect(useWorkbenchLayoutStore.getState().layoutTree).toEqual({
      type: 'easel-grid',
      columns: 2,
      paneIds: ['primary', 'easel-1'],
    });
  });

  it('reacts to domainEventBus session:selected and workbench:openContent', () => {
    const dispose = attachWorkbenchLayoutEventBridge();

    domainEventBus.emit('session:selected', { sessionId: 'sess-9', workspaceId: 'ws-9' });
    expect(useWorkbenchLayoutStore.getState().panesById.primary?.resourceId).toBe('session:sess-9');
    expect(useWorkbenchLayoutStore.getState().secondaryVisible).toBe(false);

    domainEventBus.emit('workbench:openContent', {
      contentRef: { kind: 'file-preview', workspaceId: 'ws-9', path: 'README.md' },
    });
    expect(useWorkbenchLayoutStore.getState().secondaryVisible).toBe(true);
    expect(useWorkbenchLayoutStore.getState().panesById.secondary?.resourceId).toBe(
      'file:ws-9:README.md',
    );

    dispose();
  });
});
