import { decodeSource, type MarkdownDocument } from '@/domains/document-tools/MarkdownDocument';

/** Compare complete host bytes without racing a save, newer draft, external
 * decision, or a second read. This is a refresh, not a write or a CAS. */
export async function compareDocument(document: MarkdownDocument, signal: AbortSignal) {
  signal.throwIfAborted();
  document.host.assertCurrent();
  const before = document.getSnapshot();
  if (before.saving) throw Error('保存中，请稍后重读');
  const bytes = await document.host.readOptional(document.path, signal);
  signal.throwIfAborted();
  document.host.assertCurrent();
  if (document.getSnapshot() !== before) throw Error('文档已变化，请重新对照');
  document.externalChange(bytes === null ? null : decodeSource(bytes));
}
