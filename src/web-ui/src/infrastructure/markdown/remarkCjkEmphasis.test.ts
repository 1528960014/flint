import { describe, expect, it } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Root, RootContent, PhrasingContent } from 'mdast';
import { remarkCjkEmphasis } from './remarkCjkEmphasis';

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkCjkEmphasis);

function parse(markdown: string): Root {
  return processor.runSync(processor.parse(markdown)) as Root;
}

/** Flatten the inline tree of the first block into a simple token list. */
function inlineTokens(tree: Root): Array<{ type: string; value: string }> {
  const tokens: Array<{ type: string; value: string }> = [];
  const walk = (node: PhrasingContent) => {
    if (node.type === 'text') tokens.push({ type: 'text', value: node.value });
    else if (node.type === 'strong' || node.type === 'emphasis') {
      tokens.push({ type: node.type, value: node.children.map(child => child.value ?? '').join('') });
    } else if (node.type === 'inlineCode') tokens.push({ type: 'code', value: node.value });
    else if ('children' in node) node.children.forEach(child => walk(child as PhrasingContent));
  };
  const first: RootContent | undefined = tree.children[0];
  if (first && 'children' in first) first.children.forEach(child => walk(child as PhrasingContent));
  return tokens;
}

describe('remarkCjkEmphasis', () => {
  it('recovers bold that closes after sentence-final punctuation', () => {
    expect(inlineTokens(parse('**这是重点。**后面还有字'))).toEqual([
      { type: 'strong', value: '这是重点。' },
      { type: 'text', value: '后面还有字' },
    ]);
  });

  it('recovers italic that closes after full-width punctuation', () => {
    expect(inlineTokens(parse('答案*仍然正确，*继续说明'))).toEqual([
      { type: 'text', value: '答案' },
      { type: 'emphasis', value: '仍然正确，' },
      { type: 'text', value: '继续说明' },
    ]);
  });

  it('keeps surrounding prose and handles full-width brackets', () => {
    expect(inlineTokens(parse('前提：**提示（重要）**结尾'))).toEqual([
      { type: 'text', value: '前提：' },
      { type: 'strong', value: '提示（重要）' },
      { type: 'text', value: '结尾' },
    ]);
  });

  it('handles both emphasis forms in one run of prose', () => {
    expect(inlineTokens(parse('**先加粗。**然后*再斜体！*结束'))).toEqual([
      { type: 'strong', value: '先加粗。' },
      { type: 'text', value: '然后' },
      { type: 'emphasis', value: '再斜体！' },
      { type: 'text', value: '结束' },
    ]);
  });

  it('recovers bold that closes before an ASCII path', () => {
    expect(inlineTokens(parse('**工作区定位：**C:/Workspaces/示例项目'))).toEqual([
      { type: 'strong', value: '工作区定位：' },
      { type: 'text', value: 'C:/Workspaces/示例项目' },
    ]);
  });

  it('recovers bold that closes before an enclosed numeral', () => {
    expect(inlineTokens(parse('**优先体验建议（3 条）：**① 点卡片右上'))).toEqual([
      { type: 'strong', value: '优先体验建议（3 条）：' },
      { type: 'text', value: '① 点卡片右上' },
    ]);
  });

  it('recovers a single punctuation bold run between CJK brackets', () => {
    expect(inlineTokens(parse('（含书名号、顿号**、**括号）'))).toEqual([
      { type: 'text', value: '（含书名号、顿号' },
      { type: 'strong', value: '、' },
      { type: 'text', value: '括号）' },
    ]);
  });

  it('recovers the reported corner and quote bold leaks', () => {
    expect(inlineTokens(parse('**「核心结论」：**架构'))).toEqual([
      { type: 'strong', value: '「核心结论」：' },
      { type: 'text', value: '架构' },
    ]);
    expect(inlineTokens(parse('**“零星号泄露测试”**验证'))).toEqual([
      { type: 'strong', value: '“零星号泄露测试”' },
      { type: 'text', value: '验证' },
    ]);
  });

  it('leaves code spans and fenced code untouched', () => {
    expect(inlineTokens(parse('示例 `**代码。**后` 结束'))).toEqual([
      { type: 'text', value: '示例 ' },
      { type: 'code', value: '**代码。**后' },
      { type: 'text', value: ' 结束' },
    ]);

    const fenced = parse('```\n**代码。**后\n```').children[0];
    expect(fenced).toMatchObject({ type: 'code', value: '**代码。**后' });
  });

  it('does not touch emphasis the parser already accepted', () => {
    expect(inlineTokens(parse('**重点。** 后'))).toEqual([
      { type: 'strong', value: '重点。' },
      { type: 'text', value: ' 后' },
    ]);
  });

  it('leaves an unmatched opening delimiter alone', () => {
    expect(inlineTokens(parse('**只有开头没有结尾'))).toEqual([
      { type: 'text', value: '**只有开头没有结尾' },
    ]);
  });

  it('does not create emphasis across a line break', () => {
    expect(inlineTokens(parse('**第一行。\n**后'))).toEqual([
      { type: 'text', value: '**第一行。\n**后' },
    ]);
  });
});
