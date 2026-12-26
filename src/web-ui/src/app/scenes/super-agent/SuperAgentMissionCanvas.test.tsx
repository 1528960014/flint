// @vitest-environment jsdom
import React, { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { resolve } from 'node:path';
import { compile } from 'sass';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import en from '@/locales/en-US/scenes/profile.json';
import cn from '@/locales/zh-CN/scenes/profile.json';
import tw from '@/locales/zh-TW/scenes/profile.json';
import SuperAgentMissionCanvas, { type SuperAgentMissionCanvasProps } from './SuperAgentMissionCanvas';
import { canvasGrid, collectCanvasScopes, viewportToWorld } from './superAgentMissionCanvasLayout';
import type { AssistantViewItem } from './superAgentViewModel';
import type { ApprovalItem, UpsertWorkflowDraftRequest, WorkflowDraftRecord } from '@/core/super-agent';

vi.mock('@/app/components/AssistantAvatar', () => ({ AssistantAvatar: () => null }));
vi.mock('@/shared/notification-system', () => ({ notificationService: { success: vi.fn(), error: vi.fn() } }));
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

describe('Wave 1 freeze / redo / send-back UI', () => {
  const i18n = createInstance();
  const ns = 'scenes/profile';
  beforeAll(async () => {
    await i18n.use(initReactI18next).init({
      lng: 'zh-CN', fallbackLng: false, defaultNS: ns,
      resources: { 'zh-CN': { [ns]: cn }, 'en-US': { [ns]: en }, 'zh-TW': { [ns]: tw } },
    });
  });
  beforeEach(async () => { await i18n.changeLanguage('zh-CN'); });
  let host: HTMLDivElement;
  let root: Root;
  const q = <T extends Element = HTMLElement>(sel: string) => {
    const f = document.body.querySelector<T>(sel);
    if (!f) throw new Error('Missing ' + sel);
    return f;
  };
  const noop = () => {};
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

  function render(scopes: ReturnType<typeof collectCanvasScopes>, extra: Partial<SuperAgentMissionCanvasProps> = {}) {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const update = (scopes: ReturnType<typeof collectCanvasScopes>) => act(() => root.render(
      <I18nextProvider i18n={i18n}>
        <SuperAgentMissionCanvas
          scopes={scopes} assistants={[assistant]} assistantLookup={[assistant]} projectRepos={[]}
          rightExpanded={false} viewMode="canvas" onViewModeChange={noop} busyAction={null} steerDrafts={{}}
          onSteerDraftChange={noop} onClearSteerDraft={noop} onOpenLiveTarget={noop} onQuoteToChief={noop}
          onApproveSingle={noop} onResumeWorker={noop} {...extra}
        />
      </I18nextProvider>,
    ));
    update(scopes);
    return update;
  }

  const frozenScopes = collectCanvasScopes({
    missions: [], workers: [], delegations: [], approvals: [], hiddenMissionIds: [], assistantLookup: [assistant],
    workflowDrafts: [{
      id: 'df', title: 'Frozen plan', status: 'frozen', source: 'user', summary: '',
      createdAt: '', updatedAt: '', planHash: 'plan_abc123', maxRounds: 4,
      steps: [
        { id: 'a', title: 'First', summary: '', dependsOnStepIds: [], leadAssistantId: 'a', allowedPaths: ['src/**'], verifySpec: { checkCommands: ['check'] } },
        { id: 'b', title: 'Review', summary: '', dependsOnStepIds: ['a'], leadAssistantId: 'a', reviewOfStepId: 'a', onRejectStepId: 'a', sendBackLimit: 2 },
      ],
    }],
  });

  it('frozen draft disables step editing but keeps launch and shows the reject-loop label', () => {
    const onDiscardWorkflowDraft = vi.fn();
    render(frozenScopes, { onFreezeWorkflowDraft: vi.fn(), onDiscardWorkflowDraft });
    const discard = q<HTMLButtonElement>('[data-testid="sa-draft-discard-btn"]');
    expect(discard.disabled).toBe(true);
    expect(discard.title).toContain(cn.superAgent.wave1.unfreeze);
    act(() => discard.click());
    expect(onDiscardWorkflowDraft).not.toHaveBeenCalled();
    expect(q('[data-testid="sa-draft-frozen-badge"]').textContent).toContain('已冻结');
    expect(q('[data-testid="sa-draft-freeze-btn"]').textContent).toContain('解冻编辑');
    expect((q<HTMLButtonElement>('[data-testid="sa-draft-launch-btn"]')).disabled).toBe(false);
    expect(q('[data-testid="sa-mc-edge-label-draft-reject:b->a"]').textContent).toBe('退回 ≤2 次');
    act(() => q('[data-draft-step-id="b"]').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect((q<HTMLInputElement>('[data-testid="sa-draft-step-title"]')).disabled).toBe(true);
    expect((q<HTMLInputElement>('[data-testid="sa-draft-max-rounds"]')).disabled).toBe(true);
  });

  it.each(['launch', 'unfreeze'])('routes frozen %s directly even when frozen upserts reject', async (action) => {
    const draft = frozenScopes[0].draft!;
    const onUpsertWorkflowDraft = vi.fn().mockRejectedValue(new Error('Frozen plans cannot be updated'));
    const onLaunchWorkflowDraft = vi.fn().mockResolvedValue({ workflowId: 'wf' });
    const onFreezeWorkflowDraft = vi.fn().mockResolvedValue({ ...draft, status: 'draft' });
    render(frozenScopes, { onUpsertWorkflowDraft, onLaunchWorkflowDraft, onFreezeWorkflowDraft });
    const button = action === 'launch' ? 'sa-draft-launch-btn' : 'sa-draft-freeze-btn';
    await act(async () => q(`[data-testid="${button}"]`).click());
    expect(onUpsertWorkflowDraft).not.toHaveBeenCalled();
    if (action === 'launch') {
      expect(onLaunchWorkflowDraft).toHaveBeenCalledWith(draft.id);
      expect(onFreezeWorkflowDraft).not.toHaveBeenCalled();
    } else {
      expect(onFreezeWorkflowDraft).toHaveBeenCalledWith({ draftId: draft.id, freeze: false });
      expect(onLaunchWorkflowDraft).not.toHaveBeenCalled();
      expect(host.querySelector('[data-testid="sa-draft-frozen-badge"]')).toBeNull();
    }
  });

  it('launches a clean editable draft without upserting', async () => {
    const onUpsertWorkflowDraft = vi.fn();
    const onLaunchWorkflowDraft = vi.fn().mockResolvedValue({ workflowId: 'wf' });
    render(scopes, { onUpsertWorkflowDraft, onLaunchWorkflowDraft });
    await act(async () => q('[data-testid="sa-draft-launch-btn"]').click());
    expect(onUpsertWorkflowDraft).not.toHaveBeenCalled();
    expect(onLaunchWorkflowDraft).toHaveBeenCalledWith('d');
  });

  it('switches frozen labels, scope/gate badges and reject loops without rebuilding the draft', async () => {
    render(frozenScopes, { onFreezeWorkflowDraft: vi.fn() });
    act(() => q('[data-draft-step-id="b"]').click());
    for (const [lang, copy, loop] of [
      ['en-US', en.superAgent.wave1, 'Up to 2 returns'],
      ['zh-TW', tw.superAgent.wave1, '最多退回 2 次'],
    ] as const) {
      await act(async () => { await i18n.changeLanguage(lang); });
      expect(q('[data-testid="sa-draft-freeze-btn"]').textContent).toBe(copy.unfreeze);
      expect(q('[data-testid="sa-draft-discard-btn"]').title).toContain(copy.unfreeze);
      expect(q('[data-testid="sa-draft-frozen-badge"]').textContent).toContain(copy.frozen);
      expect(q('[data-badge-kind="frozen"]').textContent).toBe(copy.frozen);
      expect(q('[data-badge-kind="scope"]').textContent).toBe(copy.scope);
      expect(q('[data-badge-kind="verify"]').textContent).toBe(copy.pending);
      expect(q('[data-badge-kind="review"]').textContent).toBe(copy.review);
      expect(q('[data-testid="sa-mc-edge-label-draft-reject:b->a"]').textContent).toBe(loop);
      const settings = q('[data-testid="sa-draft-step-wave1"]');
      expect(settings.textContent).toContain(copy.commands);
      expect(settings.textContent).toContain(copy.rejectStep);
      expect(settings.textContent).not.toMatch(/写边界|门禁|允许写入|审查|打回目标|轮次上限/);
    }
  });

  function input(field: HTMLTextAreaElement, text: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(field.value).toBe(text);
  }

  const commandField = () => q<HTMLTextAreaElement>('[data-testid="sa-draft-step-check-commands"]');
  const pathField = () => q<HTMLTextAreaElement>('[data-testid="sa-draft-step-allowed-paths"]');
  function openStep() {
    act(() => q('[data-draft-step-id="a"]').click());
    act(() => q('[data-testid="sa-draft-step-wave1"] summary').click());
  }

  it('keeps new commands and paths dirty across an unfreeze receipt delayed by refresh', async () => {
    vi.useFakeTimers();
    const thawed = { ...frozenScopes[0].draft!, status: 'draft' as const, planHash: null };
    const refresh = Promise.withResolvers<WorkflowDraftRecord>();
    const onUpsertWorkflowDraft = vi.fn(async (req: UpsertWorkflowDraftRequest) => ({ ...thawed, steps: req.steps }));
    const update = render(frozenScopes, { onFreezeWorkflowDraft: () => refresh.promise, onUpsertWorkflowDraft });
    act(() => q('[data-testid="sa-draft-freeze-btn"]').click());
    // Store publishes the editable row before awaiting the overview.
    update([{ ...frozenScopes[0], draft: thawed }]);
    openStep();
    input(commandField(), 'npm run new-check');
    input(pathField(), 'new/**');
    update([{ ...frozenScopes[0], draft: { ...thawed } }]);
    await act(async () => refresh.resolve(thawed));
    expect(commandField().value).toBe('npm run new-check');
    expect(pathField().value).toBe('new/**');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(onUpsertWorkflowDraft).toHaveBeenCalledTimes(1);
    expect(onUpsertWorkflowDraft.mock.calls[0][0].steps[0]).toMatchObject({
      allowedPaths: ['new/**'], verifySpec: { checkCommands: ['npm run new-check'] },
    });
  });

  it.each(['freeze', 'launch'])('serializes edits during a slow autosave and waits for the latest before %s', async (action) => {
    vi.useFakeTimers();
    const draft = scopes[0].draft!;
    const first = Promise.withResolvers<WorkflowDraftRecord>();
    const last = Promise.withResolvers<WorkflowDraftRecord>();
    const onUpsertWorkflowDraft = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    const onFreezeWorkflowDraft = vi.fn().mockImplementation(async () => ({ ...await last.promise, status: 'frozen' }));
    const onLaunchWorkflowDraft = vi.fn().mockResolvedValue({ workflowId: 'w' });
    const run = action === 'freeze' ? onFreezeWorkflowDraft : onLaunchWorkflowDraft;
    render(scopes, { onUpsertWorkflowDraft, onFreezeWorkflowDraft, onLaunchWorkflowDraft });
    openStep();
    input(commandField(), 'check A');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    input(commandField(), 'check B');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    act(() => q(`[data-testid="sa-draft-${action}-btn"]`).click());
    input(pathField(), 'latest/**');
    expect(onUpsertWorkflowDraft).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    await act(async () => first.resolve({ ...draft, steps: onUpsertWorkflowDraft.mock.calls[0][0].steps }));
    expect(commandField().value).toBe('check B');
    expect(onUpsertWorkflowDraft).toHaveBeenCalledTimes(2);
    const steps = onUpsertWorkflowDraft.mock.calls[1][0].steps;
    expect(steps[0]).toMatchObject({ allowedPaths: ['latest/**'], verifySpec: { checkCommands: ['check B'] } });
    expect(run).not.toHaveBeenCalled();
    await act(async () => last.resolve({ ...draft, steps }));
    expect(run).toHaveBeenCalledTimes(1);
    if (action === 'launch') {
      // Launch clears the selection; reopen the inspector on the retained test draft.
      expect(host.querySelector('[data-draft-step-id].is-selected')).toBeNull();
      openStep();
    }
    expect(commandField().value).toBe('check B');
    expect(pathField().value).toBe('latest/**');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(onUpsertWorkflowDraft).toHaveBeenCalledTimes(2);
  });

  it('preserves selection and dirty edits on false and clears them only on confirmed discard', async () => {
    vi.useFakeTimers();
    const onDiscardWorkflowDraft = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const onActiveScopeChange = vi.fn();
    const onUpsertWorkflowDraft = vi.fn(async (req: UpsertWorkflowDraftRequest) => ({ ...scopes[0].draft!, steps: req.steps }));
    render(scopes, { onDiscardWorkflowDraft, onActiveScopeChange, onUpsertWorkflowDraft });
    openStep();
    input(commandField(), 'keep command');
    input(pathField(), 'keep/**');
    await act(async () => q('[data-testid="sa-draft-discard-btn"]').click());
    expect(onActiveScopeChange).not.toHaveBeenCalled();
    expect(commandField().value).toBe('keep command');
    expect(q('[data-draft-step-id="a"]').classList.contains('is-selected')).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(onUpsertWorkflowDraft.mock.calls[0][0].steps[0].allowedPaths).toEqual(['keep/**']);
    input(commandField(), 'discard command');
    await act(async () => q('[data-testid="sa-draft-discard-btn"]').click());
    expect(onActiveScopeChange).toHaveBeenCalledWith(null);
    expect(host.querySelector('[data-testid="sa-draft-discard-btn"]')).toBeNull();
    expect(host.querySelector('[data-draft-step-id].is-selected')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(onUpsertWorkflowDraft).toHaveBeenCalledTimes(1);
  });

  it('retains typed spaces, newlines and pasted comma arguments across autosave and launch', async () => {
    vi.useFakeTimers();
    const draft = scopes[0].draft!;
    const verifySpec = { checkCommands: ['old'], maxRepairRounds: 4, runViaBgJob: false };
    const steps = [{ ...draft.steps[0], verifySpec }, draft.steps[1]];
    const onUpsertWorkflowDraft = vi.fn(async (req: UpsertWorkflowDraftRequest) => ({ ...draft, steps: req.steps }));
    const onLaunchWorkflowDraft = vi.fn().mockResolvedValue({ workflowId: 'wf' });
    render([{ ...scopes[0], draft: { ...draft, steps } }], { onUpsertWorkflowDraft, onLaunchWorkflowDraft });
    act(() => q('[data-draft-step-id="a"]').click());
    act(() => q('[data-testid="sa-draft-step-wave1"] summary').click());
    const field = (id: string) => q<HTMLTextAreaElement>(`[data-testid="sa-draft-step-${id}"]`);
    const allowed = field('allowed-paths');
    act(() => allowed.focus());
    for (const ch of 'a b,1\nc') input(allowed, allowed.value + ch);
    const forbidden = field('forbidden-paths');
    act(() => forbidden.focus());
    input(forbidden, 'private files/**\nfoo,bar\n');
    const commands = field('check-commands');
    act(() => commands.focus());
    input(commands, '');
    expect(onUpsertWorkflowDraft).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(onUpsertWorkflowDraft.mock.lastCall![0].steps[0].verifySpec).toBeNull();
    for (const ch of 'npm ') input(commands, commands.value + ch);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(onUpsertWorkflowDraft).toHaveBeenCalledTimes(2);
    expect(commands.value).toBe('npm ');
    for (const ch of 'test a,b\n') input(commands, commands.value + ch);
    input(commands, commands.value + 'node check.js "a, b，c"\n');
    await act(async () => q('[data-testid="sa-draft-launch-btn"]').click());
    const saved = onUpsertWorkflowDraft.mock.lastCall![0].steps[0];
    expect(saved).toMatchObject({
      allowedPaths: ['a b,1', 'c'], forbiddenPaths: ['private files/**', 'foo,bar'],
      verifySpec: { ...verifySpec, checkCommands: ['npm test a,b', 'node check.js "a, b，c"'] },
    });
    expect(Object.keys(saved).filter((key) => key.startsWith('raw'))).toEqual([]);
    expect(onLaunchWorkflowDraft).toHaveBeenCalledWith('d');
  });

  it('redo modal requires a discard reason and send-back form requires a reason', async () => {
    const onRedoMission = vi.fn().mockResolvedValue({});
    const onSendBackMission = vi.fn().mockResolvedValue({});
    const liveScopes = collectCanvasScopes({
      missions: [{
        id: 'm1', title: 'Review task', leadAssistantId: 'a', delegatedByChief: true, summary: '', kind: 'solo',
        status: 'failed', retryCount: 0, maxRetries: 2, createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z',
        onRejectMissionId: 'm0', reviewOfMissionId: 'm0', sendBackLimit: 2,
        scopeAudit: { passed: false, changedPaths: ['x'], violations: [{ path: 'x', kind: 'out_of_allowed_scope' }] },
      }], workers: [], delegations: [], approvals: [], hiddenMissionIds: [], assistantLookup: [assistant], workflowDrafts: [],
    });
    render(liveScopes, { onRedoMission, onSendBackMission });
    act(() => q('[data-testid="sa-mc-node-mission:m1"]').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(q('[data-testid="sa-mc-scope-audit"]').textContent).toContain('越界');
    act(() => q('[data-testid="sa-mc-redo-btn"]').click());
    expect((q<HTMLButtonElement>('[data-testid="sa-mission-redo-submit"]')).disabled).toBe(true);
    const reason = q<HTMLTextAreaElement>('[data-testid="sa-mission-redo-reason"]');
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(reason, '漏测边界'); reason.dispatchEvent(new Event('input', { bubbles: true })); });
    expect((q<HTMLButtonElement>('[data-testid="sa-mission-redo-submit"]')).disabled).toBe(false);
    await act(async () => q('[data-testid="sa-mission-redo-submit"]').click());
    expect(onRedoMission).toHaveBeenCalledWith(expect.objectContaining({ missionId: 'm1', discardReason: '漏测边界' }));
    act(() => q('[data-testid="sa-mc-send-back-btn"]').click());
    expect((q<HTMLButtonElement>('[data-testid="sa-mc-send-back-submit"]')).disabled).toBe(true);
    const sbReason = q<HTMLTextAreaElement>('[data-testid="sa-mc-send-back-reason"]');
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(sbReason, '补用例'); sbReason.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => q('[data-testid="sa-mc-send-back-submit"]').click());
    expect(onSendBackMission).toHaveBeenCalledWith({ missionId: 'm1', reason: '补用例' });
  });
});
