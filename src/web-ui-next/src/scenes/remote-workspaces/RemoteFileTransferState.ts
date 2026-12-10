import { useLayoutEffect, useRef, useState } from 'react';
import type {
  RemoteFileDirection, RemoteFileEntry, RemoteFileTarget, RemoteFileTransferPort, RemoteFileTransferRequest,
} from './RemoteFileBrowserProps';
import { childPath } from './RemoteFilePaths';

type Phase = 'idle' | 'picking' | 'confirming' | 'running' | 'stopping';
interface View {
  phase: Phase;
  request?: RemoteFileTransferRequest;
  bytes: number;
  total: number;
  notice: string;
  error: boolean;
}
const idle: View = { phase: 'idle', bytes: 0, total: 0, notice: '', error: false };
interface Operation {
  picker: AbortController;
  port: RemoteFileTransferPort;
  request?: RemoteFileTransferRequest;
  dispatched: boolean;
  stopRequested: boolean;
  stopPending: boolean;
  off?: () => void;
}

function detach(job: Operation) {
  job.picker.abort(); // invalidates late picker results, NOT a daemon transfer cancellation
  job.off?.();
  job.off = undefined;
}

/** One user-selected file at a time. Progress, stop acknowledgement and publication
 * are three different facts; only the original transfer can confirm its outcome. */
export function useRemoteFileTransfer(
  target: RemoteFileTarget, port: RemoteFileTransferPort | undefined, refresh: () => void,
) {
  const active = useRef<Operation | null>(null);
  const [view, setView] = useState<View>(idle);
  useLayoutEffect(() => {
    setView(idle);
    return () => {
      const job = active.current;
      active.current = null;
      if (!job) return;
      detach(job);
      if (job.dispatched && job.request && !job.stopPending) {
        void job.port.cancel(job.request).catch(() => { /* disconnected owner; no local fallback */ });
      }
    };
  }, [port]);

  function finish(job: Operation, notice: string, error = false) {
    if (active.current !== job) return;
    active.current = null;
    detach(job);
    setView({ ...idle, notice, error });
  }

  async function run(job: Operation) {
    const request = job.request;
    if (!request || active.current !== job || job.dispatched) return;
    const label = request.direction === 'upload' ? '上传' : '下载';
    try {
      setView({ ...idle, phase: 'running', request, notice: `正在${label}，等待宿主回执。` });
      job.off = job.port.listen(request, event => {
        if (active.current !== job || event.transferId !== request.transferId ||
            !Number.isSafeInteger(event.bytes) || event.bytes < 0 ||
            !Number.isSafeInteger(event.total) || event.total < 0 ||
            (event.total > 0 && event.bytes > event.total)) return;
        setView(previous => previous.request !== request || event.bytes < previous.bytes ? previous
          : { ...previous, bytes: event.bytes, total: event.total });
      });
      job.dispatched = true;
      const outcome = await job.port.run(request);
      if (active.current !== job) return;
      if (outcome === 'cancelled') {
        finish(job, '宿主已确认取消传输。取消不撤回已经落盘的内容。');
      } else if (outcome === 'completed') {
        finish(job, `${label}已完成。${job.stopRequested ? '取消未赶在完成之前生效。' : ''}`);
      } else {
        throw new Error('Unrecognized transfer receipt');
      }
      if (request.direction === 'upload') refresh();
    } catch {
      finish(job, job.dispatched
        ? `${label}未获完成回执；请检查目的文件和连接，不会自动重传。`
        : '无法订阅传输进度，未启动传输。', true);
    }
  }

  async function pick(direction: RemoteFileDirection, directory: string, entry?: RemoteFileEntry) {
    if (!port || active.current || (direction === 'download' && (!entry?.isFile || entry.isDir))) return;
    const job: Operation = { picker: new AbortController(), port, dispatched: false, stopPending: false, stopRequested: false };
    active.current = job;
    setView({ ...idle, phase: 'picking', notice: direction === 'upload' ? '在控制设备上选择一个文件。' : '在控制设备上选择保存位置。' });
    try {
      let localPath: string | null;
      let remotePath: string;
      if (direction === 'upload') {
        const file = await port.pickUpload(job.picker.signal);
        if (active.current !== job) return;
        if (!file) { finish(job, '未选择文件，未启动上传。'); return; }
        localPath = file.localPath;
        remotePath = childPath(directory, file.name);
      } else {
        remotePath = entry!.path;
        // A valid POSIX filename may be a path or drive reference on Windows.
        const suggestion = /[\\/:*?"<>|]/.test(entry!.name) ? 'download' : entry!.name;
        localPath = await port.pickDownload(suggestion, job.picker.signal);
        if (active.current !== job) return;
        if (localPath === null) { finish(job, '未选择保存位置，未启动下载。'); return; }
      }
      if (!localPath.trim()) throw new Error('Missing controller path');
      const request = { ...target, direction, remotePath, localPath, transferId: crypto.randomUUID() };
      job.request = request;
      if (direction === 'upload') {
        setView({ ...idle, phase: 'confirming', request }); // upload can replace a file; no CAS on this route
      } else {
        await run(job);
      }
    } catch {
      finish(job, '无法取得有效的文件路径，未启动传输。', true);
    }
  }

  async function cancel() {
    const job = active.current;
    if (!job || job.stopPending) return;
    if (!job.dispatched || !job.request) { finish(job, '已取消操作，未启动传输。'); return; }
    job.stopRequested = true;
    job.stopPending = true;
    setView(v => ({ ...v, phase: 'stopping', notice: '已请求停止，正在等待宿主确认传输结果。', error: false }));
    try {
      await job.port.cancel(job.request); // even a successful stop can race with final publication
    } catch {
      if (active.current !== job) return;
      job.stopPending = false;
      setView(v => ({ ...v, phase: 'running', notice: '停止请求未获确认。传输可能仍在继续，可再次请求停止。', error: true }));
    }
  }

  return { view, busy: view.phase !== 'idle', pick, cancel, confirmUpload: () => {
    const job = active.current;
    if (job?.request?.direction === 'upload') void run(job);
  } };
}

export type RemoteFileTransferControls = ReturnType<typeof useRemoteFileTransfer>;
