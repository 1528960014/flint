import type { PageViewport } from 'pdfjs-dist';

export type Viewport = Pick<PageViewport, 'width' | 'height' | 'convertToPdfPoint' | 'convertToViewportPoint'>;
export type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;
/** Both coordinates are in the *same* client rect (includes desktop/CSS scaling). */
export function pdfPoint(x: number, y: number, page: Box, viewport: Viewport): [number, number] {
  const dx = Math.max(0, Math.min(page.width, x - page.left)), dy = Math.max(0, Math.min(page.height, y - page.top));
  const result = viewport.convertToPdfPoint(dx * viewport.width / page.width, dy * viewport.height / page.height);
  return [result[0]!, result[1]!];
}
export function selectionQuads(rectangles: DOMRect[], page: Box, viewport: Viewport): number[] {
  const quads: number[] = [];
  for (const rectangle of rectangles) {
    const l = Math.max(page.left, rectangle.left), t = Math.max(page.top, rectangle.top);
    const r = Math.min(page.left + page.width, rectangle.right), b = Math.min(page.top + page.height, rectangle.bottom);
    if (r <= l || b <= t) continue;
    for (const [x, y] of [[l, t], [r, t], [l, b], [r, b]] as const) quads.push(...pdfPoint(x, y, page, viewport));
  }
  return quads;
}
export function viewportPoints(points: number[], viewport: Viewport): number[][] {
  const result = [];
  for (let i = 0; i < points.length; i += 2) result.push(viewport.convertToViewportPoint(points[i]!, points[i+1]!));
  return result;
}
export const clampZoom = (percent: number) => Math.min(400, Math.max(25, percent));
