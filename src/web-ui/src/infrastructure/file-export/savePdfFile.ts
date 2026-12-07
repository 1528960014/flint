import { saveDesktopDialog, writeDesktopFile } from '@/infrastructure/desktop-host';
import { supportsNativeWindowControls } from '@/infrastructure/runtime';

/** Explicit export belongs to the viewing device; workspace saves use the host upload port. */
export async function savePdfFile(fileName: string, bytes: Uint8Array, title: string): Promise<boolean> {
  if (supportsNativeWindowControls()) {
    const path = await saveDesktopDialog({ title, defaultPath: fileName, filters: [{ name: 'PDF', extensions: ['pdf'] }] });
    if (!path) return false;
    await writeDesktopFile(path, bytes);
    return true;
  }
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
