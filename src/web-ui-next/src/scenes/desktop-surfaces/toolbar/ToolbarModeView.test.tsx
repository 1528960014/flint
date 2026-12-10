import { StrictMode, act, useEffect, useId, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Textarea } from '@/ui/primitives';
import { ToolbarModeController, ToolbarModeView, type ToolbarWindowPort } from './index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function windowPort() {
  let bounds = { x: 48, y: 64, width: 1120, height: 720 };
  return {
    hasInsetTitleBar: false,
    getGeometry: async () => ({ bounds, maximized: false }),
    getWorkArea: async () => ({ x: 0, y: 0, width: 1600, height: 900 }),
    isFullscreen: async () => false,
    isAlwaysOnTop: async () => false,
    setTransientGeometry: vi.fn<ToolbarWindowPort['setTransientGeometry']>(async () => {}),
    setMinSize: vi.fn<ToolbarWindowPort['setMinSize']>(async () => {}),
    setBounds: vi.fn<ToolbarWindowPort['setBounds']>(async next => { bounds = next; }),
    setAlwaysOnTop: vi.fn<ToolbarWindowPort['setAlwaysOnTop']>(async () => {}),
    setSkipTaskbar: vi.fn<ToolbarWindowPort['setSkipTaskbar']>(async () => {}),
    setMaximized: vi.fn<ToolbarWindowPort['setMaximized']>(async () => {}),
    focus: vi.fn(async () => {}),
  } satisfies ToolbarWindowPort;
}

let root: Root | null;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  container.remove();
});

function button(label: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    el => (el.getAttribute('aria-label') ?? el.textContent) === label,
  );
  if (!match) throw new Error('No button: ' + label);
  return match;
}

describe('ToolbarModeView', () => {
  it('keeps one live session and composer (including local draft/selection) through every mode', async () => {
    const port = windowPort();
    const controller = new ToolbarModeController(port);
    const onMount = vi.fn(), onUnmount = vi.fn();
    function Composer() {
      const id = useId();
      const [draft, setDraft] = useState('');
      useEffect(() => { onMount(); return onUnmount; }, []);
      return <Textarea id={id} aria-label="草稿" value={draft} onChange={e => setDraft(e.target.value)} />;
    }
    const render = (title: string) => root!.render(
      <ToolbarModeView controller={controller} sessionTitle={title}
        session={<article>{title}的消息</article>} composer={<Composer />} compactSummary={title + '的最新消息'} />,
    );
    await act(async () => render('会话甲'));
    const input = container.querySelector('textarea')!;
    // Native value setter + input event, so React's controlled value actually changes.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '未发送的草稿');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    input.setSelectionRange(1, 4);
    input.focus();
    const article = container.querySelector('article')!;
    await act(async () => { await controller.enter(); }); // e.g. shell shortcut while editing
    expect(document.activeElement).toBe(input);
    await act(async () => { button('收起对话').click(); });
    const expand = button('展开对话');
    const surface = document.getElementById(expand.getAttribute('aria-controls')!)!;
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(surface.hidden).toBe(true);
    expect(surface.hasAttribute('inert')).toBe(true);
    expect(document.activeElement).toBe(expand);
    expect(container.querySelector('[data-slot="toolbar-mode-summary"]')?.textContent).toBe('会话甲的最新消息');

    // Parent remains authoritative; changing a session title/summary is not a new composer.
    await act(async () => render('甲（已改名）'));
    expect(container.querySelector('article')).toBe(article);
    expect(article.textContent).toBe('甲（已改名）的消息');
    await act(async () => { expand.click(); });
    expect(surface.hidden).toBe(false);
    expect(button('收起对话').getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      const restore = button('还原主窗口');
      restore.focus();
      restore.click();
    });
    expect(controller.getSnapshot().mode).toBe('normal');
    expect(document.activeElement).toBe(input);
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(container.querySelector('textarea')).toBe(input);
    expect(input.value).toBe('未发送的草稿');
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 4]);
    expect(onMount).toHaveBeenCalledOnce();
    expect(onUnmount).not.toHaveBeenCalled();
  });

  it('keeps a reachable retry action on restoration failure and returns focus to the entry', async () => {
    const port = windowPort();
    const controller = new ToolbarModeController(port);
    await act(async () => root!.render(<ToolbarModeView controller={controller} session="会话内容" />));
    const enter = button('进入悬浮工具条');
    await act(async () => { enter.focus(); enter.click(); });
    port.setBounds.mockRejectedValueOnce(new Error('native restore denied'));
    await act(async () => { button('还原主窗口').click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('native restore denied');
    expect(port.setTransientGeometry).not.toHaveBeenCalledWith(false);
    await act(async () => { button('重试还原主窗口').click(); });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(button('进入悬浮工具条'));
    expect(port.setTransientGeometry.mock.calls).toEqual([[true], [false]]);
  });

  it('does not acquire on StrictMode effect replay and releases an in-flight native operation on unmount', async () => {
    const port = windowPort();
    const controller = new ToolbarModeController(port);
    let start!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    port.setSkipTaskbar.mockImplementationOnce(async () => { start(); await gate; });
    await act(async () => root!.render(
      <StrictMode><ToolbarModeView controller={controller} session={<p>同一会话</p>} /></StrictMode>,
    ));
    expect(port.setTransientGeometry).not.toHaveBeenCalled();
    let entering!: Promise<boolean>;
    await act(async () => { entering = controller.enter(); await started; });
    expect(button('进入悬浮工具条').getAttribute('aria-disabled')).toBe('true');
    await act(async () => { root!.unmount(); root = null; });
    expect(port.setTransientGeometry.mock.calls).toEqual([[true]]);
    finish();
    expect(await entering).toBe(false);
    // exit() joins the cleanup already requested by the view.
    expect(await controller.exit()).toBe(true);
    expect(port.setTransientGeometry.mock.calls).toEqual([[true], [false]]);
    expect(port.setBounds).toHaveBeenLastCalledWith({ x: 48, y: 64, width: 1120, height: 720 });
    expect(port.focus).toHaveBeenCalledOnce(); // restoration only, no stale activation focus
  });

  it('explains an unavailable capability without hiding or replacing the normal session', async () => {
    const controller = new ToolbarModeController(null);
    await act(async () => root!.render(<ToolbarModeView controller={controller} session={<p>当前会话仍可用</p>} />));
    const entry = button('进入悬浮工具条');
    expect(entry.disabled).toBe(true);
    expect(document.getElementById(entry.getAttribute('aria-describedby')!)?.textContent).toContain('Electron 主窗口');
    expect(container.querySelector('[data-slot="toolbar-mode-session"]')?.textContent).toBe('当前会话仍可用');
  });
});
