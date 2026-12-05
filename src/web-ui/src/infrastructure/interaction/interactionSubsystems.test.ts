// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ActionRegistry,
  ClosedItemsCache,
  DropProposalController,
  FLINT_DRAG_MIME,
  PresentationRegistry,
  SessionRestorationPolicyController,
  UndoManager,
  acceptDrop,
  createSpacePinnedPartition,
  detectDragKindFromTypes,
  moveItemBetweenPinnedContainers,
  readTypedDragPayload,
  resolveDragTransferMode,
  toggleSpacePinnedCollapsed,
  upsertAndProtectParents,
  writeTypedDragPayload,
} from './index';
import { diagnostics } from '@/infrastructure/diagnostics';

describe('Wave 5: Undo, Priority Shortcuts, Typed Drag & Presentation Subsystems', () => {
  beforeEach(() => {
    diagnostics.resetForTests();
  });

  afterEach(() => {
    diagnostics.resetForTests();
  });

  it('groups undo steps atomically, supports invalidation, closed-item cache & R/W restoration flags', async () => {
    const undo = new UndoManager();
    const log: string[] = [];

    undo.beginGroup('move-session-to-workspace');
    undo.registerUndo({
      undo: () => {
        log.push('undo-1');
      },
      redo: () => {
        log.push('redo-1');
      },
      invalidationId: 'sess-1',
    });
    undo.registerUndo({
      undo: () => {
        log.push('undo-2');
      },
      redo: () => {
        log.push('redo-2');
      },
    });
    undo.endGroup();

    expect(undo.getUndoStackSize()).toBe(1);
    expect(await undo.undo()).toBe(true);
    expect(log).toEqual(['undo-2', 'undo-1']);
    expect(await undo.redo()).toBe(true);
    expect(log).toEqual(['undo-2', 'undo-1', 'redo-1', 'redo-2']);

    // Invalidating by invalidationId removes affected transactions
    expect(undo.invalidate('sess-1')).toBe(1);
    expect(undo.canUndo).toBe(false);

    // ClosedItemsCache removes closed item without soft-delete flags
    const cache = new ClosedItemsCache<{ title: string }>(2);
    cache.put('a', { title: 'A' });
    cache.put('b', { title: 'B' });
    cache.put('c', { title: 'C' });
    expect(cache.peek('a')).toBeUndefined();
    expect(cache.take('b')).toEqual({ title: 'B' });
    expect(cache.size()).toBe(1);

    // Independent read/write switches for session restoration
    const restore = new SessionRestorationPolicyController({ readEnabled: true, writeEnabled: false });
    expect(restore.canRead()).toBe(true);
    expect(restore.canWrite()).toBe(false);
    restore.setWriteEnabled(true);
    expect(restore.canWrite()).toBe(true);
  });

  it('arbitrates shortcuts by priority and respects webContentConsumedHotkey', () => {
    const registry = new ActionRegistry();
    const called: string[] = [];

    registry.registerAction({
      id: 'low-priority',
      label: 'Low',
      shortcut: 'Mod+K',
      priority: 10,
      handler: () => {
        called.push('low');
      },
    });
    registry.registerAction({
      id: 'high-priority',
      label: 'High',
      shortcut: 'Mod+K',
      priority: 90,
      handler: () => {
        called.push('high');
      },
    });

    const evt = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true });
    const res = registry.dispatchKeyboardEvent(evt, {}, false);
    expect(res).toEqual({ handled: true, actionId: 'high-priority', reason: 'matched' });
    expect(evt.defaultPrevented).toBe(true);
    expect(called).toEqual(['high']);

    // Web content consumed acknowledgment prevents global hijacking
    const consumedEvt = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true });
    registry.markWebContentConsumed(consumedEvt);
    const res2 = registry.dispatchKeyboardEvent(consumedEvt, {}, false);
    expect(res2.handled).toBe(false);
    expect(res2.reason).toBe('web-content-consumed');
  });

  it('enforces typed drag MIME, target acceptDrop, proposal-before-commit, parent protection & dual containers', () => {
    const store = new Map<string, string>();
    const dt = {
      effectAllowed: 'none',
      get types() {
        return Array.from(store.keys());
      },
      setData(k: string, v: string) {
        store.set(k, v);
      },
      getData(k: string) {
        return store.get(k) ?? '';
      },
    } as unknown as DataTransfer;

    writeTypedDragPayload(dt, {
      kind: 'session',
      id: 'sess-7',
      isFromPinnedOrFavorite: true,
      label: 'Fix build',
    });

    expect(detectDragKindFromTypes(dt.types)).toBe('session');
    expect(dt.types).toContain(FLINT_DRAG_MIME.session);
    const parsed = readTypedDragPayload(dt);
    expect(parsed.ok).toBe(true);
    expect(resolveDragTransferMode({ isSourcePinnedOrFavorite: true })).toBe('copy');

    const target = {
      targetKind: 'tab-list' as const,
      targetId: 'tabs-main',
      acceptedKinds: ['session', 'spark'] as const,
    };
    expect(acceptDrop('session', target)).toBe(true);
    expect(acceptDrop('file', target)).toBe(false);

    const controller = new DropProposalController();
    expect(controller.propose('file', target, 2).status).toBe('rejected');
    expect(controller.commit()).toBeNull();
    expect(controller.propose('session', target, 2, 'copy').status).toBe('proposed');
    expect(controller.commit()?.proposedDropIndex).toBe(2);

    // Tree parent protection prevents cycles and orphans
    const tree = [
      { id: 'folder-a', parentId: null },
      { id: 'folder-b', parentId: 'folder-a' },
      { id: 'item-1', parentId: 'folder-b' },
    ];
    expect(upsertAndProtectParents(tree, 'folder-a', 'folder-b')).toEqual({
      ok: false,
      reason: 'cycle',
    });
    const orphanSafe = upsertAndProtectParents(tree, 'item-1', 'deleted-folder');
    expect(orphanSafe.ok).toBe(true);
    if (orphanSafe.ok) {
      expect(orphanSafe.nodes.find((n) => n.id === 'item-1')?.parentId).toBeNull();
    }

    // Dual pinned/unpinned containers + space-level collapse
    let part = createSpacePinnedPartition('space-1', ['s1'], ['s2', 's3']);
    part = moveItemBetweenPinnedContainers(part, 's3', 'pinned', 0);
    expect(part.pinnedIds).toEqual(['s3', 's1']);
    expect(part.unpinnedIds).toEqual(['s2']);
    part = toggleSpacePinnedCollapsed(part, true);
    expect(part.isPinnedCollapsed).toBe(true);
  });

  it('tracks presentations with Z-order, cross-form transitions, close confirmation, and cascade cleanup', () => {
    const reg = new PresentationRegistry();
    const onChange = vi.fn();
    reg.subscribe(onChange);

    const modal = reg.openPresentation({
      kind: 'modal',
      contentId: 'ssh-settings',
      origin: 'sidebar',
      confirmBeforeClose: true,
    });
    const childPopover = reg.openPresentation({
      kind: 'popover',
      contentId: 'key-picker',
      origin: 'ssh-settings',
      parentPresentationId: modal.presentationId,
    });
    const pip = reg.openPresentation({
      kind: 'pip',
      contentId: 'video-spark',
      origin: 'stage',
    });

    expect(reg.getTopPresentation()?.presentationId).toBe(pip.presentationId);

    // Seamless PiP -> split-pane transition preserves contentId
    const split = reg.transitionPresentation(pip.presentationId, 'split-pane');
    expect(split?.kind).toBe('split-pane');
    expect(split?.contentId).toBe('video-spark');

    // First close on confirmBeforeClose modal pauses for confirmation
    const req1 = reg.requestClose(modal.presentationId);
    expect(req1.closed).toBe(false);
    expect(req1.awaitingConfirmation).toBe(true);

    // Confirming close cascades to child popover
    const confirmed = reg.confirmClose(modal.presentationId);
    expect(confirmed.closed).toBe(true);
    expect(confirmed.cascadedIds).toEqual([childPopover.presentationId]);
    expect(reg.getEntry(childPopover.presentationId)).toBeUndefined();
    expect(onChange).toHaveBeenCalled();
  });
});
