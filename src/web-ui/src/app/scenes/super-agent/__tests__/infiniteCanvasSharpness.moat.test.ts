// @vitest-environment jsdom
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { compile } from 'sass';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import SuperAgentMissionCanvas from '../SuperAgentMissionCanvas';
import { collectCanvasScopes } from '../superAgentMissionCanvasLayout';

vi.mock('@/app/components/AssistantAvatar', () => ({ AssistantAvatar: () => null }));
vi.mock('@/shared/notification-system', () => ({ notificationService: { success: vi.fn() } }));
vi.mock('../ExecutionSettings', () => ({ ExecutionSettings: () => null, MissionExecutionSettings: () => null }));

const scopes = collectCanvasScopes({
  missions: [], workers: [], delegations: [], approvals: [], hiddenMissionIds: [], assistantLookup: [],
  workflowDrafts: [{
    id: 'world', title: 'World', status: 'draft', source: 'user', summary: '', createdAt: '', updatedAt: '',
    steps: [
      { id: 'from', title: 'From', summary: '', leadAssistantId: 'owner', dependsOnStepIds: [] },
      { id: 'to', title: 'To', summary: '', leadAssistantId: 'owner', dependsOnStepIds: ['from'] },
    ],
  }],
});

describe('infinite mission canvas', () => {
  const rect = new DOMRect(43, 67, 960, 640);
  let host: HTMLDivElement;
  let root: Root;
  let sheet: HTMLStyleElement;

  function find<T extends Element = HTMLElement>(selector: string): T {
    const element = host.querySelector<T>(selector);
    if (!element) throw new Error(`Missing canvas element: ${selector}`);
    return element;
  }
  const viewport = () => find('.sa2-mc-viewport');
  const stage = () => find('.sa2-mc-stage');
  const edge = () => find<SVGPathElement>('.sa2-mc-edges path.sa2-mc-edge');
  const node = (id: string) => find(`[data-draft-step-id="${id}"]`);
  const paint = () => act(() => { vi.advanceTimersToNextFrame(); });

  // Read the painted camera, not a second call to the production geometry helpers.
  function camera() {
    const transform = getComputedStyle(stage()).transform;
    const match = /^translate\(([^,]+)px,\s*([^)]+)px\)\s+scale\(([^)]+)\)$/.exec(transform);
    if (!match) throw new Error(`Expected a painted 2D camera, got: ${transform}`);
    return { x: Number(match[1]), y: Number(match[2]), zoom: Number(match[3]) };
  }

  function wheel(init: WheelEventInit) {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
    act(() => { viewport().dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    paint();
  }

  function dragTo(id: string, x: number, y: number) {
    const card = node(id);
    const { zoom } = camera();
    const dx = (x - parseFloat(card.style.left)) * zoom;
    const dy = (y - parseFloat(card.style.top)) * zoom;
    const mouse = (target: EventTarget, type: string, clientX: number, clientY: number) =>
      act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, clientY })); });
    mouse(card, 'mousedown', 100, 100);
    mouse(window, 'mousemove', 100 + dx, 100 + dy);
    paint();
    mouse(window, 'mouseup', 100 + dx, 100 + dy);
    expect([node(id).style.left, node(id).style.top]).toEqual([`${x}px`, `${y}px`]);
  }

  beforeAll(() => {
    sheet = document.createElement('style');
    sheet.textContent = compile(resolve(__dirname, '../SuperAgentScene.scss')).css;
    document.head.append(sheet);
  });
  afterAll(() => sheet.remove());

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const original = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.matches('.sa2-mc-viewport') ? rect : original.call(this);
    });
    host = document.createElement('div');
    host.className = 'super-agent-scene';
    document.body.append(host);
    root = createRoot(host);
    const noop = () => {};
    act(() => root.render(createElement(SuperAgentMissionCanvas, {
      scopes, assistants: [], assistantLookup: [], projectRepos: [], viewMode: 'canvas', rightExpanded: false,
      busyAction: null, steerDrafts: {}, onViewModeChange: noop, onSteerDraftChange: noop, onClearSteerDraft: noop,
      onOpenLiveTarget: noop, onQuoteToChief: noop, onApproveSingle: noop, onResumeWorker: noop,
    })));
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('can pan either signed world endpoint into view without rebasing or losing its connector', () => {
    paint();
    const from = { x: -65536, y: -49152 }, to = { x: 73728, y: 57344 };
    dragTo('from', from.x, from.y);
    dragTo('to', to.x, to.y);
    const start = {
      x: from.x + parseFloat(node('from').style.width),
      y: from.y + parseFloat(node('from').style.height) / 2,
    };
    const end = { x: to.x, y: to.y + parseFloat(node('to').style.height) / 2 };
    const path = edge().getAttribute('d')!;
    expect(path).toMatch(/^M\s*[-\d.]+[\s,]+[-\d.]+\s*C/);
    const coords = path.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi)!.map(Number);
    expect(coords.slice(0, 2)).toEqual([start.x, start.y]);
    expect(coords.slice(-2)).toEqual([end.x, end.y]);

    for (const port of [start, end, start]) {
      const before = camera();
      const cx = rect.width / 2, cy = rect.height / 2;
      wheel({ deltaX: before.x + port.x * before.zoom - cx, deltaY: before.y + port.y * before.zoom - cy });
      const after = camera();
      expect(after.zoom).toBe(before.zoom);
      expect(after.x + port.x * after.zoom).toBeCloseTo(cx, 8);
      expect(after.y + port.y * after.zoom).toBeCloseTo(cy, 8);
      expect(edge().getAttribute('d')).toBe(path);
    }
  });

  it('clips only at the viewport, not at the world origin or the SVG intrinsic box', () => {
    const svg = find<SVGSVGElement>('.sa2-mc-edges');
    expect(stage().parentElement).toBe(viewport());
    expect(node('from').parentElement).toBe(stage());
    expect(node('to').parentElement).toBe(stage());
    expect(svg.parentElement).toBe(stage());
    expect(edge().parentElement).toBe(svg);
    expect(getComputedStyle(viewport()).overflow).toBe('clip');
    expect(svg.hasAttribute('viewBox')).toBe(false);
    for (const [layer, size] of [[stage(), '0px'], [svg, '1px']] as const) {
      const style = getComputedStyle(layer);
      expect([style.position, style.left, style.top]).toEqual(['absolute', '0px', '0px']);
      expect([style.width, style.height]).toEqual([size, size]);
      expect([style.overflowX || style.overflow, style.overflowY || style.overflow]).toEqual(['visible', 'visible']);
      expect(style.clipPath || 'none').toBe('none');
      expect(style.contain).not.toMatch(/\b(paint|content|strict)\b/);
    }
  });

  it('reaches and holds both manual zoom limits without moving the world point under the cursor', () => {
    paint();
    wheel({ deltaX: 32768.5, deltaY: -16384.25 });
    const initial = camera();
    const anchor = { x: 271, y: 183 };
    const wx = (anchor.x - initial.x) / initial.zoom, wy = (anchor.y - initial.y) / initial.zoom;
    for (const [delta, limit] of [[10000, 0.25], [10000, 0.25], [-100, null], [-10000, 2.5], [-10000, 2.5]] as const) {
      wheel({ ctrlKey: true, deltaY: delta, clientX: rect.left + anchor.x, clientY: rect.top + anchor.y });
      const c = camera();
      if (limit !== null) expect(c.zoom).toBe(limit);
      else {
        expect(c.zoom).toBeGreaterThan(0.25);
        expect(c.zoom).toBeLessThan(2.5);
      }
      expect(c.x + wx * c.zoom).toBeCloseTo(anchor.x, 8);
      expect(c.y + wy * c.zoom).toBeCloseTo(anchor.y, 8);
      expect(find('.sa2-hud-zoom-val').textContent).toBe(`${Math.round(c.zoom * 100)}%`);
    }
  });

  it('does not pin world content to a raster layer before paint or after interactions settle', () => {
    function expectNoPromotion() {
      const world = stage();
      for (const element of [viewport(), world, ...world.querySelectorAll('*')]) {
        const style = getComputedStyle(element);
        expect(style.willChange, element.getAttribute('class') ?? element.tagName).not.toMatch(/\btransform\b/i);
        expect(style.transform, element.getAttribute('class') ?? element.tagName).not.toMatch(/translate3d\s*\(/i);
      }
    }
    // Check authored defaults before the camera installs its inline transform, too.
    expectNoPromotion();
    paint();
    wheel({ ctrlKey: true, deltaY: -10000 });
    dragTo('from', -4096, 2048);
    paint();
    expectNoPromotion();
  });
});
