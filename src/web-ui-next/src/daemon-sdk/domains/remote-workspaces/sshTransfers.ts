import type { DaemonEventStream } from '../../eventStream';
import type { SshTransferDirection, SshTransferProgress, SshTransferRequest } from './sshTypes';
import { check, id, record, remotePath, TransferCancelled, uint, unit, type SshWire } from './sshWire';

function upload(direction: SshTransferDirection) {
  check(direction === 'upload' || direction === 'download');
  return direction === 'upload';
}

function localFile(raw: unknown) {
  const path = id(raw);
  // A controller-side picker path, not a URL, drive-relative path or device namespace.
  const normalized = path.replaceAll('\\', '/');
  check(!/^\/\/[?.]\//.test(normalized) &&
    /^(?:\/[^/]|[a-z]:\/[^/]|\/\/[^/]+\/[^/]+\/[^/])/iu.test(normalized) &&
    !normalized.endsWith('/') && !normalized.split('/').some(part => part === '.' || part === '..'));
  return path;
}

export function createSshTransfers(wire: SshWire, events: Pick<DaemonEventStream, 'listen'>) {
  // cancel_transfer is globally keyed by ID. Only target a job started through this API instance.
  const active = new Map<string, string>();
  return {
    async runTransfer(direction: SshTransferDirection, input: SshTransferRequest): Promise<'completed' | 'cancelled'> {
      const isUpload = upload(direction);
      const args = { connectionId: id(input.connectionId), transferId: id(input.transferId),
        remotePath: remotePath(input.remotePath), localPath: localFile(input.localPath) };
      check(!args.remotePath.endsWith('/') && !active.has(args.transferId));
      active.set(args.transferId, args.connectionId);
      try {
        const command = isUpload ? 'remote_upload_from_local_path' : 'remote_download_to_local_path';
        const raw = await wire(command, args, undefined, 'transfer');
        if (isUpload) check(record(raw).wasDirectory === false);
        else unit(raw);
        return 'completed';
      } catch (error) {
        if (error instanceof TransferCancelled) return 'cancelled';
        throw error;
      } finally {
        active.delete(args.transferId);
      }
    },
    async cancelTransfer(connectionId: string, transferId: string) {
      check(active.get(id(transferId)) === id(connectionId));
      unit(await wire('cancel_transfer', { transferId }));
    },
    onTransferProgress(direction: SshTransferDirection, transferId: string, notify: (progress: SshTransferProgress) => void) {
      const isUpload = upload(direction);
      const key = id(transferId);
      return events.listen(isUpload ? 'upload_progress' : 'download_progress', raw => {
        let progress: SshTransferProgress;
        try {
          const row = record(raw);
          if (row.transferId !== key) return;
          const bytes = uint(isUpload ? row.uploaded : row.downloaded), total = uint(row.total);
          check(total === 0 || bytes <= total);
          progress = { transferId: key, bytes, total };
        } catch { return; } // Ignore malformed/foreign events; no payloads or paths in diagnostics.
        notify(progress);
      });
    },
  };
}
