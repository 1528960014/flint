import type { RemoteFileEntry } from './RemoteFileBrowserProps';

function hasControl(value: string) {
  return [...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
}

/** Only absolute POSIX paths. Do not turn a controller path, "~" or traversal into a remote path. */
export function remoteDirectory(value: string): string | null {
  if (!value.startsWith('/') || value.startsWith('//') || hasControl(value)) return null;
  const parts = value.split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) return null;
  return '/' + parts.join('/');
}

export function withinRoot(root: string, path: string) {
  return root === '/' || path === root || path.startsWith(root + '/');
}

export function remoteLeaf(name: string) {
  return name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !hasControl(name);
}

export function childPath(directory: string, name: string) {
  if (!remoteLeaf(name)) throw new Error('文件名不是有效的远端目录项。');
  return (directory === '/' ? '' : directory) + '/' + name;
}

export function checkedListing(directory: string, entries: readonly RemoteFileEntry[]) {
  const seen = new Set<string>();
  for (const entry of entries) {
    // READDIR describes direct children, not arbitrary transfer destinations.
    if (entry.path !== childPath(directory, entry.name) || seen.has(entry.path)) {
      throw new Error('远端目录回执与请求路径不符。');
    }
    seen.add(entry.path);
  }
  return [...entries].sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
}
