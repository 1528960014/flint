import { describe, expect, it } from 'vitest';
import {
  compileSceneGraph,
  rewriteSvgIdRefs,
  sampleTrack,
} from './sceneGraphCompiler';
import type { SceneGraphAnimation } from './types';

describe('sceneGraphCompiler', () => {
  it('isolates SVG IDs per instance without corrupting hex colors', () => {
    const anim: SceneGraphAnimation = {
      duration: 4,
      vb: [0, 0, 100, 100],
      nodes: [
        { id: 'root', tag: 'svg', parent: null, slot: 0 },
        { id: 'defs', tag: 'defs', parent: 'root', slot: 0 },
        { id: 'grad', tag: 'linearGradient', parent: 'defs', slot: 0, attrs: { id: 'g0' } },
        { id: 'body', tag: 'path', parent: 'root', slot: 1, attrs: { fill: 'url(#g0)', stroke: '#191512' } },
      ],
    };

    const a = compileSceneGraph(anim);
    const b = compileSceneGraph(anim);

    expect(a.ids.g0).toBeTruthy();
    expect(b.ids.g0).toBeTruthy();
    expect(a.ids.g0).not.toBe(b.ids.g0);
    expect(rewriteSvgIdRefs('url(#g0)', a.ids)).toBe(`url(#${a.ids.g0})`);
    expect(rewriteSvgIdRefs('#191512', a.ids)).toBe('#191512');
    expect(rewriteSvgIdRefs('#FFFFFF', a.ids)).toBe('#FFFFFF');
  });

  it('sorts children by slot regardless of input order', () => {
    const anim: SceneGraphAnimation = {
      duration: 4,
      vb: [0, 0, 100, 100],
      nodes: [
        { id: 'root', tag: 'svg', parent: null, slot: 0 },
        { id: 'second', tag: 'g', parent: 'root', slot: 2 },
        { id: 'first', tag: 'g', parent: 'root', slot: 1 },
      ],
    };

    const compiled = compileSceneGraph(anim);
    expect(compiled.byId.root.map(n => n.id)).toEqual(['first', 'second']);
  });

  it('interpolates continuous tracks and steps discrete tracks', () => {
    expect(sampleTrack({ times: [0, 1], values: [0, 10], discrete: false }, 0.25)).toBeCloseTo(2.5);
    expect(
      sampleTrack({ times: [0, 1], values: [[0, 0], [10, 20]], discrete: false }, 0.5),
    ).toEqual([5, 10]);
    expect(
      sampleTrack({ times: [0, 0.5, 1], values: ['1', '0', '1'], discrete: true }, 0.6),
    ).toBe('0');
  });
});
