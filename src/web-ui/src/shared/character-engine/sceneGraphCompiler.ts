import type {
  CompiledSceneGraph,
  SceneGraphAnimation,
  SceneGraphNode,
  SceneGraphTrack,
} from './types';

const SVG_NS = 'http://www.w3.org/2000/svg';
const GEOM_TAGS = new Set(['rect', 'circle', 'ellipse', 'line', 'polygon', 'polyline']);
const GEOM_ATTRS = ['cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'width', 'height', 'x1', 'x2', 'y1', 'y2', 'points'];
const HIDDEN_PRESENT_VALUES = new Set(['0', '', 'false', 'null', 'None']);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const URL_REF_RE = /url\(#([^)'"]+)\)/g;

let instanceSeq = 0;

function fmt(v: unknown): string {
  if (typeof v === 'number') {
    const r = Math.round(v);
    return Math.abs(v - r) < 1e-9
      ? String(r)
      : v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  }
  return String(v);
}

function attrText(v: unknown): string {
  if (Array.isArray(v)) return v.map(fmt).join(' ');
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') return fmt(v);
  return String(v);
}

function isIdRef(v: string): boolean {
  return v.charAt(0) === '#' && v.length > 1 && !HEX_COLOR_RE.test(v);
}

function regId(name: string, ids: Record<string, string>, prefix: string): void {
  if (!name) return;
  if (!(name in ids)) {
    ids[name] = `${prefix}_${name.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  }
}

function collectId(v: unknown, ids: Record<string, string>, prefix: string): void {
  if (typeof v !== 'string') return;
  URL_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_REF_RE.exec(v)) !== null) {
    regId(match[1], ids, prefix);
  }
  if (isIdRef(v)) {
    regId(v.slice(1), ids, prefix);
  }
}

export function rewriteSvgIdRefs(v: string, ids: Record<string, string>): string {
  if (isIdRef(v)) {
    const original = v.slice(1);
    return ids[original] ? `#${ids[original]}` : v;
  }
  if (!v.includes('url(#')) return v;
  URL_REF_RE.lastIndex = 0;
  return v.replace(URL_REF_RE, (_m, original: string) => `url(#${ids[original] || original})`);
}

function lerpOne(a: unknown, b: unknown, u: number): unknown {
  if (typeof a === 'number' && typeof b === 'number') {
    return a + (b - a) * u;
  }
  return u >= 0.5 ? b : a;
}

function lerpVal(a: unknown, b: unknown, u: number): unknown {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.map((item, idx) => lerpOne(item, b[idx], u));
  }
  return lerpOne(a, b, u);
}

export function sampleTrack(track: SceneGraphTrack, t: number): unknown {
  const { times, values } = track;
  if (!times || !times.length || !values || !values.length) return null;

  let lo = 0;
  let hi = times.length - 1;
  if (t + 1e-9 >= times[hi]) {
    lo = hi;
  } else if (t + 1e-9 < times[0]) {
    lo = 0;
  } else {
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (times[mid] <= t + 1e-9) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
  }

  const idx = Math.min(lo, values.length - 1);
  if (track.discrete) return values[idx];
  if (idx >= times.length - 1) return values[values.length - 1];

  const t0 = times[idx];
  const t1 = times[idx + 1];
  const u = t1 - t0 <= 0 ? 0 : Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
  return lerpVal(values[idx], values[Math.min(idx + 1, values.length - 1)], u);
}

function propsAt(node: SceneGraphNode, t: number): Record<string, unknown> {
  const out: Record<string, unknown> = Object.assign({}, node.props || {});
  if (node.tracks) {
    for (const [key, track] of Object.entries(node.tracks)) {
      const val = sampleTrack(track, t);
      if (val !== null) out[key] = val;
    }
  }
  return out;
}

/**
 * Compile a scene-graph animation with a globally unique ID namespace so
 * multiple concurrent SVG instances on the same page never clash on
 * gradients, masks, clipPaths, or filters.
 */
export function compileSceneGraph(anim: SceneGraphAnimation): CompiledSceneGraph {
  instanceSeq += 1;
  const prefix = `cg${instanceSeq}`;
  const ids: Record<string, string> = {};

  for (const node of anim.nodes) {
    if (node.attrs) {
      for (const v of Object.values(node.attrs)) collectId(v, ids, prefix);
    }
    if (node.props) {
      for (const v of Object.values(node.props)) collectId(v, ids, prefix);
    }
    if (node.tracks) {
      for (const tr of Object.values(node.tracks)) {
        if (tr.values) {
          for (const v of tr.values) collectId(v, ids, prefix);
        }
      }
    }
    const ownId = node.attrs?.id ?? node.props?.id;
    if (typeof ownId === 'string' && ownId && !/^[0-9.\-]+$/.test(ownId)) {
      regId(ownId, ids, prefix);
    }
  }

  const kids: Record<string, Array<[number, number, SceneGraphNode]>> = {};
  const roots: SceneGraphNode[] = [];
  anim.nodes.forEach((node, idx) => {
    if (node.parent === null || node.parent === undefined) {
      roots.push(node);
    } else {
      (kids[node.parent] ??= []).push([node.slot ?? 0, idx, node]);
    }
  });

  const byId: Record<string, SceneGraphNode[]> = {};
  for (const [parentId, list] of Object.entries(kids)) {
    list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    byId[parentId] = list.map(([, , node]) => node);
  }

  return {
    roots,
    byId,
    ids,
    duration: Number(anim.duration) > 0 ? Number(anim.duration) : 8,
    once: Boolean(anim.once),
    vb: anim.vb ?? [0, 0, 300, 300],
  };
}

export type TextureHrefResolver = (rawHref: string) => string;

export interface BuiltSceneItem {
  el: SVGElement;
  node: SceneGraphNode;
  hasDynamicTracks: boolean;
  lastDisplay?: string;
  lastAttrs: Map<string, string | null>;
}

export interface BuiltSceneSvg {
  svg: SVGSVGElement;
  items: BuiltSceneItem[];
  ids: Record<string, string>;
}

function setSvgAttr(
  el: SVGElement,
  key: string,
  val: unknown,
  ids: Record<string, string>,
  resolveHref: TextureHrefResolver,
  lastAttrs?: Map<string, string | null>,
): void {
  if (key === 'present') return;
  let attrName = key;
  let attrVal: string | null;
  if (val === null || val === undefined) {
    attrVal = null;
  } else if (key === 'id') {
    const str = String(val);
    attrVal = ids[str] ?? str;
  } else if (key === 'transform' && Array.isArray(val) && val.length === 6) {
    attrVal = `matrix(${val.map(fmt).join(',')})`;
  } else if (key === 'path') {
    attrName = 'd';
    attrVal = attrText(val);
  } else if (key === 'filter') {
    attrVal = val ? rewriteSvgIdRefs(String(val), ids) : null;
  } else if (key === 'href' || key === 'xlink:href') {
    attrName = 'href';
    const raw = String(val);
    attrVal = raw.startsWith('#') ? rewriteSvgIdRefs(raw, ids) : resolveHref(raw);
  } else {
    attrVal = rewriteSvgIdRefs(attrText(val), ids);
  }

  if (lastAttrs) {
    const prev = lastAttrs.get(attrName);
    if (prev === attrVal && lastAttrs.has(attrName)) return;
    lastAttrs.set(attrName, attrVal);
  }
  if (attrVal === null) {
    el.removeAttribute(attrName);
  } else {
    el.setAttribute(attrName, attrVal);
  }
}

export function buildSceneSvg(
  compiled: CompiledSceneGraph,
  resolveHref: TextureHrefResolver,
): BuiltSceneSvg {
  const items: BuiltSceneItem[] = [];

  const make = (node: SceneGraphNode): SVGElement => {
    let tag = node.tag;
    const morph = Boolean(node.tracks?.path) && GEOM_TAGS.has(tag);
    if (morph) tag = 'path';

    const el = document.createElementNS(SVG_NS, tag);
    const attrs: Record<string, unknown> = Object.assign({}, node.attrs || {});
    if (morph) {
      for (const attr of GEOM_ATTRS) delete attrs[attr];
    }
    if (tag === 'svg') {
      attrs.viewBox = compiled.vb.map(fmt).join(' ');
      attrs.width = '100%';
      attrs.height = '100%';
      attrs.preserveAspectRatio = 'xMidYMid meet';
    }
    delete attrs.slot;

    const lastAttrs = new Map<string, string | null>();
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === '') continue;
      setSvgAttr(el, k, v, compiled.ids, resolveHref, lastAttrs);
    }

    const hasDynamicTracks = Boolean(node.tracks && Object.keys(node.tracks).length > 0);
    items.push({ el, node, hasDynamicTracks, lastAttrs });

    for (const child of compiled.byId[node.id] || []) {
      el.appendChild(make(child));
    }
    return el;
  };

  let svg: SVGSVGElement;
  if (compiled.roots.length === 1 && compiled.roots[0].tag === 'svg') {
    svg = make(compiled.roots[0]) as SVGSVGElement;
  } else {
    svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', compiled.vb.map(fmt).join(' '));
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    for (const root of compiled.roots) {
      svg.appendChild(make(root));
    }
  }

  return { svg, items, ids: compiled.ids };
}

export function applySceneFrame(
  built: BuiltSceneSvg,
  t: number,
  resolveHref: TextureHrefResolver,
  isInitialFrame = false,
): void {
  for (const item of built.items) {
    if (!isInitialFrame && !item.hasDynamicTracks) continue;
    const props = propsAt(item.node, t);
    let present = props.present;
    if (Array.isArray(present)) present = present[0];
    if (present === undefined) present = '1';
    const nextDisplay = HIDDEN_PRESENT_VALUES.has(String(present).trim()) ? 'none' : '';
    if (item.lastDisplay !== nextDisplay) {
      item.lastDisplay = nextDisplay;
      item.el.style.display = nextDisplay;
    }
    for (const [k, v] of Object.entries(props)) {
      setSvgAttr(item.el, k, v, built.ids, resolveHref, item.lastAttrs);
    }
  }
}
