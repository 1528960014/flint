import { useRef, useState } from 'react';
import type { PageViewport } from 'pdfjs-dist';
import { newAnnotation, PDF_REVIEW_INK, type PdfReviewAnnotation, type PdfReviewColor, type PdfReviewTool } from '@/domains/document-tools/pdf/pdfReview';
import { pdfPoint, viewportPoints } from '@/domains/document-tools/pdf/pdfReviewGeometry';

export interface PdfInteraction {
  tool: PdfReviewTool;
  color: PdfReviewColor;
  add: (annotation: PdfReviewAnnotation) => void;
  select: (id: string) => void;
}
export interface PdfOverlayProps extends PdfInteraction {
  page: number; viewport: PageViewport; annotations: PdfReviewAnnotation[];
}
export function PdfOverlay({ page, viewport, annotations, tool, color, add, select }: PdfOverlayProps) {
  const draft = useRef<{ id: number; points: number[] } | null>(null);
  const [preview, setPreview] = useState<number[]>([]);
  const drawing = tool === 'ink' || tool === 'note';
  const project = (points: number[]) => viewportPoints(points, viewport).map(p => p.join(',')).join(' ');
  return <svg data-slot="pdf-review-overlay" aria-label={'Annotations on page ' + page} width={viewport.width} height={viewport.height}
    className={'absolute inset-0 ' + (drawing ? 'touch-none cursor-crosshair' : 'pointer-events-none')}
    onPointerDown={e => {
      if (!drawing || !e.isPrimary || e.button !== 0) return;
      const [x,y] = pdfPoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), viewport);
      if (tool === 'note') { add(newAnnotation('note', page, [x,y,x+16,y+16], color)); return; }
      e.currentTarget.setPointerCapture(e.pointerId);
      draft.current = { id: e.pointerId, points: [x,y] }; setPreview([x,y]);
    }}
    onPointerMove={e => {
      const stroke = draft.current;
      if (tool !== 'ink' || stroke?.id !== e.pointerId) return;
      stroke.points.push(...pdfPoint(e.clientX,e.clientY,e.currentTarget.getBoundingClientRect(),viewport));
      setPreview(stroke.points.slice());
    }}
    onPointerCancel={() => { draft.current = null; setPreview([]); }}
    onLostPointerCapture={() => { draft.current = null; setPreview([]); }}
    onPointerUp={e => {
      const stroke = draft.current;
      if (tool !== 'ink' || stroke?.id !== e.pointerId) return;
      stroke.points.push(...pdfPoint(e.clientX,e.clientY,e.currentTarget.getBoundingClientRect(),viewport));
      draft.current = null; setPreview([]); add(newAnnotation('ink', page, stroke.points, color));
    }}>
    {annotations.map(a => {
      const ink = 'rgb(' + PDF_REVIEW_INK[a.color].map(n => Math.round(255*n)).join(' ') + ')';
      const points = viewportPoints(a.rect, viewport);
      return <g key={a.id} fill={ink} style={{ pointerEvents: tool === 'select' ? 'visiblePainted' : 'none' }} onClick={() => select(a.id)}>
        {a.kind === 'ink' ? a.strokes?.map((p,i) => <polyline key={i} points={project(p)} fill="none" stroke={ink} strokeWidth={2*viewport.scale} />)
        : a.kind === 'note' ? <rect x={Math.min(points[0]![0]!,points[1]![0]!)} y={Math.min(points[0]![1]!,points[1]![1]!)}
          width={Math.abs(points[1]![0]!-points[0]![0]!)} height={Math.abs(points[1]![1]!-points[0]![1]!)} stroke="currentColor" />
        : Array.from({length: (a.quads?.length ?? 0)/8}, (_,i) => {
          const q = a.quads!.slice(8*i,8*i+8);
          return <polygon key={i} points={project([...q.slice(0,4),...q.slice(6),...q.slice(4,6)])} fillOpacity={0.36} />;
        })}
      </g>;
    })}
    {!!preview.length && <polyline points={project(preview)} stroke="currentColor" fill="none" />}
  </svg>;
}
