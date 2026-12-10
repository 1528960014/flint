// Asset URLs are rewritten by Vite, including in an offline/file: renderer. Only the
// URL table lives in the reader island; fonts and packed CMaps are fetched by name.
const urls = import.meta.glob<string>(
  '../../../../node_modules/pdfjs-dist/{cmaps/*.bcmap,standard_fonts/*.{ttf,pfb},wasm/*.wasm}',
  { eager: true, query: '?url&no-inline', import: 'default' },
);
const assets = new Map(Object.entries(urls).map(([path, url]) => [path.split('/').pop()!, url]));
async function getAsset(name: string) {
  const url = assets.get(name);
  if (!url) throw new Error('Unknown PDF resource: ' + name);
  // Chromium fetch does not uniformly support file: in a packaged loadFile window.
  // These paths come only from Vite's static asset map, never from a PDF operand.
  if (new URL(url, document.baseURI).protocol === 'file:') {
    return new Promise<Uint8Array>((resolve,reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET',url); xhr.responseType='arraybuffer';
      xhr.onload=() => xhr.response instanceof ArrayBuffer && xhr.response.byteLength
        ? resolve(new Uint8Array(xhr.response)) : reject(new Error('Empty PDF resource: '+name));
      xhr.onerror=() => reject(new Error('Unavailable PDF resource: '+name));
      xhr.send();
    });
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error('Unavailable PDF resource: ' + name);
  return new Uint8Array(await response.arrayBuffer());
}
export const localPdfResources = {
  useWorkerFetch: false,
  CMapReaderFactory: class { async fetch({ name }: { name: string }) {
    return { cMapData: await getAsset(name + '.bcmap'), isCompressed: true };
  } },
  StandardFontDataFactory: class { fetch({ filename }: { filename: string }) { return getAsset(filename); } },
  WasmFactory: class { fetch({ filename }: { filename: string }) { return getAsset(filename); } },
};
export async function loadPdfReader() {
  const [engine, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
  engine.GlobalWorkerOptions.workerSrc = worker.default;
  return engine;
}
