// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeSnapCells,
  computeSnapDividers,
  createSnapTracker,
  createSnapTree,
  projectSnapLayout,
  resizeSnapTree,
  snapCellCount,
} from './snapTree';
import {
  buildSnapSeedMembers,
  resetWorkbenchSnapStoreForTest,
  useWorkbenchSnapStore,
} from './workbenchSnapStore';
import { findSnapCellForView } from './snapDeckContext';
import { getSessionSceneTabId, parseSessionSceneTabId } from '../../components/SceneBar/types';
import { isGlobalOverlaySceneId } from '../../scenes/registry';
import { resetSceneStoreForTest, useSceneStore } from '../../stores/sceneStore';
import { SnapLayoutPicker } from './SnapLayoutPicker';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ currentLanguage: 'zh-CN', t: (key: string) => key }),
}));

describe('snapTree geometry and hysteresis', () => {
  it('computes non-overlapping cells and dividers for all 6 templates', () => {
    const size = { width: 1200, height: 800 };
    const templates = ['halves', 'wide-left', 'columns', 'stack-left', 'stack-right', 'quarters'] as const;
    for (const template of templates) {
      const tree = createSnapTree(template);
      const cells = computeSnapCells(tree, size);
      const dividers = computeSnapDividers(tree, size);
      expect(cells).toHaveLength(snapCellCount(template));
      expect(dividers.length).toBe(snapCellCount(template) - 1);
      for (const rect of cells) {
        expect(rect.width).toBeGreaterThan(200);
        expect(rect.height).toBeGreaterThan(200);
      }
      // Verify pairwise non-overlap
      for (let i = 0; i < cells.length; i++) {
        for (let j = i + 1; j < cells.length; j++) {
          const a = cells[i];
          const b = cells[j];
          const overlapW = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
          const overlapH = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
          expect(overlapW <= 0 || overlapH <= 0).toBe(true);
        }
      }
    }
  });

  it('clamps divider resizing to minimum cell bounds', () => {
    const size = { width: 1000, height: 600 };
    const tree = createSnapTree('halves');
    const divider = computeSnapDividers(tree, size)[0];
    const resized = resizeSnapTree(tree, divider, 0.02);
    const cells = computeSnapCells(resized, size);
    expect(cells[0].width).toBeGreaterThanOrEqual(235);
    expect(cells[1].width).toBeGreaterThanOrEqual(235);
  });

  it('preserves opposite-side ratio and member when performing a local corner split', () => {
    const initialTree = createSnapTree('wide-left'); // 0.62 column ratio
    const projected = projectSnapLayout(
      'wide-left',
      initialTree,
      { 0: 'session', 1: 'browser' },
      'terminal',
      'stack-right',
      2,
      { splitSide: 'right' },
    );
    expect(projected.template).toBe('stack-right');
    expect('ratio' in projected.tree && projected.tree.ratio).toBeCloseTo(0.62, 5);
    expect(projected.members[0]).toBe('session');
    expect(projected.members[1]).toBe('browser');
    expect(projected.members[2]).toBe('terminal');
  });

  it('hits corner, edge, top, and center-swap zones with release hysteresis', () => {
    const tracker = createSnapTracker();
    const bounds = { x: 0, y: 0, width: 1200, height: 800 };
    const layout = {
      template: 'halves' as const,
      tree: createSnapTree('halves'),
      members: { 0: 'session', 1: 'browser' },
    };

    const rightBottom = tracker.hit(1180, 780, bounds, layout, 'terminal');
    expect(rightBottom?.kind).toBe('snap');
    if (rightBottom?.kind === 'snap') {
      expect(rightBottom.template).toBe('stack-right');
      expect(rightBottom.cell).toBe(2);
    }

    // Moving slightly inside the release margin retains the active corner snap
    const retained = tracker.hit(1020, 610, bounds, layout, 'terminal');
    expect(retained?.kind).toBe('snap');

    tracker.reset();
    const swapTarget = tracker.hit(900, 400, bounds, layout, 'session');
    expect(swapTarget?.kind).toBe('cell');
    if (swapTarget?.kind === 'cell') {
      expect(swapTarget.cell).toBe(1);
      expect(swapTarget.memberId).toBe('browser');
    }
  });
});

describe('workbenchSnapStore and sceneStore global-page coordination', () => {
  beforeEach(() => {
    resetSceneStoreForTest();
    resetWorkbenchSnapStoreForTest();
  });

  afterEach(() => {
    resetSceneStoreForTest();
    resetWorkbenchSnapStoreForTest();
  });

  it('classifies global overlay pages separately from workspace surfaces', () => {
    expect(isGlobalOverlaySceneId('personal-overview')).toBe(true);
    expect(isGlobalOverlaySceneId('settings')).toBe(true);
    expect(isGlobalOverlaySceneId('skills')).toBe(true);
    expect(isGlobalOverlaySceneId('super-agent')).toBe(true);
    expect(isGlobalOverlaySceneId('collab-room')).toBe(true);
    expect(isGlobalOverlaySceneId('browser')).toBe(false);
    expect(isGlobalOverlaySceneId('terminal')).toBe(false);
    expect(isGlobalOverlaySceneId('git')).toBe(false);
    expect(isGlobalOverlaySceneId('session')).toBe(false);
    expect(isGlobalOverlaySceneId('content:doc-1')).toBe(false);
    expect(isGlobalOverlaySceneId('spark:timer')).toBe(false);
  });

  it('suspends Snap multi-pane when opening a global page and restores it on returnToWorkbench', () => {
    const scene = useSceneStore.getState();
    scene.openScene('browser');
    scene.openScene('terminal');

    useWorkbenchSnapStore.getState().snapMember('browser', 'wide-left', 0, {
      seedMembers: { 0: 'browser', 1: 'terminal' },
    });
    expect(useWorkbenchSnapStore.getState().active).toBe(true);
    expect(useWorkbenchSnapStore.getState().members).toEqual({ 0: 'browser', 1: 'terminal' });

    // Opening a global page suspends multi-pane without losing the member arrangement
    scene.openScene('skills');
    expect(useWorkbenchSnapStore.getState().active).toBe(false);
    expect(useWorkbenchSnapStore.getState().suspendedForGlobalPage).toBe(true);
    expect(useSceneStore.getState().lastWorkbenchTabId).toBe('terminal');

    // Returning to workbench restores the exact multi-pane layout
    useSceneStore.getState().returnToWorkbench();
    expect(useWorkbenchSnapStore.getState().active).toBe(true);
    expect(useWorkbenchSnapStore.getState().suspendedForGlobalPage).toBe(false);
    expect(useWorkbenchSnapStore.getState().members).toEqual({ 0: 'browser', 1: 'terminal' });
  });

  it('maximizes a snap cell to single view and restores the saved multi-pane layout', () => {
    const snap = useWorkbenchSnapStore.getState();
    snap.snapMember('browser', 'quarters', 0, {
      seedMembers: { 0: 'browser', 1: 'terminal', 2: 'git', 3: 'canvas' },
    });
    expect(useWorkbenchSnapStore.getState().active).toBe(true);

    const first = useWorkbenchSnapStore.getState().toggleMaximizeCell(1);
    expect(first).toEqual({ exited: true, focusedMember: 'terminal' });
    expect(useWorkbenchSnapStore.getState().active).toBe(false);

    const second = useWorkbenchSnapStore.getState().toggleMaximizeCell(1);
    expect(second.exited).toBe(false);
    expect(useWorkbenchSnapStore.getState().active).toBe(true);
    expect(useWorkbenchSnapStore.getState().template).toBe('quarters');
    expect(useWorkbenchSnapStore.getState().members).toEqual({
      0: 'browser',
      1: 'terminal',
      2: 'git',
      3: 'canvas',
    });
  });

  it('renders SnapLayoutPicker with native-webview-occlusion attribute and dispatches selection', () => {
    const host = document.createElement('div');
    const anchor = document.createElement('button');
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({
      left: 800,
      right: 830,
      top: 10,
      bottom: 36,
      width: 30,
      height: 26,
      x: 800,
      y: 10,
      toJSON: () => ({}),
    } as DOMRect);
    document.body.append(host, anchor);
    const root: Root = createRoot(host);
    const onSelect = vi.fn();
    const onClose = vi.fn();
    try {
      act(() => {
        root.render(
          <SnapLayoutPicker
            open
            anchorEl={anchor}
            targetLabel="Browser"
            currentTemplate="wide-left"
            currentCell={0}
            onSelect={onSelect}
            onClose={onClose}
          />,
        );
      });
      const dialog = document.body.querySelector('[data-testid="workbench-snap-picker"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.getAttribute('data-openbitfun-native-webview-occlusion')).toBe('true');
      const quarterCell = document.body.querySelector<HTMLButtonElement>('[data-testid="snap-picker-quarters-3"]')!;
      expect(quarterCell).not.toBeNull();
      act(() => quarterCell.click());
      expect(onClose).toHaveBeenCalledOnce();
      expect(onSelect).toHaveBeenCalledWith('quarters', 3);
    } finally {
      act(() => root.unmount());
      host.remove();
      anchor.remove();
    }
  });

  it('guards SnapDeck CSS against inset !important overrides and header stretching', () => {
    const snapCss = readFileSync(resolve(process.cwd(), 'src/app/workbench/snap/SnapDeck.scss'), 'utf8');
    const viewportCss = readFileSync(resolve(process.cwd(), 'src/app/scenes/SceneViewport.scss'), 'utf8');
    expect(snapCss).not.toMatch(/inset:\s*auto\s*!important/);
    expect(snapCss).toContain('height: 32px !important;');
    expect(viewportCss).toContain('> :not(.openbitfun-snap-pane-header)');
  });

  it('seeds two open session tabs side-by-side instead of an unopened default canvas', () => {
    const sessionA = getSessionSceneTabId({ surfaceId: 'local', workspaceKey: '["workspace","w1"]', sessionId: 'sess-a' });
    const sessionB = getSessionSceneTabId({ surfaceId: 'local', workspaceKey: '["workspace","w1"]', sessionId: 'sess-b' });

    expect(parseSessionSceneTabId(sessionA)).toEqual({
      surfaceId: 'local',
      workspaceKey: '["workspace","w1"]',
      sessionId: 'sess-a',
    });

    const seeds = buildSnapSeedMembers({
      primaryTarget: sessionA,
      primarySel: sessionA,
      secondarySel: null,
      secondaryIsOpenCanvas: false,
      openTabs: [
        { id: sessionA, lastUsed: 200 },
        { id: sessionB, lastUsed: 150 },
      ],
    });
    expect(seeds).toEqual({ 0: sessionA, 1: sessionB });

    useWorkbenchSnapStore.getState().snapMember(sessionA, 'halves', 0, { seedMembers: seeds });
    expect(useWorkbenchSnapStore.getState().members).toEqual({ 0: sessionA, 1: sessionB });

    // Choosing the right slot puts the active session on the right and the other open session on the left
    resetWorkbenchSnapStoreForTest();
    useWorkbenchSnapStore.getState().snapMember(sessionA, 'halves', 1, { seedMembers: seeds });
    expect(useWorkbenchSnapStore.getState().members).toEqual({ 0: sessionB, 1: sessionA });

    // Each parallel session view binds to its own snap cell
    const members = useWorkbenchSnapStore.getState().members;
    expect(findSnapCellForView(members, 'session', sessionA)).toEqual({ cell: 1, memberId: sessionA });
    expect(findSnapCellForView(members, sessionB, sessionA)).toEqual({ cell: 0, memberId: sessionB });
  });

  it('includes canvas in Snap seeds only when the right canvas panel was explicitly open', () => {
    const sessionA = getSessionSceneTabId({ surfaceId: 'local', workspaceKey: '["workspace","w1"]', sessionId: 'sess-a' });
    const closedSeeds = buildSnapSeedMembers({
      primaryTarget: sessionA,
      primarySel: sessionA,
      secondarySel: null,
      secondaryIsOpenCanvas: false,
      openTabs: [{ id: sessionA, lastUsed: 100 }],
    });
    expect(closedSeeds).toEqual({ 0: sessionA });

    const openCanvasSeeds = buildSnapSeedMembers({
      primaryTarget: sessionA,
      primarySel: sessionA,
      secondarySel: null,
      secondaryIsOpenCanvas: true,
      openTabs: [{ id: sessionA, lastUsed: 100 }],
    });
    expect(openCanvasSeeds).toEqual({ 0: sessionA, 1: 'canvas' });
  });

  it('fills an empty snap cell when opening a second session and preserves sibling sessions when full', () => {
    const targetA = { surfaceId: 'local', workspaceKey: '["workspace","w1"]', sessionId: 'sess-a' };
    const targetB = { surfaceId: 'local', workspaceKey: '["workspace","w1"]', sessionId: 'sess-b' };
    const targetC = { surfaceId: 'local', workspaceKey: '["workspace","w1"]', sessionId: 'sess-c' };
    const idA = getSessionSceneTabId(targetA);
    const idB = getSessionSceneTabId(targetB);
    const idC = getSessionSceneTabId(targetC);

    const scene = useSceneStore.getState();
    scene.openSessionScene(targetA);

    // Enter halves with only session A (cell 1 empty)
    useWorkbenchSnapStore.getState().snapMember(idA, 'halves', 0, { seedMembers: { 0: idA } });
    expect(useWorkbenchSnapStore.getState().members).toEqual({ 0: idA });

    // Opening session B fills empty cell 1 beside session A
    scene.openSessionScene(targetB);
    expect(useWorkbenchSnapStore.getState().members).toEqual({ 0: idA, 1: idB });
    expect(useWorkbenchSnapStore.getState().focusedCell).toBe(1);

    // Opening session C replaces only the focused cell (cell 1), keeping session A in cell 0
    scene.openSessionScene(targetC);
    expect(useWorkbenchSnapStore.getState().members).toEqual({ 0: idA, 1: idC });
  });
});
