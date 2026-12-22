// @vitest-environment jsdom
import React, { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { resolve } from 'node:path';
import { compile } from 'sass';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import SuperAgentMissionCanvas from './SuperAgentMissionCanvas';
import { canvasGrid, collectCanvasScopes, viewportToWorld } from './superAgentMissionCanvasLayout';
import type { AssistantViewItem } from './superAgentViewModel';
import type { ApprovalItem } from '@/core/super-agent';

vi.mock('@/app/components/AssistantAvatar', () => ({ AssistantAvatar: () => null }));
vi.mock('@/shared/notification-system', () => ({ notificationService: { success: vi.fn() } }));
vi.mock('./ExecutionSettings', () => ({ ExecutionSettings: () => null, MissionExecutionSettings: () => null }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const assistant: AssistantViewItem = {
  id: 'a', name: 'Alpha', displayLabel: 'Alpha', disambig: '', engine: 'test', engineLabel: 'Test',
  color: '', specialty: '', status: 'idle', activeCount: 0, pendingApprovalCount: 0, currentTask: '',
};
const scopes = collectCanvasScopes({
  missions: [], workers: [], delegations: [], approvals: [], hiddenMissionIds: [], assistantLookup: [assistant],
  workflowDrafts: [{
    id: 'd', title: 'Canvas', status: 'draft', source: 'user', summary: '', createdAt: '', updatedAt: '',
    steps: [
      { id: 'a', title: 'First', summary: '', dependsOnStepIds: [], leadAssistantId: 'a' },
      { id: 'b', title: 'Second', summary: '', dependsOnStepIds: ['a'], leadAssistantId: 'a' },
    ],
  }],
});

describe('Mission Canvas world and camera', () => {
  let host: HTMLDivElement;
  let root: Root;
  let sheet: HTMLStyleElement;
  const rect = { left: 80, top: 40, width: 900, height: 600, right: 980, bottom: 640, x: 80, y: 40, toJSON: () => ({}) };
  const frames = new Map<number, FrameRequestCallback>();
  const commits = vi.fn();
  const el = <T extends Element = HTMLElement>(selector: string) => {
    const found = host.querySelector<T>(selector);
    if (!found) throw new Error('Missing ' + selector);
    return found;
  };
  const vp = () => el('.sa2-mc-viewport');
  const stage = () => el('.sa2-mc-stage');
  const node = (id: string) => el('[data-draft-step-id="' + id + '"]');
  const camera = () => {
    const match = /^translate\(([-.\de+]+)px, ([-.\de+]+)px\) scale\(([-.\de+]+)\)$/i.exec(stage().style.transform);
    expect(match).not.toBeNull(); // deliberately reject 3D transforms
    return { x: Number(match![1]), y: Number(match![2]), zoom: Number(match![3]) };
  };
  const tick = () => act(() => {
    const pending = Array.from(frames.values());
    frames.clear();
    for (const run of pending) run(0);
  });
  const mouse = (target: EventTarget, type: string, x: number, y: number, button = 0) =>
    act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button })); });
  const wheel = (target: Element, init: WheelEventInit) => {
    const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
    act(() => { target.dispatchEvent(e); });
    return e;
  };

  beforeAll(() => {
    sheet = document.createElement('style');
    sheet.textContent = compile(resolve(__dirname, 'SuperAgentScene.scss')).css;
    document.head.append(sheet);
  });
  afterAll(() => sheet.remove());

  beforeEach(() => {
    frames.clear();
    commits.mockClear();
    let next = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { frames.set(++next, cb); return next; });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.matches('.sa2-mc-viewport') ? rect : originalRect.call(this);
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const noop = () => {};
    act(() => root.render(
      <Profiler id="canvas" onRender={commits}>
        <SuperAgentMissionCanvas
          scopes={scopes} assistants={[assistant]} assistantLookup={[assistant]} projectRepos={[]}
          rightExpanded={false} viewMode="canvas" onViewModeChange={noop} busyAction={null} steerDrafts={{}}
          onSteerDraftChange={noop} onClearSteerDraft={noop} onOpenLiveTarget={noop} onQuoteToChief={noop}
          onApproveSingle={noop} onResumeWorker={noop}
        />
      </Profiler>,
    ));
    tick();
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('coalesces wheel deltas, zooms about the pointer, and leaves HUD and inspector scrolling native', () => {
    const initial = camera();
    const before = commits.mock.calls.length;
    expect(wheel(vp(), { deltaX: -2500.375, deltaY: 1750.25 }).defaultPrevented).toBe(true);
    wheel(node('a'), { deltaX: -200.5, deltaY: 26.125 });
    expect(frames.size).toBe(1);
    tick();
    const panned = camera();
    expect(panned).toEqual({ x: initial.x + 2700.875, y: initial.y - 1776.375, zoom: initial.zoom });
    const grid = canvasGrid(panned);
    expect(vp().style.backgroundSize).toBe(grid.size + 'px ' + grid.size + 'px');
    expect(vp().style.backgroundPosition).toBe(grid.x + 'px ' + grid.y + 'px');

    const anchor = { x: 123, y: 97 };
    const point = viewportToWorld(panned, anchor);
    const client = { clientX: rect.left + anchor.x, clientY: rect.top + anchor.y };
    wheel(vp(), { ...client, deltaY: -10000, ctrlKey: true });
    tick();
    expect(camera().zoom).toBe(2.5);
    wheel(vp(), { ...client, deltaY: 10000, metaKey: true });
    tick();
    expect(camera().zoom).toBe(0.25);
    expect(viewportToWorld(camera(), anchor).x).toBeCloseTo(point.x, 9);
    expect(viewportToWorld(camera(), anchor).y).toBeCloseTo(point.y, 9);
    const percent = el<HTMLButtonElement>('.sa2-hud-zoom-val');
    expect(percent.textContent).toBe('25%');
    act(() => percent.click());
    tick();
    expect(percent.textContent).toBe('100%');
    act(() => el<HTMLButtonElement>('[aria-label="放大画布"]').click());
    tick();
    expect(camera().zoom).toBeCloseTo(1.1);
    act(() => el<HTMLButtonElement>('[aria-label="缩小画布"]').click());
    tick();
    expect(camera().zoom).toBeCloseTo(1);
    mouse(vp(), 'dblclick', 400, 250);
    tick();
    expect(camera()).toEqual(initial);
    expect(commits.mock.calls.length).toBe(before);
    expect(wheel(percent, { deltaY: 60 }).defaultPrevented).toBe(false);
    act(() => node('a').click());
    // Mounting the inspector's DS <Select> schedules one mount-time rAF; flush it
    // so the assertion below only counts wheel-driven camera frames.
    tick();
    expect(wheel(el('.sa2-mc-inspector textarea'), { deltaY: 64, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(frames.size).toBe(0);
  });

  it('pans the world by background, middle button, or Space over a node without starting a card drag', () => {
    const initial = camera();
    const left = node('a').style.left;
    for (const kind of ['background', 'middle', 'space']) {
      const middle = kind === 'middle' ? 1 : 0;
      if (kind === 'space') document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }));
      mouse(kind === 'background' ? vp() : node('a'), 'mousedown', 450, 300, middle);
      mouse(window, 'mousemove', 325, 385);
      mouse(window, 'mouseup', 325, 385, middle);
      if (kind === 'space') window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ' }));
      tick();
    }
    expect(camera()).toEqual({ ...initial, x: initial.x - 375, y: initial.y + 255 });
    expect(node('a').style.left).toBe(left);
    expect(vp().classList.contains('is-panning')).toBe(false);
  });

  it('draws, hits and fits signed geometry without fixed world sizes or forced raster layers', () => {
    const svg = el<SVGSVGElement>('.sa2-mc-edges');
    const edge = el<SVGPathElement>('.sa2-mc-edge');
    for (const [element, size] of [[stage(), '0px'], [svg, '1px']] as const) {
      const style = getComputedStyle(element);
      expect(style.width).toBe(size);
      expect(style.height).toBe(size);
      expect(style.overflow).toBe('visible');
      expect(style.willChange).not.toContain('transform');
    }
    expect(svg.hasAttribute('viewBox')).toBe(false);
    for (const [id, x, y] of [['a', -2000, -1500], ['b', 5000, 3000]] as const) {
      const n = node(id);
      const endX = 100 + (x - parseFloat(n.style.left)) * camera().zoom;
      const endY = 100 + (y - parseFloat(n.style.top)) * camera().zoom;
      mouse(n, 'mousedown', 100, 100);
      const before = commits.mock.calls.length;
      mouse(window, 'mousemove', endX, endY);
      tick();
      expect(commits.mock.calls.length).toBe(before);
      expect(n.style.transform).toMatch(/^translate\(/);
      expect(getComputedStyle(n).willChange).not.toContain('transform');
      expect(getComputedStyle(n).backfaceVisibility).not.toBe('hidden');
      const movingPath = edge.getAttribute('d');
      mouse(window, 'mouseup', endX, endY);
      expect(n.style.transform).toBe('');
      expect(n.style.left).toBe(x + 'px');
      expect(n.style.top).toBe(y + 'px');
      expect(edge.getAttribute('d')).toBe(movingPath);
    }
    expect(edge.getAttribute('d')).toMatch(/^M -1744 -1446 C .* 5000 3054$/);
    const cut = el<HTMLButtonElement>('.sa2-mc-edge-del');
    expect([cut.style.left, cut.style.top]).toEqual(['1628px', '804px']);
    act(() => el<HTMLButtonElement>('[aria-label="居中适应"]').click());
    tick();
    const c = camera();
    expect(c.x - 2000 * c.zoom).toBeGreaterThan(0);
    expect(c.x + 5256 * c.zoom).toBeLessThan(rect.width);
    expect(c.y - 1500 * c.zoom).toBeGreaterThan(0);
    expect(c.y + 3108 * c.zoom).toBeLessThan(rect.height);
    act(() => cut.click());
    expect(host.querySelector('.sa2-mc-edge')).toBeNull();
  });

  it('previews and splices a long edge at the signed drop point, not its off-screen midpoint', () => {
    for (const [id, x] of [['a', -2000], ['b', 5000]] as const) {
      const n = node(id);
      mouse(n, 'mousedown', 100, 100);
      mouse(window, 'mouseup', 100 + x - parseFloat(n.style.left), 100 - 1500 - parseFloat(n.style.top));
    }
    const c = camera();
    const px = 250, py = 160, worldX = -1200, worldY = -1446;
    wheel(vp(), { deltaX: c.x + worldX - px, deltaY: c.y + worldY - py });
    tick();
    mouse(el('[data-testid="sa-team-presence-a"]'), 'mousedown', 900, 590);
    mouse(window, 'mousemove', rect.left + px, rect.top + py);
    tick();
    expect(el('.sa2-mc-edge.is-splice-target')).toBeTruthy();
    const badge = el('.sa2-mc-splice-badge');
    expect(badge.style.left).toBe(worldX + 'px');
    const before = commits.mock.calls.length;
    mouse(window, 'mousemove', rect.left + px + 20, rect.top + py);
    tick();
    expect(badge.style.left).toBe(worldX + 20 + 'px');
    expect(commits.mock.calls.length).toBe(before);
    mouse(window, 'mouseup', rect.left + px + 20, rect.top + py);
    expect(el('.sa2-mc-node.is-selected').style.left).toBe(worldX + 20 - 128 + 'px');
    expect(host.querySelectorAll('.sa2-mc-edge')).toHaveLength(2);
    expect(host.querySelectorAll('.sa2-mc-edge-del')).toHaveLength(2);
  });

  it('fits the whole downstream assistant picker at the lower-right without shifting the new step', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.matches('.sa2-mc-quick-pick')) return { width: 218, height: 268 } as DOMRect;
      return this.matches('.sa2-mc-viewport') ? rect : { width: 0, height: 0 } as DOMRect;
    });
    const point = { x: rect.width - 2, y: rect.height - 1 };
    const world = viewportToWorld(camera(), point);
    mouse(node('a').querySelector('button.sa2-mc-port')!, 'mousedown', 400, 220);
    mouse(window, 'mouseup', rect.left + point.x, rect.top + point.y);
    const menu = el('.sa2-mc-quick-pick');
    expect(menu.style.left).toBe((rect.width - 218 - 12) + 'px');
    expect(menu.style.top).toBe((rect.height - 268 - 12) + 'px');
    act(() => el<HTMLButtonElement>('.sa2-mc-quick-pick__item').click());
    expect(parseFloat(el('[data-draft-step-id].is-selected').style.top)).toBeCloseTo(world.y - 54);
  });

  it('creates a card and rubber-bands to a new downstream card in negative world space', () => {
    wheel(vp(), { deltaX: -3200, deltaY: -2100 });
    tick();
    const point = { x: 250, y: 200 };
    const world = viewportToWorld(camera(), point);
    const cx = rect.left + point.x, cy = rect.top + point.y;
    const dock = el('[data-testid="sa-team-presence-a"]');
    mouse(dock, 'mousedown', 810, 590);
    mouse(window, 'mousemove', cx - 12, cy - 8);
    tick();
    const before = commits.mock.calls.length;
    mouse(window, 'mousemove', cx, cy);
    tick();
    expect(el('.sa2-mc-drag-ghost').style.left).toBe(cx + 'px');
    expect(commits.mock.calls.length).toBe(before);
    mouse(window, 'mouseup', cx, cy);
    expect(host.querySelectorAll('[data-draft-step-id]')).toHaveLength(3);
    const added = el('[data-draft-step-id].is-selected');
    expect(parseFloat(added.style.left)).toBeCloseTo(world.x - 128);
    expect(parseFloat(added.style.top)).toBeCloseTo(world.y - 54);
    expect(parseFloat(added.style.left)).toBeLessThan(-2000);
    mouse(added.querySelector('button.sa2-mc-port')!, 'mousedown', cx, cy);
    mouse(window, 'mousemove', cx + 70, cy + 30);
    tick();
    expect(el('.is-rubber').getAttribute('d')).toContain('M -');
    const afterTarget = commits.mock.calls.length;
    mouse(window, 'mousemove', cx + 75, cy + 35);
    tick();
    const to = viewportToWorld(camera(), { x: point.x + 75, y: point.y + 35 });
    expect(el('.is-rubber').getAttribute('d')!.endsWith(', ' + to.x + ' ' + to.y)).toBe(true);
    expect(commits.mock.calls.length).toBe(afterTarget);
    mouse(window, 'mouseup', cx + 75, cy + 35);
    act(() => el<HTMLButtonElement>('.sa2-mc-quick-pick__item').click());
    expect(host.querySelectorAll('[data-draft-step-id]')).toHaveLength(4);
    const downstream = el('[data-draft-step-id].is-selected');
    expect(parseFloat(downstream.style.left)).toBeCloseTo(to.x);
    expect(parseFloat(downstream.style.top)).toBeCloseTo(to.y - 54);
    expect(host.querySelectorAll('.sa2-mc-edge')).toHaveLength(2);
  });
});

describe('Mission Canvas approval bar guards', () => {
  const approval = (overrides: Partial<ApprovalItem> & { id: string }): ApprovalItem => ({
    missionId: 'm1', leadAssistantId: 'a', kind: 'merge_worktree', title: 'Approval', summary: '',
    status: 'pending', options: [], createdAt: '', ...overrides,
  });

  function renderCanvas(pendingApprovals: ApprovalItem[], onApproveSingle: (item: ApprovalItem, decision: 'approve' | 'reject') => void = () => {}, onApproveAll: (items: ApprovalItem[]) => void = () => {}) {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const noop = () => {};
    act(() => root.render(
      <SuperAgentMissionCanvas
        scopes={[]} assistants={[assistant]} assistantLookup={[assistant]} projectRepos={[]}
        rightExpanded={false} viewMode="canvas" onViewModeChange={noop} busyAction={null} steerDrafts={{}}
        onSteerDraftChange={noop} onClearSteerDraft={noop} onOpenLiveTarget={noop} onQuoteToChief={noop}
        onApproveSingle={onApproveSingle} onResumeWorker={noop}
        pendingApprovals={pendingApprovals} onApproveAll={onApproveAll}
      />,
    ));
    return { host, root };
  }

  it('disables approve for non-approvable kinds and keeps escalation discardable', () => {
    const single = vi.fn();
    const { host, root } = renderCanvas([
      approval({ id: 'esc-1', kind: 'escalation', title: 'Escalate' }),
      approval({ id: 'merge-1', kind: 'merge_worktree', title: 'Merge' }),
    ], single);
    const card = host.querySelector('[data-testid="sa-approval-card-esc-1"]');
    expect(card).not.toBeNull();
    const approve = card!.querySelector<HTMLButtonElement>('[data-testid="sa-canvas-approval-approve"]')!;
    const reject = card!.querySelector<HTMLButtonElement>('[data-testid="sa-canvas-approval-reject"]')!;
    expect(approve.disabled).toBe(true);
    expect(reject.disabled).toBe(false);
    act(() => approve.click());
    expect(single).not.toHaveBeenCalled();
    act(() => reject.click());
    expect(single).toHaveBeenCalledWith(expect.objectContaining({ id: 'esc-1' }), 'reject');
    act(() => root.unmount());
    host.remove();
  });

  it('batch-approves only the items that are actually approvable', () => {
    const approveAll = vi.fn();
    const { host, root } = renderCanvas([
      approval({ id: 'merge-1', kind: 'merge_worktree' }),
      approval({ id: 'readonly-1', kind: 'accept_readonly' }),
      approval({ id: 'esc-1', kind: 'escalation' }),
      approval({ id: 'dec-1', kind: 'decision' }),
    ], () => {}, approveAll);
    const all = host.querySelector<HTMLButtonElement>('.sa2-mc-hud-approval__actions .sa2-ghost-btn--accent');
    expect(all).not.toBeNull();
    act(() => all!.click());
    expect(approveAll).toHaveBeenCalledTimes(1);
    expect(approveAll.mock.calls[0][0].map((item: ApprovalItem) => item.id)).toEqual(['merge-1', 'readonly-1']);
    act(() => root.unmount());
    host.remove();
  });

  it('keeps the approve bar actionable for plain merge approvals', () => {
    const single = vi.fn();
    const { host, root } = renderCanvas([approval({ id: 'merge-2', kind: 'merge_worktree' })], single);
    const approve = host.querySelector<HTMLButtonElement>('[data-testid="sa-canvas-approval-approve"]')!;
    expect(approve.disabled).toBe(false);
    act(() => approve.click());
    expect(single).toHaveBeenCalledWith(expect.objectContaining({ id: 'merge-2' }), 'approve');
    act(() => root.unmount());
    host.remove();
  });
});

describe('Mission Canvas background-job node line', () => {
  let host: HTMLDivElement;
  let root: Root;
  let sheet: HTMLStyleElement;
  const rect = { left: 80, top: 40, width: 900, height: 600, right: 980, bottom: 640, x: 80, y: 40, toJSON: () => ({}) };
  const frames = new Map<number, FrameRequestCallback>();
  const el = <T extends Element = HTMLElement>(selector: string) => {
    const found = host.querySelector<T>(selector);
    if (!found) throw new Error('Missing ' + selector);
    return found;
  };
  const tick = () => act(() => {
    const pending = Array.from(frames.values());
    frames.clear();
    for (const run of pending) run(0);
  });

  const mission = {
    id: 'msn-bg', leadAssistantId: 'a', delegatedByChief: true, kind: 'solo' as const,
    status: 'running' as const, title: 'Run gates', summary: '', retryCount: 0, maxRetries: 2,
    createdAt: '2026-12-08T10:00:00Z', updatedAt: '2026-12-08T10:01:00Z',
  };
  const delegation = (activeJobs: unknown) => ({
    delegationId: 'dlg-bg', missionId: mission.id, targetAssistantId: 'a',
    status: 'running' as const, title: mission.title, summary: '',
    createdAt: mission.createdAt, updatedAt: mission.updatedAt,
    progress: { roundIndex: 3, wakeCount: 2 },
    activeJobs,
  });
  const runningJob = {
    jobId: 'job-9', title: 'vitest run', status: 'running', startedAt: '2026-12-08T10:01:00Z',
    cwd: '/tmp/flint-infra-lane3', lastOutputLine: 'Test Files  12 passed (12)',
    silentSecs: 200, stalled: true,
  };

  beforeAll(() => {
    sheet = document.createElement('style');
    sheet.textContent = compile(resolve(__dirname, 'SuperAgentScene.scss')).css;
    document.head.append(sheet);
  });
  afterAll(() => sheet.remove());

  beforeEach(() => {
    frames.clear();
    let next = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { frames.set(++next, cb); return next; });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.matches('.sa2-mc-viewport') ? rect : originalRect.call(this);
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  function renderWithDelegations(delegations: unknown[]) {
    const scopes = collectCanvasScopes({
      missions: [mission], workers: [], delegations, approvals: [], hiddenMissionIds: [],
      assistantLookup: [assistant], workflowDrafts: [],
    });
    const noop = () => {};
    act(() => root.render(
      <SuperAgentMissionCanvas
        scopes={scopes} assistants={[assistant]} assistantLookup={[assistant]} projectRepos={[]}
        rightExpanded={false} viewMode="canvas" onViewModeChange={noop} busyAction={null} steerDrafts={{}}
        onSteerDraftChange={noop} onClearSteerDraft={noop} onOpenLiveTarget={noop} onQuoteToChief={noop}
        onApproveSingle={noop} onResumeWorker={noop}
      />,
    ));
    tick();
    return el('[data-testid="sa-mc-node-mission:msn-bg"]');
  }

  it('shows the running job tail with the yellow silent badge on the node itself', () => {
    const node = renderWithDelegations([delegation([runningJob])]);
    const jobline = node.querySelector('[data-testid="sa-jobline"]')!;
    expect(jobline.textContent).toContain('vitest run');
    expect(jobline.textContent).toContain('Test Files  12 passed (12)');
    // The canvas test env has no i18n resources, so badges render their keys; presence is the contract.
    expect(jobline.querySelector('.sa2-jobline__stall')).not.toBeNull();
    expect(jobline.querySelector('.sa2-jobline__wakes')).not.toBeNull();
  });

  it('falls back to the plain subtitle for delegations without activeJobs', () => {
    const node = renderWithDelegations([delegation(undefined)]);
    expect(node.querySelector('[data-testid="sa-jobline"]')).toBeNull();
  });
});
