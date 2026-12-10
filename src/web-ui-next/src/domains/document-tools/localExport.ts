import { annotatedPdfPath } from './pdf/pdfReview';
import type { PdfReviewSession } from './pdf/PdfReviewSession';
/** Explicit controller destination. Never try this as a workspace-write fallback. */
export async function exportReviewToDevice(session:PdfReviewSession, base:Uint8Array, isCurrent:()=>boolean) {
  const bytes=await session.exportPdf(base);
  const {saveLocalPdf}=await import('@/daemon-sdk/domains/document-tools/localExport');
  session.host.assertCurrent();
  return isCurrent() && saveLocalPdf(annotatedPdfPath(session.path),bytes);
}
