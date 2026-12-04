/**
 * Markdown-lite for item descriptions and comments: paragraphs, `- ` bullets,
 * fenced code, inline code, and bold. Deliberately not a full Markdown engine:
 * item prose is short, untrusted, and must never inject HTML.
 */

import { Fragment, type ReactNode } from 'react';

type InlineToken = { kind: 'text' | 'code' | 'bold'; value: string };

const INLINE_PATTERN = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;

function inlineTokens(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let cursor = 0;
  for (const match of text.matchAll(INLINE_PATTERN)) {
    const index = match.index ?? 0;
    if (index > cursor) tokens.push({ kind: 'text', value: text.slice(cursor, index) });
    const raw = match[0];
    tokens.push(
      raw.startsWith('`')
        ? { kind: 'code', value: raw.slice(1, -1) }
        : { kind: 'bold', value: raw.slice(2, -2) },
    );
    cursor = index + raw.length;
  }
  if (cursor < text.length) tokens.push({ kind: 'text', value: text.slice(cursor) });
  return tokens;
}

function Inline({ text }: { text: string }) {
  return (
    <>
      {inlineTokens(text).map((token, index) => {
        if (token.kind === 'code') return <code key={index}>{token.value}</code>;
        if (token.kind === 'bold') return <strong key={index}>{token.value}</strong>;
        return <Fragment key={index}>{token.value}</Fragment>;
      })}
    </>
  );
}

/** Render one block; callers pass contiguous paragraphs, lists, or code. */
export function ItemRichText({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let paragraph: string[] = [];
  let bullets: string[] = [];
  let code: { lines: string[]; lang: string | null } | null = null;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push(<p key={`p-${blocks.length}`}><Inline text={paragraph.join(' ')} /></p>);
    paragraph = [];
  };
  const flushBullets = () => {
    if (bullets.length === 0) return;
    blocks.push(
      <ul key={`ul-${blocks.length}`} className="flint-items-panel__rich-list" data-openbitfun-component="items-panel" data-openbitfun-part="richTextList">
        {bullets.map((line, index) => <li key={index}><Inline text={line} /></li>)}
      </ul>,
    );
    bullets = [];
  };

  for (const line of lines) {
    if (code) {
      if (line.trim().startsWith('```')) {
        blocks.push(
          <pre key={`code-${blocks.length}`} className="flint-items-panel__rich-code" data-lang={code.lang ?? undefined} data-openbitfun-component="items-panel" data-openbitfun-part="richTextCode">
            <code>{code.lines.join('\n')}</code>
          </pre>,
        );
        code = null;
      } else {
        code.lines.push(line);
      }
      continue;
    }
    if (line.trim().startsWith('```')) {
      flushParagraph();
      flushBullets();
      code = { lines: [], lang: line.trim().slice(3).trim() || null };
      continue;
    }
    if (line.trimStart().startsWith('- ')) {
      flushParagraph();
      bullets.push(line.trimStart().slice(2));
      continue;
    }
    if (line.trim() === '') {
      flushParagraph();
      flushBullets();
      continue;
    }
    flushBullets();
    paragraph.push(line.trim());
  }
  flushParagraph();
  flushBullets();
  if (code) {
    blocks.push(
      <pre key={`code-${blocks.length}`} className="flint-items-panel__rich-code" data-lang={code.lang ?? undefined} data-openbitfun-component="items-panel" data-openbitfun-part="richTextCode">
        <code>{code.lines.join('\n')}</code>
      </pre>,
    );
  }

  if (blocks.length === 0) return null;
  return (
    <div className="flint-items-panel__rich" data-openbitfun-component="items-panel" data-openbitfun-part="richText">
      {blocks}
    </div>
  );
}
