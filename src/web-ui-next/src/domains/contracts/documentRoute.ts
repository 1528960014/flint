export type DocumentKind = 'pdf' | 'image' | 'plan' | 'markdown' | 'latex' | 'html' | 'code';

export function documentKind(path: string, mime?: string): DocumentKind {
  const name = path.toLowerCase(), type = mime?.split(';')[0]?.trim().toLowerCase();
  if (type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (type?.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/.test(name)) return 'image';
  if (name.endsWith('.plan.md')) return 'plan';
  if (type === 'text/markdown' || /\.(md|markdown|mdown)$/.test(name)) return 'markdown';
  if (type === 'application/x-latex' || name.endsWith('.tex')) return 'latex';
  if (type === 'text/html' || /\.html?$/.test(name)) return 'html';
  return 'code';
}
export const binaryDocument = (kind: DocumentKind) => kind === 'pdf' || kind === 'image';
