import type { PageViewport } from 'pdfjs-dist';
import { newAnnotation, type PdfReviewAnnotation, type PdfReviewColor } from '@/domains/document-tools/pdf/pdfReview';
import { selectionQuads } from '@/domains/document-tools/pdf/pdfReviewGeometry';

export interface RenderedPage { layer:HTMLElement; viewport:PageViewport }
/** Clip a multi-page selection to each live text layer before projecting. Selection
 * cannot leak header/sidebar text into a PDF; all highlights form one undo step. */
export function selectedHighlights(root:HTMLElement, pages:Map<number,RenderedPage>, color:PdfReviewColor) {
  const selection=root.ownerDocument.getSelection();
  const notes:PdfReviewAnnotation[]=[];
  if (!selection?.rangeCount || selection.isCollapsed || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return notes;
  const selected=selection.getRangeAt(0);
  for (const [number,{layer,viewport}] of [...pages].sort(([a],[b])=>a-b)) {
    const text=layer.querySelector('[data-slot="pdf-text-layer"]');
    if (!text || !selected.intersectsNode(text)) continue;
    const local=root.ownerDocument.createRange(); local.selectNodeContents(text);
    if (text.contains(selected.startContainer)) local.setStart(selected.startContainer,selected.startOffset);
    if (text.contains(selected.endContainer)) local.setEnd(selected.endContainer,selected.endOffset);
    const quote=local.toString();
    if (!quote.trim()) continue;
    const quads=selectionQuads([...local.getClientRects()],layer.getBoundingClientRect(),viewport);
    if (quads.length) notes.push({...newAnnotation('highlight',number,quads,color),quote});
  }
  if (notes.length) selection.removeAllRanges();
  return notes;
}
