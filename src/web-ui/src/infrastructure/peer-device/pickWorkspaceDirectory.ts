/**
 * Native workspace directory picker backed by `@tauri-apps/plugin-dialog`.
 */

export interface PickWorkspaceDirectoryOptions {
  title: string;
  defaultPath?: string;
}

export async function pickWorkspaceDirectory(
  options: PickWorkspaceDirectoryOptions,
): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    directory: true,
    multiple: false,
    title: options.title,
    defaultPath: options.defaultPath,
  });
  return typeof selected === 'string' && selected.length > 0 ? selected : null;
}
