/**
 * Native workspace directory picker backed by `@/infrastructure/desktop-host`.
 */

import { openDesktopDialog } from '@/infrastructure/desktop-host';

export interface PickWorkspaceDirectoryOptions {
  title: string;
  defaultPath?: string;
}

export async function pickWorkspaceDirectory(
  options: PickWorkspaceDirectoryOptions,
): Promise<string | null> {
  const selected = await openDesktopDialog({
    directory: true,
    multiple: false,
    title: options.title,
    defaultPath: options.defaultPath,
  });
  return typeof selected === 'string' && selected.length > 0 ? selected : null;
}
