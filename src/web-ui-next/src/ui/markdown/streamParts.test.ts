import { describe, expect, it } from 'vitest';
import { partitionMarkdown, stableTablePreview } from './streamParts';

describe('incremental GFM boundaries', () => {
  it('retains committed objects while extending the tail; corrections replace rather than append', () => {
    const view = partitionMarkdown('第一段\n\n第二');
    const next = partitionMarkdown(view.content + '段', view);
    expect(next.parts[0]).toBe(view.parts[0]);
    expect(next.parts[1]?.source).toBe('第二段');
    expect(partitionMarkdown('已编辑', next).parts).toEqual([{start:0, source:'已编辑'}]);
  });
  it('does not bisect lists, multiline HTML or document-scoped link/footnote definitions', () => {
    for (const text of ['- 第一项\n\n  仍在列表\n\n- 第二项', '<!-- text\n\nmore -->',
      '见 [文档][a]\n\n另一段\n\n[a]: file.txt', '脚注[^x]\n\n[^x]: 详情']) {
      expect(partitionMarkdown(text).parts).toHaveLength(1);
    }
  });
  it('keeps CRLF and embedded blank lines in the code value; does not close a longer fence early', () => {
    const prefix = '开始\r\n\r\n~~~~ts\r\none\r\n\r\n~~~\r\n';
    const interim = partitionMarkdown(prefix);
    expect(interim.parts.at(-1)?.fence).toEqual({language:'ts',code:'one\n\n~~~',fenceClosed:false});
    const done = partitionMarkdown(prefix + '~~~~\r\n结尾', interim);
    expect(done.parts[1]?.fence).toMatchObject({code:'one\n\n~~~',fenceClosed:true});
    expect(done.parts[2]?.source).toBe('结尾');
  });
  it('does not manufacture a table from a fenced sample or an ordinary second line', () => {
    for (const s of ['~~~js\na|b','| x | y |\nnot a delimiter','    x|y\n--|']) expect(stableTablePreview(s)).toBe(s);
  });
});
