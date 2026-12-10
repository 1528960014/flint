import { describe, expect, it } from 'vitest';
import { connector, fitView, gridStyle, HOME, MAX_ZOOM, MIN_ZOOM, toWorld, zoomAt } from './canvasGeometry';
import { addDependency, type DraftStep } from './blueprintApi';

describe('signed world geometry', () => {
  it('fits negative-only, mixed-sign and distant boxes with padding; only Fit may go below 25%', () => {
    for (const [left, right] of [[-1460, -210], [-500000, 900000], [5000, 5500]] as const) {
      const boxes = [{ x: left, y: -700, width: 224, height: 86 }, { x: right, y: 320, width: 224, height: 86 }];
      const c = fitView(boxes, 920, 400);
      expect((left + right + 224) / 2 * c.zoom + c.x).toBeCloseTo(460);
      for (const b of boxes) {
        expect(b.x * c.zoom + c.x).toBeGreaterThanOrEqual(31.99);
        expect(b.y * c.zoom + c.y).toBeGreaterThanOrEqual(31.99);
        expect((b.x + b.width) * c.zoom + c.x).toBeLessThanOrEqual(888.01);
        expect((b.y + b.height) * c.zoom + c.y).toBeLessThanOrEqual(368.01);
      }
      if (left < -10000) expect(c.zoom).toBeLessThan(MIN_ZOOM);
    }
    expect(fitView([], 0, 0)).toEqual(HOME);
  });

  it('keeps the world point under the cursor fixed when clamped at both manual zoom limits', () => {
    const base = { x: -315.4, y: 890.3, zoom: 1.35 }, anchor = { x: 75, y: 55 };
    for (const scale of [0.001, 0.5, 2, 999]) {
      const next = zoomAt(base, anchor, scale);
      expect(next.zoom).toBe(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scale)));
      expect(toWorld(next, anchor).x).toBeCloseTo(toWorld(base, anchor).x);
      expect(toWorld(next, anchor).y).toBeCloseTo(toWorld(base, anchor).y);
    }
  });

  it('keeps the infinite dot pattern aligned to world zero at subpixel and rescue scales', () => {
    for (const zoom of [0.0001, 0.25, 1.12, 2.5]) {
      const c = { zoom, x: -370.324, y: 211.43 }, grid = gridStyle(c);
      const size = parseFloat(grid.backgroundSize);
      const [x, y] = grid.backgroundPosition.split(' ').map(parseFloat);
      const phase = (pos: number, pan: number) => (pos + size / 2 - pan) / size;
      expect(size).toBeGreaterThanOrEqual(8);
      for (const n of [phase(x!, c.x), phase(y!, c.y)]) expect(n).toBeCloseTo(Math.round(n));
    }
  });

  it('includes the control hull and arrow of a backward, negative-coordinate dependency', () => {
    const edge = connector({ x: -100, y: -40 }, { x: -1400, y: -380 });
    expect(edge.pathD).toMatch(/^M -100 -40 C/);
    const b = edge.bounds;
    expect(b.x).toBeLessThan(-1400);
    expect(b.x + b.width).toBeGreaterThan(-100);
    expect(b.y).toBeLessThan(-380);
    expect(b.y + b.height).toBeGreaterThan(-40);
  });
});

describe('blueprint edits', () => {
  const s = (id: string, deps: string[] = []): DraftStep => ({ id, title: id, leadAssistantId: 'owner', dependsOnStepIds: deps });
  const a = s('a'), b = s('b', ['a']), c = s('c', ['b']);
  it('rejects missing, self, duplicate and transitive cycle edges before any save', () => {
    for (const [from, to] of [['a','missing'], ['b','b'], ['a','b'], ['c','a']] as const) {
      expect(() => addDependency([a, b, c], from, to)).toThrow();
    }
  });
  it('only changes the target dependencies and keeps execution, grant, and future fields intact', () => {
    const target = { ...s('c'), readonly: true, fastMode: false, futureOption: { n: 1 } };
    const next = addDependency([a, b, target], 'a', 'c');
    expect(next[0]).toBe(a); expect(next[1]).toBe(b);
    expect(next[2]).toEqual({ ...target, dependsOnStepIds: ['a'] });
    expect(target.dependsOnStepIds).toEqual([]);
  });
});
