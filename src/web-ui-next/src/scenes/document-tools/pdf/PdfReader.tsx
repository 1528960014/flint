import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist';
import { RotateCw, ZoomIn, ZoomOut } from 'lucide-react';
import { Button, Input } from '@/ui/primitives';
import type { DocumentPort } from '@/domains/document-tools';
import { getPdfReviewSession, type PdfReviewSession } from '@/domains/document-tools/pdf/PdfReviewSession';
import { clampZoom } from '@/domains/document-tools/pdf/pdfReviewGeometry';
import type { PdfReviewAnnotation, PdfReviewColor, PdfReviewTool } from '@/domains/document-tools/pdf/pdfReview';
import { objectKey } from '../identity';
import { selectedHighlights, type RenderedPage } from './highlight';
import { currentPdfPage, pageVisibility } from './pageVisibility';
import { loadPdfReader, localPdfResources } from './readerEngine';
import { PdfPage } from './PdfPage';
import { Threads } from './Threads';
import { PdfReviewControls } from './PdfReviewControls';
export interface PdfReaderProps {
  host: DocumentPort; path: string;
  /** In-memory compile artifact; the source path still owns the sidecar. */
  bytes?: Uint8Array; version?: string | number;
}
type Engine = Awaited<ReturnType<typeof loadPdfReader>>;
type OpenPdf = {fingerprint:string; doc: PDFDocumentProxy; base: Uint8Array; engine: Engine; copy: boolean};
const noSubscription = () => () => {};
const noReview = () => undefined;
export function PdfReader(props: PdfReaderProps) {
  return <DocumentPane {...props} key={documentKey(props)} />;
}
export function PdfReview(props: PdfReaderProps) {
  return <DocumentPane {...props} key={documentKey(props)} session={getPdfReviewSession(props.host,props.path)} />;
}
function documentKey({host,path,bytes,version}: PdfReaderProps) {
  return JSON.stringify([objectKey(host), path, bytes && objectKey(bytes), version]);
}
function DocumentPane({host,path,bytes,session}: PdfReaderProps & { session?: PdfReviewSession }) {
  const [pdf,setPdf] = useState<OpenPdf>();
  const [error,setError] = useState('');
  const [password,setPassword] = useState('');
  const [passwordReason,setPasswordReason] = useState('');
  const unlock = useRef<((p: string) => void) | undefined>(undefined);
  const [inspection,setInspection] = useState(false);
  const [zoom,setZoom] = useState(100), [rotation,setRotation] = useState(0);
  const [tool,setTool] = useState<PdfReviewTool>('select'), [selected,select] = useState('');
  const [pageNumber,setPageNumber] = useState(1);
  const scroll = useRef<HTMLDivElement>(null);
  const pages=useMemo(()=>new Map<number,RenderedPage>(),[]);
  const [color,setColor]=useState<PdfReviewColor>('yellow');
  const observe = useMemo(pageVisibility,[]);
  const snapshot = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getSnapshot ?? noReview);
  const perPage = useMemo(() => {
    const pages = new Map<number,PdfReviewAnnotation[]>();
    for (const n of snapshot?.data.annotations ?? []) {
      const list = pages.get(n.page) ?? []; list.push(n); pages.set(n.page,list);
    }
    return pages;
  }, [snapshot?.data.annotations]);

  useEffect(() => {
    let active = true, task: PDFDocumentLoadingTask | undefined;
    const abort = new AbortController();
    const epoch = session?.beginLayout();
    function destroy() {
      // PDFDocumentLoadingTask owns its proxy, transport and PDFWorker; destroy once,
      // including a load waiting for a password (document.destroy delegates to it).
      const owned = task; task = undefined; void owned?.destroy().catch(() => {});
    }
    setPdf(undefined); setError(''); setPasswordReason(''); unlock.current = undefined;
    void (async () => {
      const [engine, original] = await Promise.all([loadPdfReader(), bytes ?? host.read(path,abort.signal), session?.load()]);
      if (!active) return;
      let base = original;
      if (session && (inspection || /\.annotated\.pdf$/i.test(path))) {
        const {readPdfReviewSource} = await import('@/domains/document-tools/pdf/annotatedExport');
        try {
          const source = await readPdfReviewSource(original);
          if (!active) return;
          if (source.embedded) { session.importEmbedded(source.embedded.data,epoch); base = source.embedded.bytes; }
        } catch (cause) {
          if (!active) return;
          session.protect(cause,epoch);
        }
      }
      host.assertCurrent();
      task = engine.getDocument({ ...localPdfResources, data: base.slice(), isEvalSupported: false });
      task.onPassword = (update: (p: string) => void, reason: number) => {
        if (active) { unlock.current = update; setPasswordReason(reason === engine.PasswordResponses.INCORRECT_PASSWORD ? 'Incorrect password. Try again.' : 'Password required'); }
      };
      const doc = await task.promise;
      const permissions = await doc.getPermissions();
      if (!active) return;
      host.assertCurrent();
      setPasswordReason(''); setPassword(''); unlock.current = undefined;
      // Incremental updates can keep the permanent ID and change only the second ID.
      const [permanent, modified] = doc.fingerprints;
      const fingerprint = modified ? permanent + ':' + modified : permanent!;
      session?.setFingerprint(fingerprint,epoch);
      setPdf({doc,base,engine,fingerprint,copy: !permissions || permissions.includes(engine.PermissionFlag.COPY)});
    })().catch(e => { if (active) { destroy(); setError(String(e)); setPasswordReason(''); } });
    return () => { active = false; abort.abort(); unlock.current = undefined; destroy(); };
  }, [host,path,bytes,session,inspection]);

  function go(n: number) {
    if (!pdf) return;
    const page = Math.min(pdf.doc.numPages,Math.max(1,Math.trunc(n) || 1));
    setPageNumber(page);
    const node = scroll.current?.children[page-1] as HTMLElement | undefined;
    if (node && scroll.current) scroll.current.scrollTop=node.offsetTop;
  }
  const currentLayout = pdf && snapshot?.fingerprint === pdf.fingerprint;
  const editable = currentLayout && !snapshot?.readOnly && !session?.layoutChanged;
  const interaction = session && snapshot ? {
    tool: editable ? tool : 'select' as const, color, select,
    add: (note: PdfReviewAnnotation) => {
      if (!editable || session.getSnapshot().fingerprint !== pdf?.fingerprint) return;
      session.replace([...session.getSnapshot().data.annotations,note]); select(note.id);
    },
  } : undefined;
  function highlight() {
    if (!editable || tool!=='highlight' || !session || !pdf?.copy || !scroll.current ||
      session.getSnapshot().fingerprint!==pdf.fingerprint) return;
    const notes = selectedHighlights(scroll.current,pages,color);
    if (notes.length) {
      session.replace([...session.getSnapshot().data.annotations,...notes]); select(notes[0]!.id);
    }
  }
  return <section data-slot="pdf-reader" className="flex h-full min-h-48 min-w-0 flex-col bg-canvas text-text">
    {error ? <p role="alert" className="p-3 text-danger">{error}</p>
    : passwordReason ? <form className="flex items-center gap-2 p-3" onSubmit={e => {
      e.preventDefault(); if (unlock.current) { unlock.current(password); setPassword(''); }
    }}><label>{passwordReason}<Input type="password" autoComplete="off" value={password} onChange={e => setPassword(e.target.value)} /></label>
      <Button type="submit">Unlock</Button></form>
    : !pdf ? <p role="status" className="p-3 text-text-muted">Opening PDF…</p>
    : <><div data-slot="pdf-navigation" className="flex flex-wrap items-center gap-2 p-3">
      <Input type="number" aria-label="Go to PDF page" className="w-20" min={1} max={pdf.doc.numPages} value={pageNumber} onChange={e => go(Number(e.target.value))} />
      <span className="text-sm text-text-muted">of {pdf.doc.numPages}</span>
      <Button size="icon" aria-label="Zoom out" disabled={zoom<=25} onClick={() => setZoom(clampZoom(zoom-25))}><ZoomOut size={16}/></Button>
      <span className="tabular-nums">{zoom}%</span>
      <Button size="icon" aria-label="Zoom in" disabled={zoom>=400} onClick={() => setZoom(clampZoom(zoom+25))}><ZoomIn size={16}/></Button>
      <Button size="icon" aria-label="Rotate page clockwise" onClick={() => setRotation((rotation+90)%360)}><RotateCw size={16}/></Button>
      {!pdf.copy && <span>Text copying is restricted by this PDF.</span>}
    </div>
    {session && !currentLayout && <p role="status">A newer build is open. This PDF is read-only.</p>}
    {session && currentLayout && <PdfReviewControls session={session} base={pdf.base} tool={tool} onTool={setTool} color={color} onColor={setColor} copy={pdf.copy}
      inspect={async () => { if (inspection) throw new Error('Embedded review already inspected'); setInspection(true); }} />}
    <div data-slot="pdf-scroll" ref={scroll} onPointerUp={highlight} onKeyUp={e=>{if(e.key==='Shift')highlight();}} onScroll={e=>setPageNumber(currentPdfPage(e.currentTarget))} tabIndex={0} aria-label="PDF pages" className="relative min-h-40 flex-1 overflow-auto bg-sidebar p-3 flint-focus">
      {Array.from({length:pdf.doc.numPages},(_,i) => <PdfPage key={i} pageNumber={i+1} pages={pages} observe={observe} {...pdf} rotation={rotation} zoom={zoom}
        review={interaction} annotations={perPage.get(i+1) ?? []} />)}
    </div>
    {session && snapshot && <Threads key={selected} annotations={snapshot.data.annotations} selected={selected} disabled={!editable}
      select={select} replace={a => session.replace(a,snapshot.revision)} go={go} />}
    </>}
  </section>;
}
