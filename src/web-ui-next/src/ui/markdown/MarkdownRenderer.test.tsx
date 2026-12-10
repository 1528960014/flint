import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownRenderer } from './MarkdownRenderer';
import * as shiki from './adapters/shikiLazy';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('streaming markdown interaction', () => {
  let host: HTMLDivElement, root: Root;
  beforeEach(() => {
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
  const draw = (content: string, streaming = true) => act(() => root.render(<MarkdownRenderer content={content} streaming={streaming} />));

  it('never re-mounts the block while streaming or invokes Shiki on a partial fence', async () => {
    vi.useFakeTimers();
    const highlight = vi.spyOn(shiki, 'highlightCodeToTokens').mockResolvedValue([[{ content: 'tokens' }]]);
    draw('```ts\nconst a');
    const block = host.querySelector('[data-shiki-state]')!, pre = block.querySelector('pre');
    expect(block.getAttribute('data-shiki-state')).toBe('deferred');
    draw('```ts\nconst a = 1;');
    expect(host.querySelector('pre')).toBe(pre);
    expect(pre?.textContent).toBe('const a = 1;');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(highlight).not.toHaveBeenCalled();
    draw('```ts\nconst a = 1;\n```\n\nnext');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(block.getAttribute('data-shiki-state')).toBe('highlighted');
    expect(highlight).toHaveBeenCalledOnce();
    draw('```ts\nconst a = 1;\n```\n\nnext token');
    expect(host.querySelector('pre')).toBe(pre);
    expect(highlight).toHaveBeenCalledOnce();
  });
  it('uses parser positions, not fence indexes, for quoted/list fences, indented blocks and longer markers', () => {
    draw('    plain\n\n> ~~~~ts\n> let n = 0;\n> ~~~~\n\n- item\n\n  ````js\n  body\n  ```');
    expect([...host.querySelectorAll('[data-shiki-state]')].map(n => n.getAttribute('data-shiki-state'))).toEqual(['deferred', 'pending', 'deferred']);
    draw('```js\nconst a = 1;\n    ```');
    expect(host.querySelector('[data-shiki-state]')?.getAttribute('data-shiki-state')).toBe('deferred');
    draw('`inline` and a block\n\n```\n\n```');
    expect(host.querySelectorAll('pre')).toHaveLength(1);
  });
  it('keeps the code height stable through a split closing marker and preserves a literal lookalike', () => {
    draw('~~~txt\nrow');
    const pre = host.querySelector('pre');
    for (const suffix of ['\n~', '\n~~', '\n~~~']) {
      draw('~~~txt\nrow' + suffix);
      expect(host.querySelector('pre')).toBe(pre);
      expect(pre?.textContent).toBe('row');
    }
    draw('~~~txt\nrow\n~~\n');
    expect(pre?.textContent).toBe('row\n~~'); // finished short marker is literal source
    draw('~~~txt\nrow\n~~literal');
    expect(pre?.textContent).toBe('row\n~~literal');
    draw('~~~txt\nrow\n~~', false);
    expect(pre?.textContent).toBe('row\n~~');
  });
  it('copies only source bytes, reports denied permission, and keeps the language label', async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    draw('```custom+lang\nconst x = "<&>";  \n```', false);
    const button = host.querySelector('button')!;
    expect(host.textContent).toContain('custom+lang');
    await act(async () => { button.click(); });
    expect(writeText).toHaveBeenCalledWith('const x = "<&>";  ');
    expect(button.textContent).toBe('复制失败');
    await act(async () => { button.click(); });
    expect(button.textContent).toBe('已复制');
  });
  it('retains the table/header through a partial delimiter and incomplete rows', () => {
    draw('路线说明\n\n| 地点 | 时间 |');
    const table = host.querySelector('table')!, header = table.querySelector('th');
    for (const tail of ['\n|:', '\n|:--|--', '\n|:--|---:|\n|东门', '\n|:--|---:|\n|东门|午后|']) {
      draw('路线说明\n\n| 地点 | 时间 |' + tail);
      expect(host.querySelector('table')).toBe(table);
      expect(table.querySelector('th')).toBe(header);
    }
    expect(table.querySelectorAll('td')).toHaveLength(2);
  });
  it('does not parse an already sealed fence on later prose commits', () => {
    const renderFence = vi.fn(() => null);
    const show = (source: string) => act(() => root.render(<MarkdownRenderer content={source} streaming renderFence={renderFence} />));
    const prefix = '~~~custom\none\n~~~\n\n';
    show(prefix + '第一段');
    const pre = host.querySelector('pre');
    renderFence.mockClear();
    show(prefix + '第一段继续\n\n第二段');
    expect(renderFence).not.toHaveBeenCalled();
    expect(host.querySelector('pre')).toBe(pre);
  });
  it('expands in place but copies full source even when the long block is folded', async () => {
    const source = Array.from({length:42}, (_,i) => 'line ' + i).join('\n');
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    draw('~~~plain\n' + source + '\n~~~', false);
    const pre = host.querySelector('pre')!;
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(pre.textContent!.split('\n')).toHaveLength(16);
    expect(toggle.getAttribute('aria-controls')).toBe(pre.id);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-copy-result]')!.click());
    expect(writeText).toHaveBeenCalledWith(source);
    act(() => toggle.click());
    expect(host.querySelector('pre')).toBe(pre);
    expect(pre.textContent).toBe(source);
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });
  it('keeps GFM grid semantics and horizontal scrolling inside the message', () => {
    draw('| Name | Long value |\n|---|---|\n| Key | ' + 'column'.repeat(100) + ' |', false);
    const region = host.querySelector('[role="region"]')!;
    expect(region.classList.contains('overflow-x-auto')).toBe(true);
    expect(region.getAttribute('tabindex')).toBe('0');
    expect(region.querySelectorAll('th')).toHaveLength(2);
    expect(region.querySelectorAll('td')).toHaveLength(2);
  });
});
