import type { AppUpdateStatus } from './AppUpdateAPI';

export function manualStage(status: Pick<AppUpdateStatus, 'staged'>, electron: boolean): boolean {
  return electron && !!status.staged && status.staged.checksumVerified !== true;
}
export function releaseIndexUrl(repo?: string): string {
  const slug = repo && /^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo) ? repo : 'YunMengXue42/flint';
  return `https://github.com/${slug}/releases`;
}
export async function openUpdateRelease(repo?: string, tag?: string | null): Promise<void> {
  const { systemAPI } = await import('./SystemAPI');
  const index = releaseIndexUrl(repo);
  await systemAPI.openExternal(tag ? `${index}/tag/${encodeURIComponent(tag)}` : index);
}
