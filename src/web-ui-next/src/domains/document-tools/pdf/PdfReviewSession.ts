import type { DocumentPort } from '@/daemon-sdk/domains/document-tools/types';
import { sha256 } from '@/daemon-sdk/domains/document-tools/bytes';
import { documentSaveParticipants } from '../saveParticipants';
import { Observable, type DocumentSaveParticipant } from '../observable';
import { annotatedPdfPath, emptyPdfReview, parsePdfReview, reviewSidecarPath,
  type PdfReviewAnnotation, type PdfReviewData } from './pdfReview';

interface Snapshot {
  data: PdfReviewData;
  loaded: boolean;
  readOnly: boolean; // unreadable data, distinct from unavailable workspace writes
  dirty: boolean;
  saving: boolean;
  revision: number;
  fingerprint: string;
  conflict: boolean;
  error?: string;
  canUndo: boolean;
  canRedo: boolean;
}
const encode = (data: PdfReviewData) => new TextEncoder().encode(JSON.stringify(data, null, 2) + '\n');
const mismatch = (s: Snapshot) => !!s.data.fingerprint && s.data.fingerprint !== s.fingerprint;
export class PdfDestinationConflict extends Error {
  constructor(readonly hash: string) { super('The workspace PDF destination changed. Replace only the inspected version?'); }
}

/** A single writer per open document + source, retained across hidden panes. */
export class PdfReviewSession extends Observable<Snapshot> implements DocumentSaveParticipant {
  private loading?: Promise<void>;
  private writing?: Promise<void>;
  private past: PdfReviewData[] = [];
  private future: PdfReviewData[] = [];
  private baseline = emptyPdfReview();
  private expectedHash = '';
  private conflictHash?: string;
  private attempt?: { hash: string; revision: number; data: PdfReviewData };
  private destinationHash = '';
  private pendingPdfHash?: string;
  private publishing?: Promise<string>;
  private layoutEpoch = 0;
  private badSource = false;
  private sidecarBlocked = false;
  constructor(readonly host: DocumentPort, readonly path: string) {
    super({ data: emptyPdfReview(), loaded: false, dirty: false, saving: false, readOnly: false,
      revision: 0, fingerprint: '', conflict: false, canUndo: false, canRedo: false });
    documentSaveParticipants(host).add(this);
  }
  get layoutChanged() { return mismatch(this.state); }
  private async disk() {
    this.host.assertCurrent();
    const bytes = await this.host.readOptional(reviewSidecarPath(this.path));
    // Parse BEFORE accepting any version as an overwrite base, including in conflict recovery.
    let data: PdfReviewData;
    try { data = bytes ? parsePdfReview(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) : emptyPdfReview(); }
    catch (error) { this.sidecarBlocked = true; this.publish({ readOnly: true, error: String(error) }); throw error; }
    const hash = bytes ? await sha256(bytes) : '';
    this.host.assertCurrent();
    return { data, hash };
  }
  load() {
    return this.loading ??= this.disk().then(({ data, hash }) => {
      this.expectedHash = hash; this.baseline = data;
      this.publish({ data, loaded: true, error: undefined });
    }).catch(error => {
      this.sidecarBlocked = true; this.publish({ loaded: true, readOnly: true, error: String(error) });
    });
  }
  /** Unreadable embedded metadata must not prevent viewing the underlying PDF. */
  protect(error: unknown, epoch = this.layoutEpoch) {
    if (epoch !== this.layoutEpoch) return;
    this.badSource = true; this.publish({readOnly: true, error: String(error)});
  }
  beginLayout() {
    this.badSource = false;
    this.publish({fingerprint:'',readOnly:this.sidecarBlocked, ...(this.sidecarBlocked ? {} : {error:undefined})});
    return ++this.layoutEpoch;
  }
  setFingerprint(fingerprint: string, epoch = this.layoutEpoch) {
    if (epoch === this.layoutEpoch) this.publish({ fingerprint });
  }
  async retrySidecar() {
    if (!this.sidecarBlocked || this.state.saving) return;
    const disk = await this.disk();
    this.sidecarBlocked = false;
    if (!this.state.dirty) {
      this.baseline = disk.data; this.expectedHash = disk.hash;
      this.publish({data:disk.data, loaded:true, readOnly:this.badSource, error:undefined});
    } else {
      this.conflictHash = disk.hash;
      this.publish({conflict:true,readOnly:this.badSource,error:undefined});
    }
  }
  get retryable() { return this.sidecarBlocked; }
  confirmCurrentLayout() {
    if (this.layoutChanged && this.canEdit(false)) this.change({ ...this.state.data, fingerprint: this.state.fingerprint });
  }
  importEmbedded(data: PdfReviewData, epoch = this.layoutEpoch) {
    if (epoch === this.layoutEpoch && this.state.loaded && !this.state.readOnly && !this.expectedHash && !this.state.revision) {
      this.baseline=parsePdfReview(JSON.stringify(data));
      this.publish({data:this.baseline});
    }
  }
  private canEdit(checkLayout = true) {
    this.host.assertCurrent();
    return this.state.loaded && !!this.state.fingerprint && !this.state.readOnly && (!checkLayout || !this.layoutChanged);
  }
  replace(annotations: PdfReviewAnnotation[], expectedRevision = this.state.revision) {
    if (this.canEdit() && expectedRevision === this.state.revision) this.change({ ...this.state.data, fingerprint: this.state.data.fingerprint || this.state.fingerprint, annotations });
  }
  private change(data: PdfReviewData) {
    this.past.push(this.state.data);
    this.future = [];
    this.apply(data);
  }
  private apply(data: PdfReviewData) {
    this.publish({ data, dirty: true, revision: this.state.revision + 1,
      canUndo: !!this.past.length, canRedo: !!this.future.length, error: undefined });
    if (this.host.write && !this.state.conflict) void this.save().catch(() => {});
  }
  undo() {
    if (!this.canEdit(false) || !this.past.length) return;
    this.future.push(this.state.data);
    this.apply(this.past.pop()!);
  }
  redo() {
    if (!this.canEdit(false) || !this.future.length) return;
    this.past.push(this.state.data);
    this.apply(this.future.pop()!);
  }
  discard() {
    if(this.state.saving || this.publishing)throw new Error('A workspace write is still in progress');
    this.past=[];this.future=[];this.attempt=undefined;this.conflictHash=undefined;
    this.publish({data:this.baseline,dirty:false,conflict:false,revision:this.state.revision+1,canUndo:false,canRedo:false});
  }
  save(): Promise<void> {
    return this.publishing ? this.publishing.then(() => this.saveNotes()) : this.saveNotes();
  }
  private saveNotes(): Promise<void> {
    if (this.writing) return this.writing;
    if (!this.state.dirty) return Promise.resolve();
    this.writing = Promise.resolve().then(() => this.flush()).catch(error => {
      this.publish({ error: String(error) }); throw error;
    }).finally(() => { this.writing = undefined; this.publish({ saving: !!this.publishing }); });
    this.publish({ saving: true });
    return this.writing;
  }
  private committed(hash: string, revision: number) {
    this.expectedHash = hash; this.baseline = this.attempt!.data;
    this.attempt = undefined;
    this.publish({ dirty: this.state.revision !== revision });
  }
  private async reconcile() {
    const attempt = this.attempt!;
    const disk = await this.disk();
    if (disk.hash === attempt.hash) this.committed(disk.hash, attempt.revision);
    else if (disk.hash !== this.expectedHash) {
      this.conflictHash = disk.hash;
      this.attempt = undefined;
      this.publish({ conflict: true });
      throw new Error('Review changed on the workspace host');
    } else this.attempt = undefined;
  }
  private async flush() {
    if (this.state.readOnly || this.state.conflict || !this.host.write) throw new Error('Workspace review writes are blocked');
    this.publish({ error: undefined });
    if (this.attempt) await this.reconcile();
    while (this.state.dirty) {
      const { revision, data } = this.state;
      const bytes = encode(data);
      const hash = await sha256(bytes);
      this.host.assertCurrent();
      this.attempt = { hash, revision, data };
      try {
        await this.host.write(reviewSidecarPath(this.path), bytes, this.expectedHash);
      } catch (error) {
        // Even a timeout can be a successful publish. Never blindly replay it.
        await this.reconcile();
        if (this.expectedHash !== hash) throw error;
        continue;
      }
      this.host.assertCurrent();
      this.committed(hash, revision);
    }
  }
  async keepLocalChanges() {
    if (!this.state.conflict || this.state.readOnly || this.conflictHash === undefined) return;
    // Approve exactly the version that caused the warning, not a new read at click time.
    this.host.assertCurrent();
    this.expectedHash = this.conflictHash;
    this.conflictHash = undefined;
    this.publish({ conflict: false, dirty: true, error: undefined });
    await this.save();
  }
  async reloadFromHost() {
    if (!this.state.conflict) return;
    const revision = this.state.revision;
    const disk = await this.disk();
    if (this.state.revision !== revision || !this.state.conflict) throw new Error('Draft changed during reload');
    this.past.push(this.state.data);
    this.future = [];
    this.expectedHash = disk.hash; this.baseline = disk.data;
    this.conflictHash = undefined;
    this.attempt = undefined;
    this.publish({ data: disk.data, dirty: false, conflict: false, error: undefined,
      revision: revision + 1, canUndo: true, canRedo: false });
  }
  async exportPdf(base: Uint8Array) {
    await this.load();
    this.host.assertCurrent();
    if (this.state.readOnly || !this.state.fingerprint || this.layoutChanged) throw new Error('Check the source layout and review data first');
    const { revision, fingerprint, data } = this.state;
    const { exportReviewedPdf } = await import('./annotatedExport');
    const bytes = await exportReviewedPdf(base, data, true);
    this.host.assertCurrent();
    if (this.state.revision !== revision || this.state.fingerprint !== fingerprint) throw new Error('Review changed during export');
    return bytes;
  }
  /** Workspace publish never uses a controller path, even when upload is unavailable. */
  savePdf(base: Uint8Array, approvedHash?: string): Promise<string> {
    const write = this.host.write?.bind(this.host);
    if (!write || this.publishing) return Promise.reject(new Error('Workspace PDF publish unavailable'));
    const epoch = this.layoutEpoch;
    this.publishing = Promise.resolve().then(async () => {
      await this.saveNotes();
      if (epoch !== this.layoutEpoch) throw new Error('PDF source changed while saving notes');
      const revision = this.state.revision, fingerprint = this.state.fingerprint;
      const bytes = await this.exportPdf(base);
      const path = annotatedPdfPath(this.path);
      const bytesHash = await sha256(bytes);
      const inspect = async () => {
        const disk = await this.host.readOptional(path);
        return disk ? sha256(disk) : '';
      };
      const observed = await inspect();
      if (this.pendingPdfHash === observed) this.destinationHash = observed;
      const expected = approvedHash ?? this.destinationHash;
      if (observed !== expected) throw new PdfDestinationConflict(observed);
      this.host.assertCurrent();
      if (epoch !== this.layoutEpoch || revision !== this.state.revision || fingerprint !== this.state.fingerprint) {
        throw new Error('PDF or review changed before publish');
      }
      this.pendingPdfHash = bytesHash;
      try { await write(path, bytes, expected); }
      catch (error) {
        const after = await inspect();
        if (after !== bytesHash) {
          if (after !== expected) throw new PdfDestinationConflict(after);
          throw error;
        }
      }
      this.destinationHash = bytesHash; this.pendingPdfHash = undefined;
      this.host.assertCurrent();
      if (revision !== this.state.revision || epoch !== this.layoutEpoch) throw new Error('Workspace PDF contains an earlier revision. Save the latest review again.');
      return path;
    }).finally(() => { this.publishing = undefined; this.publish({saving:!!this.writing}); });
    this.publish({saving:true});
    return this.publishing;
  }
}
const owners = new WeakMap<DocumentPort, Map<string, PdfReviewSession>>();
export function getPdfReviewSession(host: DocumentPort, path: string) {
  let sessions = owners.get(host);
  if (!sessions) owners.set(host, sessions = new Map());
  let session = sessions.get(path);
  if (!session) sessions.set(path, session = new PdfReviewSession(host, path));
  documentSaveParticipants(host).add(session);
  return session;
}
