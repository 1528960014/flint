/**
 * Native file pickers for SSH authentication files; default folder is ~/.ssh
 * (via desktop-host homeDir + join).
 */

import { getHomeDir, joinDesktopPath, openDesktopDialog } from '@/infrastructure/desktop-host';
import { createLogger } from '@/shared/utils/logger';

const log = createLogger('pickSshAuthFilePath');

async function pickSshAuthFilePath(
  kind: 'private key' | 'certificate',
  options: { title?: string } = {},
): Promise<string | null> {
  try {
    const home = await getHomeDir();
    const defaultPath = await joinDesktopPath(home, '.ssh');
    const selected = await openDesktopDialog({
      multiple: false,
      directory: false,
      defaultPath,
      title: options.title,
    });
    return typeof selected === 'string' ? selected : null;
  } catch (e) {
    log.error(`SSH ${kind} file picker failed`, e);
    return null;
  }
}

export function pickSshPrivateKeyPath(options: { title?: string } = {}): Promise<string | null> {
  return pickSshAuthFilePath('private key', options);
}

export function pickSshCertificatePath(options: { title?: string } = {}): Promise<string | null> {
  return pickSshAuthFilePath('certificate', options);
}
