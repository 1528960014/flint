import type { DaemonEventStream } from '../../eventStream';
import { createSshTransfers } from './sshTransfers';
import type { SshFileEntry, SshTreeNode } from './sshTypes';
import { array, bool, check, id, optional, record, remotePath, string, uint, unit, type SshWire } from './sshWire';

function child(directory: string, rawName: unknown) {
  const name = string(rawName);
  check(name && name !== '.' && name !== '..' && !name.includes('/'));
  return { name, path: directory.replace(/\/$/, '') + '/' + name };
}
function fileEntry(directory: string, raw: unknown): SshFileEntry {
  const row = record(raw);
  const location = child(directory, row.name);
  check(location.path === row.path);
  const isDir = bool(row.isDir), isFile = bool(row.isFile);
  check(!isDir || !isFile);
  return { ...location, isDir, isFile, isSymlink: bool(row.isSymlink),
    size: optional(row.size, uint), modified: optional(row.modified, uint) };
}
function tree(raw: unknown, path: string, level = 0): SshTreeNode {
  const row = record(raw);
  check(row.path === path && level <= 8);
  const node: SshTreeNode = { name: string(row.name), path, isDir: bool(row.isDir) };
  if (row.children != null) {
    check(node.isDir);
    node.children = array(row.children).map(item => tree(item, child(path, record(item).name).path, level + 1));
  }
  return node;
}
function target(connectionId: string, path: string) {
  return { connectionId: id(connectionId), path: remotePath(path) };
}
function nonRoot(path: string) { check(remotePath(path) !== '/'); return path; }

export function createSshFiles(wire: SshWire, events: Pick<DaemonEventStream, 'listen'>) {
  return {
    async readDir(connectionId: string, path: string, signal?: AbortSignal) {
      const args = target(connectionId, path);
      // The OpenSSH implementation uses ls -1Ap. A trailing slash makes a regular
      // file fail with ENOTDIR rather than look like a successful directory probe.
      const directory = path.endsWith('/') ? path : path + '/';
      const raw = await wire('remote_read_dir', { ...args, path: directory }, signal);
      const entries = array(raw).map(item => fileEntry(path, item));
      check(new Set(entries.map(e => e.name)).size === entries.length);
      return entries;
    },
    async getTree(connectionId: string, path: string, depth = 2, signal?: AbortSignal) {
      const raw = await wire('remote_get_tree', { ...target(connectionId, path), depth: uint(depth, 8) }, signal);
      return tree(raw, path);
    },
    async exists(connectionId: string, path: string, signal?: AbortSignal) {
      return bool(await wire('remote_exists', target(connectionId, path), signal));
    },
    async readFile(connectionId: string, path: string, signal?: AbortSignal) {
      const contents = await wire('remote_read_file', target(connectionId, nonRoot(path)), signal);
      check(typeof contents === 'string'); return contents;
    },
    async writeFile(connectionId: string, path: string, content: string, signal?: AbortSignal) {
      check(typeof content === 'string');
      unit(await wire('remote_write_file', { ...target(connectionId, nonRoot(path)), content }, signal));
    },
    async createDir(connectionId: string, path: string, recursive = false, signal?: AbortSignal) {
      unit(await wire('remote_create_dir', { ...target(connectionId, nonRoot(path)), recursive: bool(recursive) }, signal));
    },
    async remove(connectionId: string, path: string, recursive = false, signal?: AbortSignal) {
      unit(await wire('remote_remove', { ...target(connectionId, nonRoot(path)), recursive: bool(recursive) }, signal));
    },
    async rename(connectionId: string, oldPath: string, newPath: string, signal?: AbortSignal) {
      unit(await wire('remote_rename', { connectionId: id(connectionId), oldPath: nonRoot(oldPath), newPath: nonRoot(newPath) }, signal));
    },
    ...createSshTransfers(wire, events),
  };
}
