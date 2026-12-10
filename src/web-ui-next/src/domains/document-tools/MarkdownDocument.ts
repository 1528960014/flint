import type { DocumentPort } from '@/daemon-sdk/domains/document-tools/types';
import { sha256 } from '@/daemon-sdk/domains/document-tools/bytes';
import { documentSaveParticipants } from './saveParticipants';
import { Observable, type DocumentSaveParticipant } from './observable';

export const decodeSource = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(bytes);
const encode = (s: string) => new TextEncoder().encode(s);
export interface MarkdownSnapshot {
  source: string; revision: number; dirty: boolean; saving: boolean;
  external?: { source: string | null }; error?: string; canUndo: boolean; canRedo: boolean;
}
export interface SourceSelection { from: number; to: number }
export interface MarkdownSavePort {
  /** A versioned write owned by the original editor document. Never a controller fs path. */
  (source: string, expectedSource: string | null): Promise<void>;
}
/** The workbench retains one owner for this document; views are disposable. */
export class MarkdownDocument extends Observable<MarkdownSnapshot> implements DocumentSaveParticipant {
  private saved: string | null;
  private past: string[] = [];
  private future: string[] = [];
  private flight?: Promise<void>;
  private savePort?: MarkdownSavePort;
  constructor(readonly host: DocumentPort, readonly path: string, source: string, savePort?: MarkdownSavePort) {
    super({ source, dirty:false, saving:false, revision:0, canUndo:false, canRedo:false });
    this.saved = source;
    this.savePort = savePort ?? (host.write ? async (text, expected) => {
      const hash = expected === null ? '' : await sha256(encode(expected));
      host.assertCurrent(); await host.write!(path,encode(text),hash);
    } : undefined);
    documentSaveParticipants(host).add(this);
  }
  static async open(host: DocumentPort, path: string, signal?: AbortSignal, savePort?: MarkdownSavePort) {
    const bytes = await host.read(path,signal);
    host.assertCurrent();
    return new MarkdownDocument(host,path,decodeSource(bytes),savePort);
  }
  get writable() { return !!this.savePort; }
  private publishSource(source: string) {
    this.publish({ source, revision:this.state.revision+1, dirty:source!==this.saved,
      canUndo:this.past.length>0, canRedo:this.future.length>0, error:undefined });
  }
  edit(source: string, expectedRevision = this.state.revision) {
    this.host.assertCurrent();
    if (expectedRevision !== this.state.revision) throw new Error('Document changed; edit not applied');
    if (source === this.state.source) return;
    this.past.push(this.state.source);
    if (this.past.length>100) this.past.shift();
    this.future = []; this.publishSource(source);
  }
  undo() {
    this.host.assertCurrent();
    const previous = this.past.pop();
    if (previous === undefined) return;
    this.future.push(this.state.source); this.publishSource(previous);
  }
  redo() {
    this.host.assertCurrent();
    const next = this.future.pop();
    if (next === undefined) return;
    this.past.push(this.state.source); this.publishSource(next);
  }
  discard() {
    if(this.state.saving)throw new Error('A document write is still in progress');
    if(this.state.external) this.saved=this.state.external.source ?? this.saved;
    this.past=[];this.future=[];this.publishSource(this.saved ?? this.state.source);
    this.publish({dirty:false,external:undefined});
  }
  markSaved(source = this.state.source) {
    this.saved = source;
    this.publish({dirty:this.state.source!==source});
  }
  /** File watcher passes complete Markdown, never a JSON/HTML preview. */
  externalChange(source: string | null) {
    this.host.assertCurrent();
    if (source === this.saved) { this.publish({external:undefined}); return; }
    if (this.state.dirty || this.state.saving || source === null) { this.publish({external:{source}}); return; }
    this.past = []; this.future = []; this.saved = source;
    this.publishSource(source); this.publish({external:undefined});
  }
  resolveExternal(choice: 'reload' | 'keep') {
    this.host.assertCurrent();
    if (!this.state.external || this.state.saving) return;
    const source = this.state.external.source;
    if (source === null && choice === 'reload') throw new Error('File was removed. The draft was preserved.');
    this.saved = source;
    if (choice === 'reload') this.edit(source!);
    this.publish({external:undefined,dirty:this.saved!==this.state.source,error:undefined});
  }
  save(): Promise<void> {
    if (this.flight) return this.flight;
    if (this.state.external) return Promise.reject(new Error('Resolve the external change before saving'));
    if (!this.state.dirty) return Promise.resolve();
    if (!this.savePort) return Promise.reject(new Error('Workspace text save is unavailable'));
    const {source} = this.state;
    const expected = this.saved;
    this.flight = Promise.resolve().then(async () => {
      this.host.assertCurrent();
      try { await this.savePort!(source,expected); }
      catch(error) {
        // A failed receipt is not proof that the write failed.
        const disk = await this.host.readOptional(this.path);
        const observed = disk && decodeSource(disk);
        this.host.assertCurrent();
        if (observed !== source) {
          if (observed !== expected) this.publish({external:{source:observed}});
          throw error;
        }
      }
      this.host.assertCurrent();
      if (this.state.external?.source === source) this.publish({external:undefined});
      this.markSaved(source); // newer typing remains dirty
    }).catch(error => { this.publish({error:String(error)}); throw error; }).finally(() => {
      this.flight = undefined; this.publish({saving:false});
    });
    this.publish({saving:true,error:undefined});
    return this.flight;
  }
}
export function sourceOffset(source: string, normalizedOffset: number) {
  let pos=0;
  for (let n=0;n<normalizedOffset && pos<source.length;n++,pos++) {
    if (source[pos] === '\r' && source[pos+1] === '\n') pos++;
  }
  return pos;
}
export const textareaValue = (source: string) => source.replace(/\r\n?/g,'\n');
/** Textarea normalizes CRLF. Patch only the edited region; don't rewrite neighboring lines. */
export function applyTextareaEdit(source: string, normalized: string) {
  const old = textareaValue(source);
  let start=0, end=old.length, nextEnd=normalized.length;
  while(start<end && start<nextEnd && old[start]===normalized[start]) start++;
  while(end>start && nextEnd>start && old[end-1]===normalized[nextEnd-1]) { end--; nextEnd--; }
  const eol = source.match(/\r\n|\n|\r/)?.[0] ?? '\n';
  return source.slice(0,sourceOffset(source,start))+normalized.slice(start,nextEnd).replace(/\n/g,eol)+source.slice(sourceOffset(source,end));
}
