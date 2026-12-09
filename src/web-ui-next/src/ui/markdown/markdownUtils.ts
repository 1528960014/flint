const FILE_LINK_RE =
  /^(?:file:\/\/)?((?:[a-zA-Z]:[\\/]|\/|\.\.?\/)?[^\s:#?]+\.[a-zA-Z0-9_-]{1,12})(?:#L(\d+)|:(\d+))?$/;
const EXTERNAL_PROTO_RE = /^(?:https?|mailto|tel):/i;

export function parseLocalFileLink(href?: string): { path: string; line?: number } | null {
  if (!href || EXTERNAL_PROTO_RE.test(href)) return null;
  const trimmed = href.trim();
  const match = FILE_LINK_RE.exec(trimmed);
  if (!match) return null;
  const rawPath = match[1];
  if (!rawPath) return null;
  const rawLine = match[2] ?? match[3];
  const parsedLine = rawLine ? Number.parseInt(rawLine, 10) : undefined;
  return {
    path: rawPath.replace(/^\/([a-zA-Z]:\/)/, '$1'),
    line: Number.isFinite(parsedLine) ? parsedLine : undefined,
  };
}
