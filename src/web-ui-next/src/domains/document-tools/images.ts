import type { DocumentPort } from '@/daemon-sdk/domains/document-tools/types';

/** A Markdown image is a resource of the source document, not the viewing machine.
 * Keep relative lookup below the workspace root, including on Windows. No URL fetch fallback. */
export function relativeImagePath(host: DocumentPort, documentPath: string, reference: string) {
  const windows = host.origin.kind !== 'ssh' && /^(?:[A-Za-z]:|\\\\)/.test(host.origin.workspacePath);
  const path = (s: string) => windows ? s.replaceAll('\\','/') : s;
  const root = path(host.origin.workspacePath).replace(/\/$/,'');
  let doc = path(documentPath);
  if ((windows ? doc.toLowerCase() : doc).startsWith((windows ? root.toLowerCase() : root)+'/')) doc=doc.slice(root.length+1);
  const ref = path(decodeURIComponent(reference));
  if (!ref || Array.from(ref).some(c => c.charCodeAt(0)<32) || /^(?:[a-z][a-z\d+.-]*:|\/|\\)/i.test(ref) || /^(?:[a-z]:|\/|\\)/i.test(doc)) throw new Error('Not a workspace-relative image');
  const parts: string[]=[];
  for (const name of [...doc.split('/').slice(0,-1),...ref.split('/')]) {
    if (name==='..') { if (!parts.pop()) throw new Error('Image is outside the document workspace'); }
    else if (name && name!=='.') {
      if (windows && name.includes(':')) throw new Error('Invalid Windows workspace path');
      parts.push(name);
    }
  }
  return parts.join('/');
}
const starts = (a: Uint8Array, prefix: number[]) => prefix.every((b,i) => a[i]===b);
export function imageMime(bytes: Uint8Array, path: string) {
  const ascii = (n: number, start=0) => String.fromCharCode(...bytes.subarray(start,n+start));
  if (starts(bytes,[137,80,78,71,13,10,26,10])) return 'image/png';
  if (starts(bytes,[255,216,255])) return 'image/jpeg';
  if (/^GIF8[79]a/.test(ascii(6))) return 'image/gif';
  if (ascii(4)==='RIFF' && ascii(4,8)==='WEBP') return 'image/webp';
  if (ascii(2)==='BM') return 'image/bmp';
  if (starts(bytes,[0,0,1,0])) return 'image/x-icon';
  if (ascii(4,4)==='ftyp' && /avif|avis/.test(ascii(32,8))) return 'image/avif';
  if (/\.svg$/i.test(path) && /<svg(?:\s|>)/i.test(ascii(4096))) return 'image/svg+xml';
  throw new Error('Unsupported or invalid image data');
}
export async function imageResource(host: DocumentPort,path: string,signal?: AbortSignal) {
  const bytes = await host.read(path,signal);
  host.assertCurrent(); signal?.throwIfAborted();
  const type = imageMime(bytes,path);
  return { url:URL.createObjectURL(new Blob([bytes as BlobPart],{type})), type, size:bytes.length };
}
