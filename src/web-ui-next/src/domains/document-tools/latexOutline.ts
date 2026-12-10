export interface LatexHeading { title: string; line: number; level: number }
export function latexVisibleLine(line: string): string {
  for (let index = 0; index < line.length; index++) {
    if (line[index] !== '%') continue;
    let escapes = 0;
    for (let before = index - 1; before >= 0 && line[before] === '\\'; before--) escapes++;
    if (escapes % 2 === 0) return line.slice(0, index);
  }
  return line;
}
export function latexOutline(source: string): LatexHeading[] {
  const levels = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph'];
  return source.split('\n').flatMap((raw, index) => {
    const line = latexVisibleLine(raw);
    const match = /\\(part|chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]]*\])?\{/.exec(line);
    if (!match) return [];
    const start = match.index + match[0].length;
    let depth = 1, end = start;
    for (; end < line.length; end++) {
      if (line[end] === '\\') { end++; continue; }
      if (line[end] === '{') depth++;
      if (line[end] === '}' && --depth === 0) break;
    }
    return depth === 0 ? [{ line: index + 1, level: levels.indexOf(match[1]!),
      title: line.slice(start, end).replace(/\\[a-zA-Z]+\{([^{}]*)\}/g, '$1') }] : [];
  });
}
