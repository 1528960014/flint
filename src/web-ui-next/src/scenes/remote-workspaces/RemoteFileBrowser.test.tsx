import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteFileBrowser } from './RemoteFileBrowser';
import type { RemoteFileBrowserProps, RemoteFileEntry, RemoteFileTransferPort } from './RemoteFileBrowserProps';

const defaults: RemoteFileBrowserProps = {
  connectionId: 'ssh-a', workspaceId: 'work-a', scopeKey: 'generation-1',
  rootPath: '/project', connected: true, fileServiceReady: true, transferReady: true,
};
const target = { connectionId: 'ssh-a', workspaceId: 'work-a', scopeKey: 'generation-1' };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
function entry(name: string, dir = false): RemoteFileEntry {
  return { name, path: '/project/' + name, isDir: dir, isFile: !dir, isSymlink: false };
}
function fixture() {
  const result = deferred<'completed' | 'cancelled'>();
  const progress = { send: (_bytes: number, _total: number, _id?: string) => {} };
  const off = vi.fn();
  const transfer = {
    pickUpload: vi.fn<RemoteFileTransferPort['pickUpload']>().mockResolvedValue({ localPath: '/controller/photo', name: 'photo' }),
    pickDownload: vi.fn<RemoteFileTransferPort['pickDownload']>().mockResolvedValue('/controller/copy'),
    listen: vi.fn<RemoteFileTransferPort['listen']>((request, receive) => {
      progress.send = (bytes, total, transferId = request.transferId) => receive({ transferId, bytes, total });
      return off;
    }),
    run: vi.fn<RemoteFileTransferPort['run']>(() => result.promise),
    cancel: vi.fn<RemoteFileTransferPort['cancel']>().mockResolvedValue(undefined),
  };
  const readDir = vi.fn<NonNullable<RemoteFileBrowserProps['adapter']>['readDir']>()
    .mockResolvedValue([entry('report'), entry('src', true)]);
  return { adapter: { readDir, transfer }, result, progress, off, transfer, readDir };
}
function button(label: string) {
  const match = [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === label);
  if (!match) throw new Error('Missing button: ' + label);
  return match;
}
const click = (name: string) => act(async () => button(name).click());

describe('remote file browser', () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  const show = (props: Partial<RemoteFileBrowserProps>) =>
    act(async () => root.render(<RemoteFileBrowser {...defaults} {...props} />));
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

  it('selects only verified remote directories on the same connection, also before a workspace exists', async () => {
    const { adapter, readDir, transfer } = fixture();
    readDir.mockResolvedValueOnce([entry('src', true), entry('report'), { ...entry('alias', true), isSymlink: true }])
      .mockResolvedValueOnce([]);
    const onSelect = vi.fn();
    await show({ adapter, workspaceId: null, onSelect, selectDirectoriesOnly: true });
    expect(button('上一级').disabled).toBe(true);
    expect(button('上传文件').disabled).toBe(true);
    expect(button('下载 report').disabled).toBe(true);
    expect(host.textContent).toContain('符号链接，不跟随');
    await click('src'); await click('选择当前目录');
    expect(onSelect).toHaveBeenCalledWith('/project/src', { ...target, workspaceId: null });
    expect(readDir).toHaveBeenLastCalledWith({ ...target, workspaceId: null }, '/project/src', expect.any(AbortSignal));
    await click('上一级');
    expect(readDir).toHaveBeenLastCalledWith({ ...target, workspaceId: null }, '/project', expect.any(AbortSignal));
    expect(transfer.pickUpload).not.toHaveBeenCalled();
  });

  it('retires stale reads and rejects a sibling-prefix listing rather than exposing its actions', async () => {
    const { adapter, readDir } = fixture();
    const late = deferred<RemoteFileEntry[]>();
    readDir.mockReturnValueOnce(late.promise).mockResolvedValueOnce([{ ...entry('secret'), path: '/project-old/secret' }]);
    await show({ adapter });
    const signal = readDir.mock.calls[0]![2];
    await show({ adapter, scopeKey: 'generation-2' });
    expect(signal.aborted).toBe(true);
    await act(async () => late.resolve([entry('stale')]));
    expect(host.textContent).toContain('无法读取远端目录');
    expect(host.textContent).not.toMatch(/secret|stale/);
    expect(button('上传文件').disabled).toBe(true);
  });

  it('does not read on failed gates or use controller defaults on a peer', async () => {
    const { adapter, readDir } = fixture();
    for (const patch of [{ connected: false }, { fileServiceReady: false }, { connectionId: null }, { rootPath: '/x/../y' }]) {
      await show({ adapter, ...patch });
    }
    expect(readDir).not.toHaveBeenCalled();
    await show({ surface: 'peer' });
    expect(host.textContent).toContain('没有提供远端文件接口');
  });

  it('confirms an upload destination, scopes progress and waits for the original receipt after stop', async () => {
    const { adapter, result, transfer, progress, off, readDir } = fixture();
    await show({ adapter }); await click('上传文件');
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('/project/photo');
    expect(transfer.run).not.toHaveBeenCalled();
    await click('确认上传');
    const request = transfer.run.mock.calls[0]![0];
    expect(request).toEqual({ ...target, transferId: expect.any(String), direction: 'upload',
      localPath: '/controller/photo', remotePath: '/project/photo' });
    expect(transfer.listen.mock.invocationCallOrder[0]!).toBeLessThan(transfer.run.mock.invocationCallOrder[0]!);
    await act(async () => { progress.send(7, 10); progress.send(1, 10); progress.send(9, 10, 'other'); });
    expect(host.textContent).toContain('7 / 10 B');
    await act(async () => progress.send(10, 10));
    expect(host.textContent).not.toContain('上传已完成');
    await click('请求停止传输');
    expect(transfer.cancel).toHaveBeenCalledWith(request);
    expect(host.textContent).not.toContain('已确认取消');
    await act(async () => result.resolve('completed'));
    expect(host.textContent).toContain('取消未赶在完成之前生效');
    expect(off).toHaveBeenCalledOnce();
    expect(readDir).toHaveBeenCalledTimes(2);
  });

  it('downloads to the chosen controller path and distinguishes stop failure from confirmed cancellation', async () => {
    const { adapter, transfer, result } = fixture();
    transfer.cancel.mockRejectedValueOnce(new Error('disconnected'));
    await show({ adapter }); await click('下载 report');
    expect(transfer.pickDownload).toHaveBeenCalledWith('report', expect.any(AbortSignal));
    const request = transfer.run.mock.calls[0]![0];
    expect(request).toMatchObject({ ...target, remotePath: '/project/report', localPath: '/controller/copy', direction: 'download' });
    await click('请求停止传输');
    expect(host.textContent).toContain('传输可能仍在继续');
    await click('请求停止传输');
    expect(transfer.cancel).toHaveBeenCalledTimes(2);
    await act(async () => result.resolve('cancelled'));
    expect(host.textContent).toContain('宿主已确认取消');
    expect(host.textContent).not.toContain('下载已完成');
  });

  it('cannot use a late picker or transfer receipt after a target change; cancels only the old job', async () => {
    const { adapter, transfer, off, result } = fixture();
    const late = deferred<string | null>();
    transfer.pickDownload.mockReturnValueOnce(late.promise);
    await show({ adapter }); await click('下载 report');
    const signal = transfer.pickDownload.mock.calls[0]![1];
    await show({ adapter, workspaceId: 'next' });
    expect(signal.aborted).toBe(true);
    await act(async () => late.resolve('/controller/late'));
    expect(transfer.run).not.toHaveBeenCalled();
    await click('下载 report');
    const old = transfer.run.mock.calls[0]![0];
    await show({ adapter, workspaceId: 'next', scopeKey: 'new-peer', surface: 'peer' });
    expect(transfer.cancel).toHaveBeenCalledExactlyOnceWith(old);
    expect(off).toHaveBeenCalledOnce();
    await act(async () => result.resolve('completed'));
    expect(host.textContent).not.toContain('下载已完成');
  });
});
