// The OUTER document belongs to Flint and never executes template markup. Its
// frame-src also constrains subsequent navigations of the inner template frame.
// Both documents have opaque origins; neither is a preload/IPC participant.
const topic = 'flint-card-snapshot-v1';
const basePolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; " +
  "connect-src 'none'; media-src 'none'; font-src 'none'; object-src 'none'; worker-src 'none'; " +
  "base-uri 'none'; form-action 'none'";
const featurePolicy = "camera 'none'; microphone 'none'; display-capture 'none'; geolocation 'none'; " +
  "clipboard-read 'none'; clipboard-write 'none'; payment 'none'; usb 'none'";
export const customFrameFeatures = featurePolicy;

const guestBridge = `(() => {
  const handlers = new Set();
  let snapshot;
  const deliver = fn => { try { fn(snapshot); } catch { /* keep independent consumers live */ } };
  Object.defineProperty(window, 'openbitfunCard', { value: Object.freeze({
    onData(fn) {
      if (typeof fn !== 'function') return;
      handlers.add(fn);
      if (snapshot !== undefined) deliver(fn);
      return () => handlers.delete(fn);
    },
    // There is deliberately no host opener, invoke, or generic message relay.
    openLink() { return false; }
  }) });
  addEventListener('message', e => {
    if (e.source !== parent || e.data?.type !== '${topic}') return;
    snapshot = e.data.payload;
    handlers.forEach(deliver);
  });
})();`;
const relay = `(() => {
  const child = document.querySelector('iframe');
  let latest;
  const send = () => { if (latest) child.contentWindow.postMessage(latest, '*'); };
  child.addEventListener('load', send);
  addEventListener('message', e => {
    if (e.source !== parent || e.data?.type !== '${topic}') return;
    latest = e.data;
    send();
  });
})();`;

const escapeAttribute = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
  .replace(/</g, '&lt;').replace(/>/g, '&gt;');
const documentHead = (policy: string) => '<!doctype html><html><head><meta charset="utf-8">' +
  '<meta http-equiv="Content-Security-Policy" content="' + policy + '"><meta name="referrer" content="no-referrer">';
const css = `
* {box-sizing:border-box} html,body {margin:0;background:transparent}
body {color:var(--flint-text,CanvasText);font:14px/1.5 system-ui;overflow-wrap:anywhere}
img,svg,canvas {max-width:100%} pre {white-space:pre-wrap} a {color:var(--flint-accent)}
.openbitfun-card-stack,.openbitfun-card-list {display:grid;gap:4px}
.openbitfun-card-list {padding:0;margin:0;list-style:none}
.openbitfun-card-row,.openbitfun-card-item {display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.openbitfun-card-item+.openbitfun-card-item {border-top:1px solid var(--flint-border)}
.openbitfun-card-value {font-size:1.25rem;font-weight:600;font-variant-numeric:tabular-nums}
.openbitfun-card-muted {color:var(--flint-text-muted)} .openbitfun-card-truncate {min-width:0;overflow-wrap:anywhere}
.openbitfun-card-good {color:var(--flint-success)} .openbitfun-card-warn {color:var(--flint-warning)}
.openbitfun-card-bad {color:var(--flint-danger)}`;
const still = '*,*::before,*::after {animation:none!important;transition:none!important;scroll-behavior:auto!important}';

export interface CustomCardPayload {
  card: { id: string; title: string; subtitle?: string };
  data: unknown;
  error?: string;
}

export function snapshotMessage(payload: CustomCardPayload) {
  return { type: topic, payload };
}

/** Only serialize display tokens; never interpolate a URL, source command,
 * arbitrary skin CSS or snapshot data into executable source. */
export function buildCustomCardDocument(html: string, colors: Readonly<Record<string, string>>, reduce: boolean) {
  if (new TextEncoder().encode(html).length > 96 * 1024) throw new RangeError('自定义卡片超过 96 KiB 限制');
  const properties = Object.entries(colors)
    .filter(([name, value]) => /^--flint-[a-z-]+$/.test(name) && /^[\w\s#(),./%-]+$/.test(value) && !/url\s*\(/i.test(value))
    .map(([name, value]) => name + ':' + value + ';').join('');
  const guest = documentHead(basePolicy + "; frame-src 'none'") + '<style>:root{' + properties +
    '--openbitfun-color-content-primary:var(--flint-text);--openbitfun-color-content-secondary:var(--flint-text-muted);' +
    '--openbitfun-color-accent-default:var(--flint-accent);--openbitfun-color-border-subtle:var(--flint-border);}' +
    css + (reduce ? still : '@media(prefers-reduced-motion:reduce){' + still + '}') +
    '</style><script>' + guestBridge + '</script></head><body>' + html + '</body></html>';
  return documentHead(basePolicy + '; frame-src about:') +
    '<style>*{box-sizing:border-box}html,body,iframe{width:100%;height:100%;margin:0;border:0;background:transparent;display:block}</style>' +
    '</head><body><iframe title="卡片内容" sandbox="allow-scripts" referrerpolicy="no-referrer" allow="' +
    featurePolicy + '" srcdoc="' + escapeAttribute(guest) + '"></iframe><script>' + relay + '</script></body></html>';
}
