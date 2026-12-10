import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import type { AssistantWorkspace } from './assistantData';
import { PersonaEditor } from './PersonaEditor';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const ws: AssistantWorkspace = {
  id: 'workspace-a', assistantId: 'not-the-workspace-id', name: 'A', rootPath: 'C:\\assistants\\a\\',
};
const onSaved = vi.fn();
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  onSaved.mockClear();
});
async function show(workspace = ws) {
  await act(async () => root.render(<PersonaEditor workspace={workspace} onSaved={onSaved} />));
}
const field = () => host.querySelector('textarea')!;
function button(label: string) {
  const found = Array.from(host.querySelectorAll('button')).find(el => el.textContent?.includes(label));
  if (!found) throw new Error('No button: ' + label);
  return found;
}
async function click(label: string) {
  await act(async () => button(label).click());
}
async function edit(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), text);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

it('reads the three persona tabs; writes exact bytes only on Save and acknowledges only a settled write', async () => {
  const write = deferred<null>();
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValueOnce('original').mockReturnValueOnce(write.promise);
  await show();
  expect(Array.from(host.querySelectorAll('[role="tab"]'), el => el.textContent)).toEqual([
    '身份 · IDENTITY.md', '核心人设 · SOUL.md', '用户画像 · USER.md',
  ]);
  const request = { workspaceId: ws.id, workspacePath: ws.rootPath, filePath: 'C:/assistants/a/IDENTITY.md' };
  expect(rpc).toHaveBeenCalledWith('read_file_content', { request }, { idempotent: true, signal: expect.any(AbortSignal) });
  expect(field().value).toBe('original');
  expect(button('保存').disabled).toBe(true);
  const text = '  # 新名字\n\n';
  await edit(text);
  expect(rpc).toHaveBeenCalledTimes(1);
  await click('保存');
  expect(rpc).toHaveBeenLastCalledWith('write_file_content', { request: { ...request, content: text } }, { idempotent: false });
  expect(button('保存').disabled).toBe(true);
  expect(button('取消').disabled).toBe(true);
  expect(onSaved).not.toHaveBeenCalled();
  await act(async () => write.resolve(null));
  expect(host.querySelector('[role="status"]')?.textContent).toBe('IDENTITY.md已保存');
  expect(onSaved).toHaveBeenCalledTimes(1);
  await edit('another edit');
  await click('取消');
  expect(field().value).toBe(text);
  expect(rpc).toHaveBeenCalledTimes(2);
});

it('keeps separate drafts across tabs, workspace changes and scene remounts; Cancel never writes', async () => {
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValue('on disk');
  const other = { ...ws, rootPath: '/moved' }; // same workspace ID and filename, different root
  const peer = { ...ws, id: 'workspace-b' }; // same path, different workspace ID
  await show();
  await edit('A identity');
  await click('SOUL.md');
  await edit('A soul');
  await show(other);
  expect(field().value).toBe('on disk');
  await edit('moved soul');
  await show(peer);
  expect(field().value).toBe('on disk');
  await click('USER.md');
  expect(rpc).toHaveBeenLastCalledWith('read_file_content', { request: {
    workspaceId: peer.id, workspacePath: peer.rootPath, filePath: 'C:/assistants/a/USER.md',
  } }, expect.anything());
  await act(async () => root.render(null));
  await show();
  expect(field().value).toBe('A identity');
  await click('取消');
  await click('SOUL.md');
  expect(field().value).toBe('A soul');
  await click('取消');
  await show(other);
  expect(field().value).toBe('moved soul');
  await click('取消');
  expect(rpc.mock.calls.every(([method]) => method === 'read_file_content')).toBe(true);
});

it('aborts obsolete reads and ignores late results even after returning to the same target', async () => {
  const first = deferred<string>();
  const second = deferred<string>();
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise).mockResolvedValueOnce('fresh');
  await show();
  const a = rpc.mock.calls[0]![2]!.signal!;
  await click('USER.md');
  const b = rpc.mock.calls[1]![2]!.signal!;
  expect(a.aborted).toBe(true);
  await click('IDENTITY.md');
  expect(b.aborted).toBe(true);
  await edit('keep me');
  await act(async () => { first.resolve('stale'); second.reject(new Error('stale failure')); });
  expect(field().value).toBe('keep me');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await click('取消');
  expect(field().value).toBe('fresh');
});

it('locks only the submitted workspace/file, retains failed writes and retries the original target', async () => {
  const write = deferred<null>();
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValue('old');
  await show();
  await click('SOUL.md');
  await edit(''); // deleting all text is a real edit
  rpc.mockReturnValueOnce(write.promise);
  await click('保存');
  const other = { ...ws, id: 'workspace-c', rootPath: '/remote/c' };
  await show(other);
  await edit('other draft');
  await show();
  expect(field().readOnly).toBe(true);
  expect(button('保存').disabled).toBe(true);
  await show(other);
  await act(async () => write.reject(new Error('permission denied')));
  expect(field().value).toBe('other draft');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(onSaved).not.toHaveBeenCalled();
  await click('取消');
  await show();
  expect(field().value).toBe('');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('permission denied');
  rpc.mockResolvedValueOnce(null);
  await click('保存');
  expect(rpc.mock.calls.filter(([method]) => method === 'write_file_content')).toEqual(Array(2).fill([
    'write_file_content',
    { request: { workspaceId: ws.id, workspacePath: ws.rootPath, filePath: 'C:/assistants/a/SOUL.md', content: '' } },
    { idempotent: false },
  ]));
  expect(onSaved).toHaveBeenCalledTimes(1);
});

it('does not acknowledge an old save in another panel', async () => {
  const write = deferred<null>();
  vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValueOnce('old').mockReturnValueOnce(write.promise)
    .mockResolvedValueOnce('new workspace text');
  await show();
  await edit('old workspace edit');
  await click('保存');
  await show({ ...ws, id: 'workspace-new' });
  await act(async () => write.resolve(null));
  expect(onSaved).not.toHaveBeenCalled();
  expect(field().value).toBe('new workspace text');
  expect(host.querySelector('[role="status"]')?.textContent).not.toContain('已保存');
});

it('fails closed on unavailable workspaces, routing errors and malformed reads; can retry', async () => {
  const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockRejectedValueOnce(new Error('workspace not found'))
    .mockResolvedValueOnce({ content: 'partial', truncated: true }).mockResolvedValueOnce('');
  await show({ ...ws, isAvailable: false });
  expect(rpc).not.toHaveBeenCalled();
  await show();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('workspace not found');
  expect(field()).toBeNull();
  await click('重试');
  expect(field()).toBeNull();
  await click('重试');
  expect(field().value).toBe('');
  expect(button('保存').disabled).toBe(true);
});
