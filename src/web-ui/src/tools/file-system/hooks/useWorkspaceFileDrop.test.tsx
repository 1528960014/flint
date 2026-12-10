// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DesktopFileDropPayload } from '@/infrastructure/desktop-host/types';
import { uploadLocalPathsToWorkspaceDirectory } from '../services/workspaceFileTransfer';
import { useLocalFileDrop } from '@/infrastructure/files/useLocalFileDrop';
import { useWorkspaceFileDrop } from './useWorkspaceFileDrop';

type Listener = (payload: DesktopFileDropPayload) => void;
const listeners = new Set<Listener>();
const getScaleFactor = vi.fn(async () => 1.5);
function subscribe(receive: Listener) {
  listeners.add(receive);
  return () => listeners.delete(receive);
}
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    window: { scaleFactor: getScaleFactor },
    onDragDropEvent: (receive: (event: { payload: DesktopFileDropPayload }) => void) =>
      subscribe(payload => receive({ payload })),
  }),
}));
vi.mock('../services/workspaceFileTransfer', async importOriginal => ({
  ...await importOriginal<typeof import('../services/workspaceFileTransfer')>(),
  uploadLocalPathsToWorkspaceDirectory: vi.fn(),
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const hover = vi.fn();
const attach = vi.fn();
const noop = () => {};
const upload = vi.mocked(uploadLocalPathsToWorkspaceDirectory);
const hit = vi.fn<(x: number, y: number) => Element | null>();
const originalHitTest = document.elementFromPoint;
let container: HTMLElement;
let root: Root;
function Chat({ children }: React.PropsWithChildren) {
  const ref = useRef<HTMLDivElement>(null);
  useLocalFileDrop({ targetRef: ref, onDropPaths: attach });
  return <div ref={ref} data-chat>{children}</div>;
}
function Panel({ path, enabled, nodeKey, children }: React.PropsWithChildren<{
  path: string; enabled?: boolean; nodeKey?: number;
}>) {
  const ref = useRef<HTMLDivElement>(null);
  useWorkspaceFileDrop({
    panelRef: ref, workspacePath: path, workspace: null, enabled,
    onDragOver: hover, onProgress: noop, onComplete: noop, onError: noop,
  });
  return <div key={nodeKey} ref={ref} data-panel={path}>{children}</div>;
}

async function mount(panels: React.ReactNode, count = 1) {
  await act(async () => root.render(panels));
  await vi.waitFor(() => expect(listeners.size).toBe(count));
  for (const panel of container.querySelectorAll<HTMLElement>('[data-panel], [data-chat]')) {
    // All panel rectangles overlap; rectangles alone cannot pick a recipient.
    panel.getBoundingClientRect = () => new DOMRect(0, 0, 200, 200);
  }
}
async function emit(payload: DesktopFileDropPayload) {
  await Promise.all([...listeners].map(receive => receive(payload)));
}
const position = { x: 150, y: 90 };
const paths = ['/local/report.txt'];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('__TAURI__', {});
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  document.elementFromPoint = hit;
  upload.mockResolvedValue({ successCount: 1, directoryCount: 0, failedFiles: [] });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.elementFromPoint = originalHitTest;
  vi.unstubAllGlobals();
});

it('uploads once to the frontmost panel at the scaled release point, not the hover or raw point', async () => {
  await mount(<>
    <Panel path="/behind"><div id="behind-row" data-file-path="/behind/old" data-is-directory="true" /></Panel>
    <Panel path="/outer"><Panel path="/front">
      <div data-file-path="/front/sub/report.txt"><span id="release" /></div>
    </Panel></Panel>
  </>, 3);
  const behind = container.querySelector('#behind-row');
  const front = container.querySelector('#release');
  hit.mockImplementation((x, y) => x === 100 && y === 60 ? front : behind);

  await emit({ type: 'enter', paths, position });
  await emit({ type: 'over', position: { x: 120, y: 45 } });
  hit.mockClear();
  await emit({ type: 'drop', paths: [], position });

  expect(upload.mock.calls.map(([files, directory]) => [files, directory])).toEqual([[paths, '/front/sub']]);
  expect(hit).toHaveBeenCalledWith(100, 60);
  expect(hit.mock.calls.every(([x, y]) => x === 100 && y === 60)).toBe(true);
});

it.each(['covered', 'inert', 'outside'])('rejects a %s release even after a valid hover', async kind => {
  await mount(<section><Panel path="/work"><span id="row" /></Panel></section>);
  const row = container.querySelector('#row')!;
  hit.mockReturnValue(row);
  await emit({ type: 'over', position });
  expect(hover).toHaveBeenLastCalledWith(true);

  if (kind === 'inert') row.closest('section')!.setAttribute('inert', '');
  if (kind === 'covered') hit.mockReturnValue(document.body);
  if (kind === 'outside') hit.mockReturnValue(null);
  await emit({ type: 'drop', paths, position });
  expect(upload).not.toHaveBeenCalled();
  expect(hover).toHaveBeenLastCalledWith(false);
});

it('deduplicates by the release directory and falls back to root only inside the panel', async () => {
  await mount(<Panel path="/work"><div id="folder" data-file-path="/work/folder" data-is-directory="true" /></Panel>);
  hit.mockReturnValue(container.querySelector('#folder'));
  await emit({ type: 'over', position });
  hit.mockReturnValue(container.querySelector('[data-panel]'));
  await emit({ type: 'drop', paths, position });
  hit.mockReturnValue(container.querySelector('#folder'));
  await emit({ type: 'drop', paths, position });
  await emit({ type: 'drop', paths, position });
  expect(upload.mock.calls.map(([, directory]) => directory)).toEqual(['/work', '/work/folder']);
});

it('leave discards enter paths and an outstanding hover hit-test', async () => {
  await mount(<Panel path="/work" />);
  hit.mockReturnValue(container.querySelector('[data-panel]'));
  await emit({ type: 'enter', paths, position });
  let resolveScale!: (scale: number) => void;
  getScaleFactor.mockReturnValueOnce(new Promise(resolve => { resolveScale = resolve; }));
  const over = emit({ type: 'over', position });
  await emit({ type: 'leave' });
  resolveScale(1.5);
  await over;
  expect(hover).toHaveBeenLastCalledWith(false);
  await emit({ type: 'drop', paths: [], position });
  expect(upload).not.toHaveBeenCalled();
});

it('routes an Electron release synchronously to only the frontmost tree or nearest nested chat', async () => {
  vi.stubGlobal('__FLINT_DESKTOP_HOST__', {
    host: 'electron', transport: { invoke: vi.fn(), listen: vi.fn() },
    window: { onDragDropEvent: subscribe },
  });
  await mount(<>
    <Panel path="/outer"><Chat>
      <Panel path="/inner"><span id="inner" /></Panel><span id="composer" />
    </Chat></Panel>
    <Panel path="/front"><span id="front" /></Panel>
  </>, 4);
  const clientPosition = { x: 20, y: 20 };
  const drop = (selector: string) => {
    const release = container.querySelector(selector);
    hit.mockImplementation((x, y) => x === 20 && y === 20 ? release : document.body);
    return emit({ type: 'drop', paths, position, clientPosition });
  };
  const front = drop('#front');
  expect(upload).toHaveBeenCalledTimes(1);
  await front;
  await drop('#inner');
  expect(attach).not.toHaveBeenCalled();
  const chat = drop('#composer');
  expect(attach).toHaveBeenCalledExactlyOnceWith(paths);
  await chat;
  expect(upload.mock.calls.map(([, directory]) => directory)).toEqual(['/front', '/inner']);
});

it('follows a replaced panel ref without carrying enter paths, and relinquishes ownership on disable', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
  const render = (nodeKey: number, enabled = true) =>
    <Chat><Panel path="/work" nodeKey={nodeKey} enabled={enabled}><span id="row" /></Panel></Chat>;
  await mount(render(1), 2);
  hit.mockImplementation(() => container.querySelector('#row'));
  await emit({ type: 'enter', paths, position });
  const oldRow = container.querySelector('#row');
  await mount(render(2), 2);
  expect(container.querySelector('#row')).not.toBe(oldRow);
  await emit({ type: 'drop', paths: [], position });
  expect(upload).not.toHaveBeenCalled();
  expect(attach).not.toHaveBeenCalled();
  await emit({ type: 'drop', paths, position });
  expect(upload).toHaveBeenCalledTimes(1);
  await emit({ type: 'over', position });
  expect(hover).toHaveBeenLastCalledWith(true);
  await mount(render(2, false));
  expect(hover).toHaveBeenLastCalledWith(false);
  await emit({ type: 'drop', paths, position });
  expect(attach).toHaveBeenCalledExactlyOnceWith(paths);
  expect(upload).toHaveBeenCalledTimes(1);
});
