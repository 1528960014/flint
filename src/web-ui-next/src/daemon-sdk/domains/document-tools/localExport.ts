import { getMainWindowBridge } from '../../hostBridge';

/** Explicit controller action. Workspace paths are never passed to native disk APIs. */
export async function saveLocalPdf(suggestedName: string, bytes: Uint8Array): Promise<'saved' | 'download-started' | 'cancelled'> {
  const name = suggestedName.split(/[\\/]/).pop() || 'document.annotated.pdf';
  const host = getMainWindowBridge();
  if (host) {
    const path = await host.dialog.save({ title: 'Export annotated PDF', defaultPath: name,
      filters: [{ name: 'PDF', extensions: ['pdf'] }] });
    if (!path) return 'cancelled';
    await host.fs.writeFile(path, bytes);
    return 'saved';
  } else {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }
  return 'download-started';
}
