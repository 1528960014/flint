/** Portable review data. Coordinates use unrotated PDF user space, never screen pixels. */
export type PdfReviewTool = 'select' | 'highlight' | 'note' | 'ink';
export type PdfReviewColor = 'yellow' | 'green' | 'blue' | 'pink';
export type PdfRect = [number, number, number, number];
export interface PdfReviewComment { id: string; body: string; createdAt: string }
export interface PdfReviewAnnotation {
  id: string;
  kind: Exclude<PdfReviewTool, 'select'>;
  page: number;
  rect: PdfRect;
  color: PdfReviewColor;
  quote?: string;
  quads?: number[];
  strokes?: number[][];
  comments: PdfReviewComment[];
  resolved?: boolean;
  createdAt: string;
  [key: string]: unknown;
}
export interface PdfReviewData {
  version: 1;
  fingerprint: string;
  annotations: PdfReviewAnnotation[];
  [key: string]: unknown;
}
/** These are document ink values, independent of the application theme. */
export const PDF_REVIEW_INK: Record<PdfReviewColor, [number, number, number]> = {
  yellow: [1, 0.82, 0.16], green: [0.27, 0.7, 0.36], blue: [0.22, 0.52, 0.95], pink: [0.91, 0.34, 0.55],
};
export const emptyPdfReview = (): PdfReviewData => ({ version: 1, fingerprint: '', annotations: [] });
export function parsePdfReview(text: string): PdfReviewData {
  const data = JSON.parse(text) as PdfReviewData;
  if (data?.version !== 1 || typeof data.fingerprint !== 'string' || !Array.isArray(data.annotations)) {
    throw new Error('Unsupported PDF review format. The existing file has been preserved.');
  }
  const ids = new Set<string>();
  for (const item of data.annotations) {
    if (!item || typeof item.id !== 'string' || ids.has(item.id)
      || !['highlight', 'note', 'ink'].includes(item.kind) || !Number.isSafeInteger(item.page) || item.page < 1
      || !Array.isArray(item.rect) || item.rect.length !== 4 || !item.rect.every(Number.isFinite)
      || !Object.prototype.hasOwnProperty.call(PDF_REVIEW_INK, item.color) || typeof item.createdAt !== 'string' || !Array.isArray(item.comments)
      || (item.resolved !== undefined && typeof item.resolved !== 'boolean')
      || (item.quote !== undefined && typeof item.quote !== 'string')
      || item.comments.some(comment => !comment || typeof comment.id !== 'string'
        || typeof comment.body !== 'string' || typeof comment.createdAt !== 'string')
      || (item.quads !== undefined && (!Array.isArray(item.quads) || item.quads.length % 8 !== 0 || !item.quads.every(Number.isFinite)))
      || (item.strokes !== undefined && (!Array.isArray(item.strokes)
        || item.strokes.some(stroke => !Array.isArray(stroke) || stroke.length < 4 || stroke.length % 2 !== 0 || !stroke.every(Number.isFinite))))) {
      throw new Error('Invalid PDF review data. The existing file has been preserved.');
    }
    ids.add(item.id);
  }
  return data;
}
export function pdfBounds(points: number[]): PdfRect {
  let l = Infinity, r = -Infinity, b = Infinity, t = -Infinity;
  for (let i = 0; i < points.length; i += 2) {
    const x = points[i]!, y = points[i + 1]!;
    l = Math.min(l, x); r = Math.max(r, x); b = Math.min(b, y); t = Math.max(t, y);
  }
  return [l, b, r, t];
}
export function reviewSidecarPath(path: string): string { return `${path}.openbitfun-review.json`; }
export function annotatedPdfPath(path: string): string { return path.replace(/\.(tex|pdf)$/i, '').replace(/\.annotated$/i, '') + '.annotated.pdf'; }

export function newAnnotation(kind: PdfReviewAnnotation['kind'], page: number, points: number[], color: PdfReviewColor): PdfReviewAnnotation {
  return { id: crypto.randomUUID(), kind, page, rect: pdfBounds(points), color, comments: [],
    createdAt: new Date().toISOString(), ...(kind === 'ink' ? { strokes: [points] } : kind === 'highlight' ? { quads: points } : {}) };
}
