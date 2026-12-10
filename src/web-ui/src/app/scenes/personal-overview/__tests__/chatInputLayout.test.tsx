// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useChatInputLayoutFrame } from '@/flow_chat/components/ChatInput';

// Import the production hook, but don't bootstrap the transcript event and
// message services (or their host connection) in this DOM-only fixture.
vi.mock('@/flow_chat/services/FlowChatManager', () => ({ flowChatManager: {} }));

type Measurements = Parameters<typeof useChatInputLayoutFrame>[2];

function Fixture(props: Measurements) {
  const editor = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const widthChanged = useChatInputLayoutFrame(editor, container, props);
  return <div className="openbitfun-chat-input-drop-zone"><div ref={container}>
    <div ref={editor} contentEditable role="textbox" />
    <button onClick={widthChanged}>Resize</button>
  </div></div>;
}

let host: HTMLDivElement;
let root: Root;
let frames: Map<number, FrameRequestCallback>;
let notifyHeight: () => void;
const refreshWidth = vi.fn<Measurements['refreshWidth']>();
const reportHeight = vi.fn<Measurements['reportHeight']>();

function render(measureEditor: Measurements['measureEditor']) {
  act(() => root.render(<React.StrictMode>
    <Fixture {...{ measureEditor, refreshWidth, reportHeight }} />
  </React.StrictMode>));
}

function paint() {
  const batch = [...frames.values()];
  frames.clear();
  act(() => batch.forEach(callback => callback(16)));
}

const editor = () => host.querySelector<HTMLElement>('[role="textbox"]')!;
const invalidateWidth = () => host.querySelector('button')!.click();

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  frames = new Map();
  let nextId = 0;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
    const id = nextId++;
    frames.set(id, callback);
    return id;
  }));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { notifyHeight = callback; }
    observe() {}
    disconnect() {}
  });
  refreshWidth.mockReset().mockReturnValue(false);
  reportHeight.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('merges committed value/attachment changes, editor mutations and resize into one frame using the latest inputs', async () => {
  const oldMeasure = vi.fn();
  render(oldMeasure);
  paint();
  oldMeasure.mockClear();
  vi.mocked(requestAnimationFrame).mockClear();

  const reads: string[] = [];
  refreshWidth.mockImplementation(() => { reads.push('width'); return true; });
  const measure = vi.fn(() => { reads.push(editor().textContent!); });
  render(measure);
  editor().replaceChildren(document.createTextNode('typing'));
  await Promise.resolve(); // first observer delivery
  editor().replaceChildren(document.createTextNode('committed'));
  await Promise.resolve(); // second delivery before the same paint
  invalidateWidth();
  invalidateWidth();
  notifyHeight();

  expect(reads).toEqual([]);
  expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
  paint();
  expect(reads).toEqual(['width', 'committed']);
  expect(measure).toHaveBeenCalledExactlyOnceWith(false);
  expect(oldMeasure).not.toHaveBeenCalled();
  expect(frames.size).toBe(0);
});

it('handles value-only and DOM-only edits, including composition and a residual line break', async () => {
  render(vi.fn());
  paint();
  const snapshots: string[] = [];
  render(() => { snapshots.push(editor().innerHTML); });
  paint(); // no DOM or resize notification
  editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  const composition = document.createTextNode('中');
  editor().append(composition);
  await Promise.resolve();
  paint(); // no new controlled value
  composition.data = '中文'; // update an existing text node, no childList mutation
  await Promise.resolve();
  paint();
  editor().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  editor().replaceChildren(document.createElement('br'));
  await Promise.resolve();
  paint();
  expect(snapshots).toEqual(['', '中', '中文', '<br>']);
});

it('keeps compact collapse confirmation on the next frame and shares it with fresh content work', async () => {
  const firstSample = vi.fn(() => true);
  render(firstSample);
  paint();
  expect(firstSample).toHaveBeenCalledExactlyOnceWith(false);
  expect(frames.size).toBe(1);

  const latestSample = vi.fn(() => false);
  render(latestSample);
  editor().append(document.createElement('br'));
  await Promise.resolve();
  invalidateWidth();
  paint();
  expect(latestSample).toHaveBeenCalledExactlyOnceWith(true);
  expect(frames.size).toBe(0);
});

it('publishes the latest drop-zone height without remeasuring text for height-only or unchanged-width delivery', () => {
  const measure = vi.fn();
  render(measure);
  const height = vi.fn(() => 48);
  Object.defineProperty(host.firstElementChild!, 'offsetHeight', { get: height });
  paint();
  expect(reportHeight).toHaveBeenCalledExactlyOnceWith(48);
  measure.mockClear();
  height.mockClear();

  notifyHeight();
  notifyHeight();
  invalidateWidth();
  height.mockReturnValue(72);
  expect(height).not.toHaveBeenCalled();
  paint();
  expect(height).toHaveBeenCalledTimes(1);
  expect(reportHeight.mock.calls).toEqual([[48], [72]]);
  notifyHeight();
  paint();
  expect(reportHeight).toHaveBeenCalledTimes(2);
  expect(measure).not.toHaveBeenCalled();
});

it('cancels pending confirmation and ignores detached observer delivery after unmount', async () => {
  const measure = vi.fn(() => true);
  render(measure);
  paint();
  const detachedEditor = editor();
  expect(frames.size).toBe(1);
  act(() => root.render(null));
  detachedEditor.append(document.createTextNode('late'));
  await Promise.resolve();
  notifyHeight();
  expect(frames.size).toBe(0);
  expect(measure).toHaveBeenCalledTimes(1);
});
