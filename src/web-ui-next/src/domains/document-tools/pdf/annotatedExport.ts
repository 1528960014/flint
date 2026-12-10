import { PDF_REVIEW_INK, parsePdfReview, type PdfReviewData } from './pdfReview';

/** pdf-lib can neither decrypt existing strings nor encrypt the objects it adds. */
export class PdfReviewEncryptedError extends Error {
  constructor() {
    super('An annotated copy cannot be written into an encrypted PDF.');
    this.name = 'PdfReviewEncryptedError';
  }
}
export interface PdfReviewSource {
  /** Viewing and sidecar notes still work; only annotated copies are unavailable. */
  encrypted: boolean;
  embedded?: { data: PdfReviewData; bytes: Uint8Array };
}
// Our exports are never encrypted. pdf-lib keeps the original /Encrypt entry when it
// saves, so readers would "decrypt" every string it adds into garbage.
async function loadPdf(bytes: Uint8Array) {
  const lib = await import('pdf-lib');
  return { lib, pdf: await lib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }) };
}

/** Write standard editable PDF annotations, including Unicode popup comments and replies. */
export async function exportReviewedPdf(base: Uint8Array, review: PdfReviewData, requireInspectedSource = false): Promise<Uint8Array> {
  const { lib: { PDFName, PDFHexString }, pdf } = await loadPdf(base);
  if (pdf.isEncrypted) throw new PdfReviewEncryptedError();
  // A renamed annotated PDF may not have been opened as a review. Never silently
  // replace embedded threads (or a future-format catalog) with an empty draft.
  const prior = pdf.catalog.get(PDFName.of('OpenBitFunReview'));
  if (prior !== undefined) {
    parsePdfReview(pdf.context.lookup(prior, PDFHexString).decodeText());
    if (requireInspectedSource) throw new Error('Inspect the embedded review before exporting this PDF');
  }
  const pages = pdf.getPages();
  if (review.annotations.some(annotation => annotation.page > pages.length)) {
    throw new Error('Some review pages no longer exist. Reposition or remove those annotations before exporting.');
  }
  const context = pdf.context;
  removeOwnedAnnotations(pdf, PDFName);
  pdf.catalog.set(PDFName.of('OpenBitFunReview'), PDFHexString.fromText(JSON.stringify(review)));
  for (const annotation of review.annotations) {
    const page = pages[annotation.page - 1]!;
    const comments = annotation.comments;
    const first = comments[0];
    const common = {
      Type: 'Annot', P: page.ref, Rect: annotation.rect,
      OpenBitFunReviewId: PDFHexString.fromText(annotation.id),
      C: PDF_REVIEW_INK[annotation.color], F: 4,
      NM: PDFHexString.fromText(annotation.id),
      T: PDFHexString.fromText('OpenBitFun'),
      Contents: PDFHexString.fromText(first?.body || annotation.quote || ''),
      CreationDate: PDFHexString.fromText('D:' + annotation.createdAt.replace(/[-:TZ.]/g, '').slice(0, 14) + 'Z'),
    };
    const dictionary = context.obj(annotation.kind === 'highlight'
      ? { ...common, Subtype: 'Highlight', QuadPoints: annotation.quads ?? [], CA: 0.4 }
      : annotation.kind === 'ink'
        ? { ...common, Subtype: 'Ink', InkList: annotation.strokes ?? [], BS: { W: 2, S: 'S' } }
        : { ...common, Subtype: 'Text', Name: 'Comment', Open: false });
    if (annotation.resolved) dictionary.set(PDFName.of('State'), PDFHexString.fromText('Accepted'));
    const reference = context.register(dictionary);
    page.node.addAnnot(reference);
    for (const comment of comments.slice(1)) {
      page.node.addAnnot(context.register(context.obj({
        ...common, Subtype: 'Text', Name: 'Comment', IRT: reference, RT: 'R',
        NM: PDFHexString.fromText(comment.id), Contents: PDFHexString.fromText(comment.body),
        CreationDate: PDFHexString.fromText('D:' + comment.createdAt.replace(/[-:TZ.]/g, '').slice(0, 14) + 'Z'),
      })));
    }
  }
  return pdf.save({ updateFieldAppearances: false });
}

/** Embedded review state allows a saved PDF to reopen with editable threads. */
export async function readEmbeddedPdfReview(bytes: Uint8Array): Promise<PdfReviewData | undefined> {
  const { lib: { PDFName, PDFHexString }, pdf } = await loadPdf(bytes);
  if (pdf.isEncrypted) return undefined;
  const value = pdf.catalog.get(PDFName.of('OpenBitFunReview'));
  if (value === undefined) return undefined;
  const text = pdf.context.lookup(value, PDFHexString).decodeText();
  return parsePdfReview(text);
}

function removeOwnedAnnotations(pdf: import('pdf-lib').PDFDocument, PDFName: typeof import('pdf-lib').PDFName) {
  for (const page of pdf.getPages()) {
    const existing = page.node.Annots();
    if (!existing) continue;
    for (let index = existing.size() - 1; index >= 0; index--) {
      const entry = pdf.context.lookup(existing.get(index));
      if (entry && 'has' in entry && typeof entry.has === 'function' && entry.has(PDFName.of('OpenBitFunReviewId'))) existing.remove(index);
    }
  }
}
/**
 * Inspect an opened PDF once. An embedded review comes back with our saved appearances
 * removed, so deletes and recoloring are visible immediately during overlay editing.
 */
export async function readPdfReviewSource(bytes: Uint8Array): Promise<PdfReviewSource> {
  const { lib: { PDFName, PDFHexString }, pdf } = await loadPdf(bytes);
  if (pdf.isEncrypted) return { encrypted: true };
  const value = pdf.catalog.get(PDFName.of('OpenBitFunReview'));
  if (value === undefined) return { encrypted: false };
  const data = parsePdfReview(pdf.context.lookup(value, PDFHexString).decodeText());
  removeOwnedAnnotations(pdf, PDFName);
  pdf.catalog.delete(PDFName.of('OpenBitFunReview'));
  return { encrypted: false, embedded: { data, bytes: await pdf.save({ updateFieldAppearances: false }) } };
}
