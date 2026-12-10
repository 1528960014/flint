import { describe, expect, it, vi } from 'vitest';
import type { DaemonEventStream } from '../../eventStream';
import type { DaemonRpcClient } from '../../rpcClient';
import { createSshApi } from './ssh';

const input = { connectionId: 'a', transferId: 't-a', localPath: '/picked/item', remotePath: '/work/item' };
function setup() {
  const invoke = vi.fn<DaemonRpcClient['invoke']>();
  const listen = vi.fn<DaemonEventStream['listen']>();
  return { invoke, listen, sdk: createSshApi({ invoke: invoke as DaemonRpcClient['invoke'] }, { listen, onStateChange: vi.fn() }) };
}

describe('SSH single-file transfers', () => {
  it('issues only scoped path transfers and requires the terminal RPC result', async () => {
    const { sdk, invoke } = setup();
    invoke.mockResolvedValueOnce({ wasDirectory: false }).mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ wasDirectory: true }).mockResolvedValueOnce(null);
    await expect(sdk.runTransfer('upload', { ...input, localPath: 'C:\\Picked Files\\item' })).resolves.toBe('completed');
    await expect(sdk.runTransfer('download', input)).resolves.toBe('completed');
    expect(invoke.mock.calls[0]).toMatchObject(['remote_upload_from_local_path',
      { ...input, localPath: 'C:\\Picked Files\\item' }, { timeoutMs: 0, quiet: true, idempotent: false }]);
    expect(invoke.mock.calls[1]).toMatchObject(['remote_download_to_local_path', input, { timeoutMs: 0 }]);
    await expect(sdk.runTransfer('upload', input)).rejects.toThrow(); // directory is not a file receipt
    await expect(sdk.runTransfer('upload', input)).rejects.toThrow(); // absent wasDirectory
    await expect(sdk.runTransfer('download', { ...input, localPath: 'relative' })).rejects.toThrow();
    await expect(sdk.runTransfer('download', { ...input, remotePath: '/../etc' })).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it('cancel is an owned request, not a completion; unrelated stderr is not a cancellation receipt', async () => {
    const { sdk, invoke } = setup();
    let resolve!: (row: unknown) => void;
    invoke.mockReturnValueOnce(new Promise(done => { resolve = done; })).mockResolvedValueOnce(null);
    const result = sdk.runTransfer('upload', input);
    await expect(sdk.cancelTransfer('b', input.transferId)).rejects.toThrow();
    await expect(sdk.runTransfer('upload', input)).rejects.toThrow();
    await sdk.cancelTransfer('a', input.transferId);
    expect(invoke.mock.calls[1]).toMatchObject(['cancel_transfer', { transferId: input.transferId }, { idempotent: false }]);
    resolve({ wasDirectory: false }); // raced with successful publication
    await expect(result).resolves.toBe('completed');
    await expect(sdk.cancelTransfer('a', input.transferId)).rejects.toThrow();
    invoke.mockRejectedValueOnce(new Error('remote_download_to_local_path: Transfer cancelled'))
      .mockRejectedValueOnce(new Error('permission denied: /private/Transfer cancelled'));
    await expect(sdk.runTransfer('download', input)).resolves.toBe('cancelled');
    await expect(sdk.runTransfer('download', input)).rejects.toThrow('SSH 宿主请求未获确认');
  });

  it('drops foreign/malformed events and strips all non-progress fields', () => {
    const { sdk, listen } = setup();
    const notify = vi.fn(), off = vi.fn();
    listen.mockReturnValueOnce(off);
    const unsubscribe = sdk.onTransferProgress('download', input.transferId, notify);
    const call = listen.mock.calls[0]!;
    expect(call[0]).toBe('download_progress');
    for (const payload of [
      { transferId: 'other', downloaded: 4, total: 4 }, { transferId: input.transferId, uploaded: 4, total: 4 },
      { transferId: input.transferId, downloaded: -1, total: 0 }, { transferId: input.transferId, downloaded: 5, total: 4 },
      { transferId: input.transferId, downloaded: 4, total: 0, stderr: 'private-marker' },
    ]) call[1](payload);
    expect(notify.mock.calls).toEqual([[{ transferId: input.transferId, bytes: 4, total: 0 }]]);
    unsubscribe();
    expect(off).toHaveBeenCalledOnce();
  });
});
