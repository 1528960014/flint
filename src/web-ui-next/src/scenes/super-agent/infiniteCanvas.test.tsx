import { act, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { computeDraftDagLayout } from './dagLayout';
import { InfiniteDagViewport } from './InfiniteDagViewport';
import { button, click, harness } from './sceneTestHarness';
import type { Point } from './canvasGeometry';

const layout = computeDraftDagLayout({ draftId: 'draft', title: 'Blueprint', summary: '', source: 'user', status: 'draft', steps: [
  { id: 'a', title: 'First', summary: '', leadAssistantId: 'owner', dependsOnStepIds: [] },
  { id: 'b', title: 'Second', summary: '', leadAssistantId: 'owner', dependsOnStepIds: ['a'] },
] });
const noop = () => {};
const tick = () => act(async () => { await new Promise(requestAnimationFrame); });
function pointer(el: Element, type: string, clientX: number, clientY: number) {
  el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX, clientY }));
}

describe('infinite DOM canvas', () => {
  const ui = harness();
  it('moves a card through zero, reroutes the arrow in signed SVG space and fits the new extents', async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
      return this.dataset.testid === 'dag-viewport' ? new DOMRect(0, 0, 720, 360) : originalRect.call(this);
    });
    const placed = vi.fn();
    function Demo() {
      const [positions, setPositions] = useState(new Map<string, Point>());
      return <InfiniteDagViewport scope="d" layout={layout} positions={positions} draft busy={false} selectedId={null}
        onInspect={noop} onLink={noop} onAdd={noop} onChain={noop} onPlace={(id, p) => { placed(id, p); setPositions(new Map(positions).set(id, p)); }} />;
    }
    await ui.render(<Demo />); await tick();
    const node = ui.query('[data-dag-node="a"]');
    await act(async () => { pointer(node, 'pointerdown', 180, 120); pointer(node, 'pointermove', -620, -480); });
    await tick();
    expect(placed).not.toHaveBeenCalled();
    expect(ui.query('[data-edge]').getAttribute('d')).toMatch(/^M -556 -537/); // follows the pointer before snap
    await act(async () => { pointer(node, 'pointerup', -620, -480); });
    expect(placed.mock.calls).toEqual([['a', { x: -768, y: -576 }]]);
    expect(ui.query('[data-card="a"]').style.left).toBe('-768px');
    expect(ui.query('[data-edge]').getAttribute('d')).toMatch(/^M -544 -533/);
    expect(ui.query('[data-edge]').getAttribute('marker-end')).toMatch(/^url\(#/);
    const world = ui.query('[data-testid="dag-world"]');
    expect([world.style.width, world.style.height]).toEqual(['0px', '0px']);
    const svg = ui.query<SVGSVGElement>('[data-testid="dag-edges"]');
    expect([svg.style.overflow, svg.getAttribute('width'), svg.getAttribute('height')]).toEqual(['visible', '1', '1']);
    await click(button('适应视口')); await tick();
    expect(world.style.transform).not.toContain('scale(1)');
    const viewport = ui.query('[data-testid="dag-viewport"]');
    const start = world.style.transform;
    await act(async () => { pointer(viewport, 'pointerdown', 50, 50); pointer(viewport, 'pointerup', 95, 115); }); await tick();
    expect(world.style.transform).not.toBe(start);
  });

  it('rolls back capture loss without committing a drag or painting a queued pan', async () => {
    const place = vi.fn();
    await ui.render(<InfiniteDagViewport layout={layout} scope="cancel" positions={new Map()} draft busy={false}
      selectedId={null} onPlace={place} onInspect={noop} onLink={noop} onChain={noop} onAdd={noop} />);
    await tick();
    const view = ui.query('[data-testid="dag-viewport"]'), world = ui.query('[data-testid="dag-world"]');
    const before = world.style.transform;
    await act(async () => { pointer(view, 'pointerdown', 30, 30); pointer(view, 'pointermove', 96, 72); });
    await tick();
    expect(world.style.transform).not.toBe(before);
    await act(async () => { pointer(view, 'pointermove', 140, 100); pointer(view, 'pointercancel', 140, 100); });
    await tick();
    expect(world.style.transform).toBe(before);
    const node = ui.query('[data-dag-node="a"]'), edge = ui.query('[data-edge]');
    const path = edge.getAttribute('d');
    await act(async () => { pointer(node, 'pointerdown', 40, 20); pointer(node, 'pointermove', -80, 115); });
    await tick(); expect(edge.getAttribute('d')).not.toBe(path);
    await act(async () => pointer(node, 'lostpointercapture', -80, 115));
    expect(edge.getAttribute('d')).toBe(path);
    expect(ui.query('[data-card="a"]').style.transform).toBe('');
    expect(place).not.toHaveBeenCalled();
    await act(async () => { node.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, altKey: true, key: 'ArrowRight' })); });
    expect(place.mock.calls).toEqual([['a', { x: 48, y: 24 }]]);
  });

  it('paints anchored 2D transforms only at 200–250%, clamps wheel zoom and resets to 100%', async () => {
    await ui.render(<InfiniteDagViewport layout={layout} scope="test" positions={new Map()} draft busy={false} selectedId={null}
      onPlace={noop} onInspect={noop} onLink={noop} onChain={noop} onAdd={noop} />);
    const viewport = ui.query('[data-testid="dag-viewport"]'), world = ui.query('[data-testid="dag-world"]');
    const wheel = async (dy: number) => {
      const e = new WheelEvent('wheel', { deltaY: dy, clientX: 150, clientY: 90, cancelable: true, bubbles: true });
      await act(async () => { viewport.dispatchEvent(e); }); await tick(); expect(e.defaultPrevented).toBe(true);
    };
    await wheel(-Math.log(2) / 0.002);
    expect(world.style.transform).toBe('translate(-150px, -90px) scale(2)');
    await wheel(-9999);
    expect(world.style.transform).toBe('translate(-225px, -135px) scale(2.5)');
    for (const el of [viewport, world, ...world.querySelectorAll<HTMLElement>('[data-card], [data-dag-node]')]) {
      expect(el.style.cssText + ' ' + el.className).not.toMatch(/translate3d|translateZ|will-change|transform-gpu/);
      expect(getComputedStyle(el).willChange).not.toMatch(/transform/);
    }
    await wheel(9999); expect(world.style.transform).toContain('scale(0.25)');
    await click(button('重置缩放到 100%')); await tick(); expect(world.style.transform).toContain('scale(1)');
    expect(viewport.style.backgroundSize).toBe('24px 24px');
  });

  it('supports drag-to-connect, click/keyboard port selection and Escape cancellation', async () => {
    const link = vi.fn();
    await ui.render(<InfiniteDagViewport layout={layout} scope="test" positions={new Map()} draft busy={false} selectedId={null}
      onPlace={noop} onInspect={noop} onLink={link} onChain={noop} onAdd={noop} />);
    const out = button('从此步骤连线：First'), target = button('设为下游：Second');
    await click(out); await click(target); expect(link).toHaveBeenLastCalledWith('a', 'b');
    await click(out);
    await act(async () => { out.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })); });
    expect(target.disabled).toBe(true);
    const old = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => target });
    try {
      await act(async () => { pointer(out, 'pointerdown', 20, 20); pointer(out, 'pointermove', 160, 40); pointer(out, 'pointerup', 160, 40); });
      expect(link).toHaveBeenCalledTimes(2);
      expect(link).toHaveBeenLastCalledWith('a', 'b');
    } finally { if (old) Object.defineProperty(document, 'elementFromPoint', old); else Reflect.deleteProperty(document, 'elementFromPoint'); }
  });
});
