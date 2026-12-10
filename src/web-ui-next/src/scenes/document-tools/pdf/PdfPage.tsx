import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask, TextLayer, PageViewport } from 'pdfjs-dist';
import { Button } from '@/ui/primitives';
import type { PdfReviewAnnotation } from '@/domains/document-tools/pdf/pdfReview';
import type { RenderedPage } from './highlight';
import { newAnnotation } from '@/domains/document-tools/pdf/pdfReview';
import { PdfOverlay, type PdfInteraction } from './PdfOverlay';
import type { pageVisibility } from './pageVisibility';
import './pdfText.css';

export interface PdfPageProps {
  doc: PDFDocumentProxy; engine: typeof import('pdfjs-dist'); pageNumber: number;
  pages:Map<number,RenderedPage>; observe: ReturnType<typeof pageVisibility>; copy: boolean; zoom: number; rotation: number; annotations: PdfReviewAnnotation[]; review?: PdfInteraction;
}
export function PdfPage({ doc, engine, pageNumber, copy, zoom, rotation, annotations, review, observe, pages }: PdfPageProps) {
  const pageEl = useRef<HTMLDivElement>(null), layers = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(pageNumber === 1);
  const [size, setSize] = useState({ width: 612, height: 792 });
  const [viewport, setViewport] = useState<PageViewport>();
  const [error, setError] = useState('');
  useEffect(() => observe(pageEl.current!,setNear),[observe]);
  useEffect(() => {
    const node = layers.current!;
    let alive = true, page: PDFPageProxy | undefined, task: RenderTask | undefined, text: TextLayer | undefined;
    setViewport(undefined); setError('');
    if (!near) return;
    void (async () => {
      page = await doc.getPage(pageNumber);
      if (!alive) { page.cleanup(); return; }
      const original = page.getViewport({ scale: 1 });
      setSize({ width: original.width, height: original.height });
      const vp = page.getViewport({ scale: zoom / 100, rotation: (page.rotate + rotation) % 360 });
      // Cap raster backing pixels independently of viewport/user-space geometry.
      const ratio = Math.min(devicePixelRatio || 1, 2, 16384/vp.width, 16384/vp.height, Math.sqrt(16_777_216 / (vp.width * vp.height)));
      const canvas = document.createElement('canvas');
      canvas.setAttribute('aria-label','PDF page ' + pageNumber);
      canvas.width = Math.max(1,Math.floor(vp.width * ratio)); canvas.height = Math.max(1,Math.floor(vp.height * ratio));
      canvas.style.width = vp.width + 'px'; canvas.style.height = vp.height + 'px';
      node.replaceChildren(canvas);
      task = page.render({ canvas, viewport: vp, transform: [ratio,0,0,ratio,0,0] });
      const work: Promise<unknown>[] = [task.promise];
      if (copy) {
        const el = document.createElement('div');
        el.dataset.slot = 'pdf-text-layer';
        el.style.setProperty('--total-scale-factor',String(vp.scale * vp.userUnit));
        node.append(el);
        text = new engine.TextLayer({ container: el, viewport: vp, textContentSource: page.streamTextContent() });
        work.push(text.render());
      }
      await Promise.all(work);
      if (alive) setViewport(vp);
    })().catch(cause => { if (alive) setError(String(cause)); });
    return () => { alive = false; task?.cancel(); text?.cancel(); node.replaceChildren(); page?.cleanup(); };
  }, [doc, engine, pageNumber, zoom, rotation, near, copy]);
  useEffect(() => {
    if (!viewport || !near || !copy || !layers.current) return;
    pages.set(pageNumber,{layer:layers.current,viewport});
    return () => { pages.delete(pageNumber); };
  },[pages,pageNumber,viewport,near,copy]);
  const width = (rotation % 180 ? size.height : size.width) * zoom/100;
  const height = (rotation % 180 ? size.width : size.height) * zoom/100;
  return <div ref={pageEl} data-slot="pdf-page" data-page={pageNumber} className="relative mx-auto my-3 bg-surface outline outline-border"
    aria-label={'Page ' + pageNumber} style={{width,height}}>
    <div data-slot="pdf-page-layers" className="absolute inset-0" ref={layers} />
    {error && <p role="alert" className="p-3 text-danger">{error}</p>}
    {near && viewport && review && <PdfOverlay {...review} viewport={viewport} page={pageNumber} annotations={annotations} />}
    {near && viewport && review?.tool === 'note' && <Button size="sm" className="absolute end-2 top-2" onClick={() => {
      const [x,y] = viewport.convertToPdfPoint(width/2,height/2);
      review.add(newAnnotation('note',pageNumber,[x!,y!,x!+16,y!+16],review.color));
    }}>Note at page center</Button>}
  </div>;
}
