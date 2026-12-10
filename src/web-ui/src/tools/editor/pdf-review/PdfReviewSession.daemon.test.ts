// @vitest-environment jsdom
// Opt in with FLINT_TEST_DAEMON_BIN pointing to an unpackaged daemon built
// from the same checkout. Only the transport seam is replaced, not upload,
// PDF serialization, workspace resolution, or the daemon filesystem.
import { webcrypto, createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { expect, it, vi } from 'vitest';
import { FlintDaemonClient } from '../../../../../apps/electron/src/daemonClient';
import { activateSurface } from '@/infrastructure/peer-device/deviceSurface';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { EditorDocument } from '../services/EditorDocument';
import { PdfReviewSession, PdfReviewExportConflict } from './PdfReviewSession';
import { readEmbeddedPdfReview } from './pdfReview';

it.runIf(process.env.FLINT_TEST_DAEMON_BIN)('exports annotations through daemon stdio, recovers lost receipts and cleans up a CAS conflict', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'flint-pdf-rpc-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const client = new FlintDaemonClient({
    binaryPath: process.env.FLINT_TEST_DAEMON_BIN,
    autoRestart: false,
    env: {
      FLINT_DATA_DIR: path.join(root, 'data'), OPENBITFUN_USER_ROOT: path.join(root, 'data'),
      FLINT_HOME_DIR: path.join(root, 'home'), OPENBITFUN_HOME: path.join(root, 'home'),
      FLINT_CONFIG_PATH: path.join(root, 'data', 'config', 'app.json'),
      FLINT_DISABLE_RELAY_AUTO_RESTORE: '1', FLINT_PARENT_PID: String(process.pid),
    },
    onHostEvent: () => {},
    requestTimeoutMs: 10_000,
  });
  vi.stubGlobal('crypto', webcrypto);
  activateSurface('local');
  try {
    client.start();
    const { id } = await client.invoke<{id:string}>('open_workspace', { request: { path: workspace } });
    const actions: string[] = [];
    const dropReceipts = new Set(['begin', 'append', 'finish']);
    const competing = Buffer.from('another writer published this version');
    const destination = path.join(workspace, 'paper.annotated.pdf');
    let replaceBeforeFinish = false;
    vi.spyOn(api, 'invoke').mockImplementation(async (name, args) => {
      if (name !== 'workspace_file_upload') return client.invoke(name, args);
      const { action } = args.request;
      expect(args.request.workspaceId).toBe(id);
      actions.push(action);
      if (action === 'finish' && replaceBeforeFinish) {
        replaceBeforeFinish = false;
        await writeFile(destination, competing);
      }
      const receipt = await client.invoke(name, args);
      if (dropReceipts.delete(action)) throw new Error('Transport lost the acknowledgement');
      return receipt;
    });
    const source = path.join(workspace, 'paper.tex');
    const document = new EditorDocument('paper', { workspaceId: id, surfaceId: 'local' }, source);
    const session = new PdfReviewSession(document, source);
    await session.load();
    session.replace([{ kind: 'note', id: 'n', page: 1, rect:[10,10,20,20], color:'yellow',
      createdAt:'2026-01-01T00:00:00Z', comments:[{id:'c',body:'Check equation 3',createdAt:'2026-01-01T00:00:00Z'}] }]);
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const bytes = await pdf.save();
    await session.savePdf(bytes);
    expect(actions).toEqual(['begin','status','append','status','finish','status']);
    const onDisk = new Uint8Array(await readFile(destination));
    expect((await readEmbeddedPdfReview(onDisk))?.annotations[0]?.comments[0]?.body).toBe('Check equation 3');

    actions.length = 0;
    replaceBeforeFinish = true;
    await expect(session.savePdf(bytes)).rejects.toThrow(/FILE_CONFLICT/);
    expect(actions.at(-1)).toBe('cancel');
    expect(await readFile(destination)).toEqual(competing);
    expect((await readdir(workspace)).filter(n => n.startsWith('.openbitfun-upload-'))).toEqual([]);
    await expect(session.savePdf(bytes)).rejects.toBeInstanceOf(PdfReviewExportConflict);
    await session.savePdf(bytes, createHash('sha256').update(competing).digest('hex'));
    expect((await readEmbeddedPdfReview(new Uint8Array(await readFile(destination))))?.annotations).toHaveLength(1);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await client.stopAndWait();
    await rm(root, {recursive:true, force:true});
  }
}, 60_000);
