import { Fragment } from 'react';

/** Pure presentation. Only mark actual spans of the displayed string. Never
 * parse a snippet as markup or use the query as executable regexp syntax. */
export function literalMatch(query: string): RegExp | null {
  const term = query.trim();
  if (!term) return null;
  return new RegExp('(' + term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'iu');
}

export function MatchText({ text, pattern }: { text: string; pattern: RegExp | null }) {
  if (!pattern || !pattern.test(text)) return <>{text}</>;
  return <>{text.split(pattern).map((part, i) => i % 2 ?
    <mark key={i} className="rounded-sm bg-[var(--flint-match-ground)] font-semibold text-[var(--flint-match-ink)] underline decoration-current underline-offset-2">{part}</mark> :
    <Fragment key={i}>{part}</Fragment>)}</>;
}
