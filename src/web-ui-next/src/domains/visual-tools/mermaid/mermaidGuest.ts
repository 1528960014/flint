import type { MermaidConfig } from 'mermaid';
import { SVG_LIMIT } from './safeSvg';

/** Mermaid uses document.body (including transient HTML for layout/errors). Run the
 * pinned standalone distribution in a fresh opaque document, not in the host DOM.
 * No authored text is interpolated into srcdoc. No daemon or network resolution. */
const bootstrap = String.raw`
mermaid.initialize({startOnLoad:false, securityLevel:'strict', htmlLabels:false});
addEventListener('message', async e => {
  if (e.source !== parent || e.ports.length !== 1) return;
  const port = e.ports[0];
  try {
    const { code, config, validate } = e.data;
    mermaid.initialize(config);
    await mermaid.parse(code);
    let svg = '';
    if (!validate) {
      const result = await mermaid.render('flint-mermaid', code);
      const container = document.createElement('div');
      document.body.append(container);
      container.innerHTML = result.svg;
      const root = container.querySelector('svg');
      // Bake in library CSS before removing stylesheets at the host boundary.
      // Read all computed values before mutating presentation attributes.
      const properties = 'fill stroke stroke-width stroke-dasharray stroke-linecap stroke-linejoin opacity fill-opacity stroke-opacity font-family font-size font-weight font-style text-anchor dominant-baseline stop-color'.split(' ');
      const rows = [...root.querySelectorAll('*')].filter(el => el.namespaceURI === root.namespaceURI).map(el => {
        const css = getComputedStyle(el);
        return [el, properties.map(p => css.getPropertyValue(p))];
      });
      for (const [el, values] of rows) properties.forEach((p,i) => { if(values[i]) el.setAttribute(p, values[i]); });
      svg = new XMLSerializer().serializeToString(root);
    }
    port.postMessage({svg});
  } catch(err) { port.postMessage({error:String(err.message || err).slice(0,4096)}); }
  finally { port.close(); }
}, {once:true});
`;
let verified:Promise<string>|undefined;
function offlineMermaid(){
  verified??=import('mermaid/dist/mermaid.min.js?raw').then(async({default:source})=>{
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(source));
    // Exact mermaid 11.12.2 distribution in the workspace lockfile.
    if(Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')!=='d0830a6c05546e9edb8fe20a8f545f3e0dc7c4c3134d584bad9c13a99d7a71e0')throw Error('离线 Mermaid 摘要不符');
    return source;
  }).catch(e=>{verified=undefined;throw e;});
  return verified;
}
export async function runMermaid(code: string, config: MermaidConfig, validate: boolean, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const bundle = await offlineMermaid();
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.title = 'Mermaid 排版';
    // Needs real layout metrics. display:none would produce empty labels.
    frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:1000px;height:800px;border:0;pointer-events:none;visibility:hidden';
    const channel = new MessageChannel();
    const cleanup = () => {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      channel.port1.close(); channel.port2.close(); frame.remove();
    };
    function fail(e: unknown) { cleanup(); reject(e); }
    const abort = () => fail(new DOMException('已取消', 'AbortError'));
    const timer = setTimeout(() => fail(Error('Mermaid 排版超时')), 15000);
    signal?.addEventListener('abort', abort, { once: true });
    channel.port1.onmessage = ({data}) => {
      if (typeof data?.svg !== 'string' || data.svg.length > SVG_LIMIT) { fail(Error(String(data?.error ?? '无效的渲染结果').slice(0,4096))); return; }
      cleanup(); resolve(data.svg);
    };
    frame.onload = () => frame.contentWindow?.postMessage({ code, config, validate }, '*', [channel.port2]);
    const nonce = crypto.randomUUID();
    const script = (s: string) => '<script nonce="'+nonce+'">'+s.replace(/<\/script/gi,'<\\/script')+'</script>';
    frame.srcdoc = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-'+nonce+'\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><body>'+script(bundle)+script(bootstrap);
    document.body.append(frame);
  });
}
