import { withinBytes, KiB } from '../scope';
import { isCodexVisualUri } from './reference';

/** Admission happens in an inert template. Neither a v2 URI nor a data script
 * grants script permission. Never fall back from an invalid spec to executable HTML. */
export async function openVisualDocument(source: string, uri: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!withinBytes(source, 1024 * KiB)) throw Error('可视化文档超过 1 MiB');
  const template = document.createElement('template');
  template.innerHTML = source;
  const root = template.content;
  if (root.querySelector('figure[data-openbitfun-visualize] > script[type="application/json"]:not([data-visual-atlas])')) {
    const {parseVisualDocument} = await import('./document');
    signal.throwIfAborted();
    return parseVisualDocument(source);
  }
  const executable = Array.from(root.querySelectorAll('script')).some(script => {
    const type = (script.getAttribute('type') ?? '').trim().toLowerCase();
    return !type || type === 'module' || /^(?:application|text)\/(?:x-)?(?:java|ecma)script(?:\s*;|$)/.test(type);
  }) || Array.from(root.querySelectorAll('*')).some(el => el.getAttributeNames().some(name => /^on[a-z]/i.test(name)));
  if (executable) return isCodexVisualUri(uri) ? {kind: 'figure'} as const : {kind: 'invalid'} as const;
  if (root.querySelector('script[type="application/json"][data-visual-atlas="1"]')) {
    const {materializeAtlas} = await import('../figure/regionalAtlas');
    source = await materializeAtlas(source, signal);
  }
  return {kind: 'static', html: source} as const;
}
