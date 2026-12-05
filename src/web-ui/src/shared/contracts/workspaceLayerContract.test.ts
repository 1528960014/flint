import { describe, expect, it } from 'vitest';
import {
  addPaneInDirection,
  asContentPaneId,
  asContentRuntimeId,
  asSidebarItemId,
  asSpaceId,
  asWindowId,
  collectBlueprintPaneIds,
  createEmptyPeekState,
  reparentContentRef,
  validateLayoutBlueprint,
  type ContentRef,
  type LayoutBlueprintNode,
  type WorkspaceLayoutBlueprint,
} from './workspaceLayerContract';

describe('Wave 4: three-tier IDs, ContentRef reparenting & layout blueprints', () => {
  it('reparents a ContentRef by rewriting only slot->content mapping without duplicating runtime ID', () => {
    const p1 = asContentPaneId('pane-1');
    const p2 = asContentPaneId('pane-2');
    const rt1 = asContentRuntimeId('rt-session-42');
    const item1 = asSidebarItemId('item-42');

    const map: Record<string, ContentRef> = {
      [p1]: { paneId: p1, contentId: rt1, kind: 'session', catalogItemId: item1 },
    };

    const next = reparentContentRef(map, p1, p2);
    expect(next).not.toBeNull();
    expect(next?.[p1]).toBeUndefined();
    expect(next?.[p2]).toEqual({
      paneId: p2,
      contentId: rt1,
      kind: 'session',
      catalogItemId: item1,
    });
    expect(createEmptyPeekState().peekedItemId).toBeNull();
  });

  it('supports unified 4-direction split verb with mirrored mode and named failure reasons', () => {
    const p1 = asContentPaneId('pane-1');
    const p2 = asContentPaneId('pane-2');
    const p3 = asContentPaneId('pane-3');
    const root: LayoutBlueprintNode = { type: 'leaf', paneId: p1 };

    // Missing container
    const missing = addPaneInDirection(null, p1, p2, 'right');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('containerMissing');

    // Mirrored 'left' inserts on the right side
    const mirrored = addPaneInDirection(root, p1, p2, 'left', { mirrored: true }, 's-1');
    expect(mirrored.ok).toBe(true);
    if (mirrored.ok) {
      expect(mirrored.value.type).toBe('split');
      expect(collectBlueprintPaneIds(mirrored.value)).toEqual([p1, p2]);

      // Duplicate pane ID rejected with named error
      const dup = addPaneInDirection(mirrored.value, p1, p2, 'bottom');
      expect(dup.ok).toBe(false);
      if (!dup.ok) expect(dup.reason).toBe('duplicateInView');

      // Max panes exceeded rejected with named error
      const maxHit = addPaneInDirection(mirrored.value, p2, p3, 'right', { maxPanes: 2 });
      expect(maxHit.ok).toBe(false);
      if (!maxHit.ok) expect(maxHit.reason).toBe('maxPanesExceeded');

      // Too narrow rejected with named error
      const narrow = addPaneInDirection(mirrored.value, p2, p3, 'right', {
        containerWidthPx: 600,
        minPaneWidthPx: 260,
      });
      expect(narrow.ok).toBe(false);
      if (!narrow.ok) expect(narrow.reason).toBe('paneTooNarrow');
    }
  });

  it('validates serialized WorkspaceLayoutBlueprint before restoration', () => {
    const p1 = asContentPaneId('pane-1');
    const p2 = asContentPaneId('pane-2');
    const valid: WorkspaceLayoutBlueprint = {
      schemaVersion: 1,
      windowId: asWindowId('win-main'),
      spaceId: asSpaceId('space-dev'),
      generation: 3,
      focusedPaneId: p2,
      root: {
        type: 'split',
        splitId: 's1',
        axis: 'row',
        ratio: 0.6,
        first: { type: 'leaf', paneId: p1 },
        second: { type: 'leaf', paneId: p2 },
      },
      paneRefs: {},
    };

    expect(validateLayoutBlueprint(valid).ok).toBe(true);

    const badFocus = validateLayoutBlueprint({
      ...valid,
      focusedPaneId: asContentPaneId('pane-missing'),
    });
    expect(badFocus.ok).toBe(false);
    if (!badFocus.ok) expect(badFocus.reason).toBe('invalidTarget');

    const badRatio = validateLayoutBlueprint({
      ...valid,
      root: { ...valid.root, ratio: 0.99 } as LayoutBlueprintNode,
    });
    expect(badRatio.ok).toBe(false);
    if (!badRatio.ok) expect(badRatio.reason).toBe('operationNotAllowed');
  });
});
