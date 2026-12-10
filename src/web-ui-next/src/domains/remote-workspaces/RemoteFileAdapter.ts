import { sshApi } from '@/daemon-sdk/domains/remote-workspaces/ssh';
import { getMainWindowBridge } from '@/daemon-sdk/hostBridge';
import type { RemoteFileBrowserAdapter, RemoteFileTarget, RemoteFileTransferPort, RemoteFileTransferRequest } from './RemoteFileAccess';

function pickerHost() {
  const host = getMainWindowBridge();
  return host && typeof host.dialog?.open === 'function' && typeof host.dialog.save === 'function' &&
    typeof host.transport?.listen === 'function' && typeof host.transport.invoke === 'function' ? host : null;
}

function requireHost() {
  const host = pickerHost();
  if (!host) throw new Error('需要主窗口的文件选择器和传输接口。');
  return host;
}

async function checkWorkspace(target: RemoteFileTarget, path: string, signal: AbortSignal, allowRoot: boolean) {
  const workspace = await sshApi.getWorkspaceInfo(signal);
  if (!target.workspaceId || workspace?.workspaceId !== target.workspaceId ||
      workspace.connectionId !== target.connectionId) throw new Error('当前远端工作区已变更。');
  const root = workspace.remotePath.replace(/\/$/, '') || '/';
  if (path === root ? !allowRoot : !path.startsWith(root === '/' ? root : root + '/')) {
    throw new Error('路径不属于当前远端工作区。');
  }
}

interface TransferJob {
  host: ReturnType<typeof requireHost>;
  input: RemoteFileTransferRequest;
  preparing: AbortController;
  dispatched: boolean;
}
// The view retains the original request even when unmounting. Cleanup can stop
// that job, never a different activation with the same connection ID.
const jobs = new WeakMap<RemoteFileTransferRequest, TransferJob>();

const transfer: RemoteFileTransferPort = {
  async pickUpload(signal) {
    if (signal.aborted) return null;
    const host = requireHost();
    const localPath = await host.dialog.open({ title: '选择要上传的文件', directory: false, multiple: false });
    if (signal.aborted || host !== pickerHost() || localPath === null) return null;
    if (typeof localPath !== 'string') throw new Error('请选择单个文件。');
    const name = localPath.slice(localPath.lastIndexOf('/') + 1);
    return { localPath, name: host.platform === 'win32' ? name.slice(name.lastIndexOf('\\') + 1) : name };
  },
  async pickDownload(suggestedName, signal) {
    if (signal.aborted) return null;
    const host = requireHost();
    // The remote filename is a suggestion, not a path on the controller.
    const defaultPath = suggestedName && !/[\\/:*?"<>|\p{Cc}]/u.test(suggestedName) &&
      suggestedName !== '.' && suggestedName !== '..' ? suggestedName : 'download';
    const path = await host.dialog.save({ title: '选择下载保存位置', defaultPath });
    return signal.aborted || host !== pickerHost() ? null : path;
  },
  listen(request, receive) {
    requireHost();
    return sshApi.onTransferProgress(request.direction, request.transferId, event => {
      if (jobs.get(request)?.dispatched) receive(event);
    });
  },
  async run(request) {
    const host = requireHost();
    if (!request.workspaceId || jobs.has(request)) throw new Error('无效的传输请求。');
    const input = { ...request };
    const job: TransferJob = { host, input, preparing: new AbortController(), dispatched: false };
    jobs.set(request, job);
    try {
      await checkWorkspace(input, input.remotePath, job.preparing.signal, false);
      job.preparing.signal.throwIfAborted();
      if (host !== pickerHost()) throw new Error('控制窗口已变更。');
      job.dispatched = true;
      return await sshApi.runTransfer(input.direction, input);
    } finally {
      jobs.delete(request);
    }
  },
  async cancel(request) {
    const job = jobs.get(request);
    if (!job) throw new Error('传输不属于当前操作。');
    if (!job.dispatched) {
      job.preparing.abort(); // Nothing to cancel on the daemon yet.
      return;
    }
    if (job.host !== pickerHost()) throw new Error('控制窗口已变更。');
    await sshApi.cancelTransfer(job.input.connectionId, job.input.transferId);
  },
};

export const controllerRemoteFiles: RemoteFileBrowserAdapter = {
  async readDir(target, path, signal) {
    // Before opening a workspace, browsing is by explicit SSH connection only.
    if (target.workspaceId !== null) await checkWorkspace(target, path, signal, true);
    return sshApi.readDir(target.connectionId, path, signal);
  },
  get transfer() { return pickerHost() ? transfer : undefined; },
};
