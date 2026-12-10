/* global document, getComputedStyle, innerWidth, innerHeight, NodeFilter, Image */
// CSS colour strings (including computed color(srgb …)) are resolved by the
// same Chromium that paints each scene. Do not estimate a gradient or glass
// ground from the first opaque ancestor. Sample the actual composited pixels.
export function textRuns(selector) {
  const scope = document.querySelector(selector);
  if (!scope) throw Error('Missing audit surface: ' + selector);
  const runs = [];
  function add(el, label, rects, pseudo) {
    if (el.closest('option, [inert], [hidden], .sr-only, [data-slot="skeleton"]')) return;
    const css = getComputedStyle(el, pseudo);
    if (css.visibility !== 'visible' || !el.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) return;
    let opacity = pseudo ? Number(css.opacity) : 1;
    for (let n = el; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
    if (opacity === 0) return;
    const points = [];
    for (const r of rects) {
      if (r.width <= 1 || r.height <= 1) continue;
      const y = Math.floor(r.top + r.height / 2);
      for (const fraction of [.25,.5,.75]) {
        const x = Math.floor(r.left + r.width * fraction);
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
        const hit = document.elementFromPoint(x, y);
        // Respect scroll clipping, occlusion (including sticky headers), and
        // pointer-transparent chart labels / button decorations.
        if (hit && (el.contains(hit) || hit.contains(el))) points.push([x,y]);
      }
    }
    if (points.length) runs.push({ label:label.trim().slice(0,90),
      slot:el.closest('[data-slot]')?.getAttribute('data-slot') ?? el.localName,
      ink:el.localName === 'text' ? css.fill : css.color, opacity, points });
  }
  for (const root of [scope, ...document.querySelectorAll('[role="tooltip"]')]) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n=walker.nextNode(); n; n=walker.nextNode()) {
      if (!n.parentElement || !n.textContent.trim() || n.parentElement.closest('textarea,script,style')) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      add(n.parentElement, n.textContent, range.getClientRects());
    }
    for (const el of root.querySelectorAll('input:not([type=checkbox]):not([type=file]), textarea, select')) {
      const label = el.selectedOptions?.[0]?.label || el.value || el.placeholder;
      if (label) add(el, label, el.getClientRects(), el.matches(':placeholder-shown') ? '::placeholder' : undefined);
    }
  }
  if (!runs.length) throw Error('No visible ink in ' + selector);
  return runs;
}

export const inkMask = `
  *, ::placeholder { -webkit-text-fill-color: transparent !important; text-shadow: none !important;
    text-decoration-color: transparent !important; caret-color: transparent !important; }
  svg text { fill: transparent !important; stroke: transparent !important; }
`;

export async function grounds({ png, runs }) {
  const image = new Image();
  image.src = 'data:image/png;base64,' + png;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.width; canvas.height = image.height;
  const ctx = canvas.getContext('2d', {willReadFrequently:true});
  ctx.drawImage(image,0,0);
  const data = ctx.getImageData(0,0,canvas.width,canvas.height).data;
  return runs.map(({points,...run}) => ({...run, grounds:[...new Set(points.map(([x,y]) => {
    const i = 4 * (y * canvas.width + x);
    return 'rgb(' + data[i] + ' ' + data[i+1] + ' ' + data[i+2] + ')';
  }))]}));
}

// Read actual projected variables on a nested space, including the worst
// permitted custom tint. For sRGB colour-mix every channel lies between the
// black/white cases. Glass is checked over both extreme backdrops too.
export function materialPairs() {
  const host = document.createElement('div'), leaf = document.createElement('span');
  host.className = 'flint-space';
  // Reduced-motion CSS uses 0.01ms, not zero. Read a test paint with no
  // transition at all, never the previous variable's first animation frame.
  leaf.style.setProperty('transition-property','none','important');
  host.style.cssText = 'position:fixed;left:-9999px;pointer-events:none';
  host.append(leaf); document.body.append(host);
  const rows = [];
  try {
    for (const tint of ['#000','#fff','var(--flint-info)']) {
      host.style.setProperty('--flint-space-accent',tint);
      const read = key => {
        if (!getComputedStyle(host).getPropertyValue('--flint-' + key).trim()) throw Error('Missing role: ' + key);
        leaf.style.setProperty('background-color','var(--flint-' + key + ')','important');
        return getComputedStyle(leaf).backgroundColor;
      };
      const inks = ['text','text-muted','accent','danger','success','info','warning','focus','control-edge'];
      for (const ground of ['canvas','sidebar','surface','surface-elevated','hover','selection',
        'space-wash','space-chrome','space-panel','space-glass']) {
        const bg = read(ground);
        for (const name of inks) {
          for (const under of ground === 'space-glass' ? ['black','white'] : ['white']) {
            rows.push({label:name+' / '+ground+' / '+tint, ink:read(name), bg, under,
              limit:name === 'focus' || name === 'control-edge' ? 3 : 4.5});
          }
        }
      }
      rows.push({label:'match-ink / match-ground',ink:read('match-ink'),bg:read('match-ground'),limit:4.5},
        {label:'accent-fg / accent',ink:read('accent-fg'),bg:read('accent'),limit:4.5});
    }
    return rows;
  } finally { host.remove(); }
}

// Four mid-edge samples avoid the rounded corners. The paired paints tell
// us if a ring is actually visible (a declared outline may be clipped).
export function focusPoints(el) {
  if (document.activeElement !== el || !el.matches(':focus-visible'))
    throw Error('Expected visible keyboard focus on ' + el.outerHTML.slice(0, 120));
  const css = getComputedStyle(el);
  const width = parseFloat(css.outlineWidth);
  if (!width || css.outlineStyle === 'none') throw Error('Focused control has no outline');
  const {left,top,right,bottom,width:w,height:h} = el.getBoundingClientRect();
  const d = parseFloat(css.outlineOffset) + width / 2;
  return [[left+w/2, top-d],[right+d, top+h/2],[left+w/2,bottom+d],[left-d,top+h/2]]
    .map(pt => pt.map(Math.floor))
    .filter(([x,y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight);
}
