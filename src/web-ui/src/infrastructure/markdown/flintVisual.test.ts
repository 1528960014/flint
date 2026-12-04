import { describe, expect, it } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Code, Root } from 'mdast';
import {
  FLINT_VISUAL_LANGUAGE,
  FLINT_VISUAL_SOURCE_ATTRIBUTE,
  FLINT_VISUAL_TITLE_ATTRIBUTE,
  remarkFlintVisual,
} from './flintVisual';

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkFlintVisual);

function parse(markdown: string): Root {
  return processor.runSync(processor.parse(markdown)) as Root;
}

function visualFence(markdown: string): Code {
  const node = parse(markdown).children.find(child => child.type === 'code');
  if (!node) throw new Error('expected a code node');
  return node as Code;
}

describe('remarkFlintVisual', () => {
  it('turns a flint-visual fence into a titled visual node', () => {
    const node = visualFence('```flint-visual title="架构对比"\n<section>hi</section>\n```');
    expect(node.lang).toBe(FLINT_VISUAL_LANGUAGE);
    expect(node.value).toBe('<section>hi</section>');
    expect(node.data?.hProperties).toMatchObject({ [FLINT_VISUAL_TITLE_ATTRIBUTE]: '架构对比' });
  });

  it('accepts an html fence carrying the marker and records its source language', () => {
    const node = visualFence('```html\n<!-- flint-visual -->\n<div>chart</div>\n```');
    expect(node.lang).toBe(FLINT_VISUAL_LANGUAGE);
    expect(node.value).toBe('<div>chart</div>');
    expect(node.data?.hProperties).toMatchObject({ [FLINT_VISUAL_SOURCE_ATTRIBUTE]: 'html' });
  });

  it('pairs a directive line with the following svg fence', () => {
    const tree = parse('::flint-visual{title="流程"}\n```svg\n<svg></svg>\n```');
    expect(tree.children).toHaveLength(1);
    const node = tree.children[0] as Code;
    expect(node.lang).toBe(FLINT_VISUAL_LANGUAGE);
    expect(node.value).toBe('<svg></svg>');
    expect(node.data?.hProperties).toMatchObject({
      [FLINT_VISUAL_TITLE_ATTRIBUTE]: '流程',
      [FLINT_VISUAL_SOURCE_ATTRIBUTE]: 'svg',
    });
  });

  it('leaves ordinary html fences as code', () => {
    const node = visualFence('```html\n<div>source</div>\n```');
    expect(node.lang).toBe('html');
    expect(node.data?.hProperties).toBeUndefined();
  });

  it('leaves a directive without a following visual fence alone', () => {
    const tree = parse('::flint-visual{title="nothing"}\n\ntext');
    expect(tree.children.map(child => child.type)).toEqual(['paragraph', 'paragraph']);
  });

  it('ignores a marker that is not at the start of the fence', () => {
    const node = visualFence('```html\n<div>x</div>\n<!-- flint-visual -->\n```');
    expect(node.lang).toBe('html');
  });
});
