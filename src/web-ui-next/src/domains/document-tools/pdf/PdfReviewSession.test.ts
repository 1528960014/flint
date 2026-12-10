import { describe,expect,it,vi } from 'vitest';
import { sha256 } from '@/daemon-sdk/domains/document-tools/bytes';
import { documentSaveParticipants } from '../saveParticipants';
import { cryptoForTests, deferred, testHost, utf8 } from '../testHost';
import { getPdfReviewSession,PdfDestinationConflict,PdfReviewSession } from './PdfReviewSession';
import { parsePdfReview,reviewSidecarPath,type PdfReviewAnnotation } from './pdfReview';
cryptoForTests();
const path='source.pdf', side=reviewSidecarPath(path);
const note=(id:string):PdfReviewAnnotation=>({id,kind:'note',page:1,color:'yellow',rect:[10,20,30,40],createdAt:'2026-01-01',comments:[]});
const data=(id:string)=>JSON.stringify({version:1,fingerprint:'A',unknown:true,annotations:[note(id)]});
const setup=async(h=testHost())=>{
  const session=getPdfReviewSession(h.port,path);
  await session.load();session.setFingerprint('A');return {...h,session};
};
describe('workspace sidecar writer',()=>{
  it('serializes edits during a save, participates in Save All and hash-chains the snapshots',async()=>{
    const {session,port,disk}=await setup(), write=port.write!, first=deferred<void>();
    const spy=vi.spyOn(port,'write').mockImplementationOnce(async(...args)=>{await first.promise;await write(...args);});
    session.replace([note('one')]);await vi.waitFor(()=>expect(spy).toHaveBeenCalledTimes(1));
    session.replace([note('two')]);expect(documentSaveParticipants(port).canClose()).toBe(false);first.resolve();
    await documentSaveParticipants(port).save();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]![2]).toBe(await sha256(spy.mock.calls[0]![1]));
    expect(parsePdfReview(new TextDecoder().decode(disk.get(side))).annotations).toEqual([note('two')]);
    expect(documentSaveParticipants(port).canClose()).toBe(true);
    expect(getPdfReviewSession(port,path)).toBe(session);
  });
  it('does not replay an append/publish after a lost ACK; reconciles even after a second disconnect',async()=>{
    const {session,port}=await setup(),write=port.write!;
    const spy=vi.spyOn(port,'write').mockImplementationOnce(async(...args)=>{await write(...args);throw new Error('lost ACK');});
    vi.spyOn(port,'readOptional').mockRejectedValueOnce(new Error('offline'));
    session.replace([note('mine')]);await expect(session.save()).rejects.toThrow('offline');
    expect(session.getSnapshot().dirty).toBe(true);
    await session.save();expect(spy).toHaveBeenCalledTimes(1);expect(session.getSnapshot().dirty).toBe(false);
  });
  it('permits only one of two concurrent authors, pins overwrite consent to the conflicting hash',async()=>{
    const {port,session:a,disk}=await setup(),b=new PdfReviewSession(port,path);await b.load();b.setFingerprint('A');
    a.replace([note('first')]);b.replace([note('second')]);
    const results=await Promise.allSettled([a.save(),b.save()]);
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    const loser=a.getSnapshot().conflict?a:b;
    expect(loser.getSnapshot().dirty).toBe(true);
    disk.set(side,utf8(data('third')));
    await expect(loser.keepLocalChanges()).rejects.toThrow();expect(loser.getSnapshot().conflict).toBe(true);
    expect(new TextDecoder().decode(disk.get(side))).toBe(data('third'));
    await loser.keepLocalChanges();expect(loser.getSnapshot().dirty).toBe(false);
  });
  it('reload is explicit and undo restores the local thread and its original fingerprint',async()=>{
    const {session,disk}=await setup();disk.set(side,utf8(data('theirs').replace('"A"','"B"')));
    session.replace([note('mine')]);await expect(session.save()).rejects.toThrow();
    await session.reloadFromHost();expect(session.layoutChanged).toBe(true);
    session.undo();await session.save();
    expect(session.getSnapshot().data).toMatchObject({fingerprint:'A',annotations:[note('mine')]});
    session.redo();await session.save();expect(session.getSnapshot().data.unknown).toBe(true);
  });
  it.each(['{broken','{"version":2,"annotations":[]}'])('protects unreadable or newer data at load AND conflict: %s',async raw=>{
    const h=testHost();h.disk.set(side,utf8(raw));
    const {session}=await setup(h);session.replace([note('x')]);
    expect(session.getSnapshot().readOnly).toBe(true);expect(new TextDecoder().decode(h.disk.get(side))).toBe(raw);
    const other=await setup();other.disk.set(side,utf8(raw));other.session.replace([note('x')]);
    await expect(other.session.save()).rejects.toThrow();await other.session.keepLocalChanges();
    expect(other.session.getSnapshot().readOnly).toBe(true);
    expect(new TextDecoder().decode(other.disk.get(side))).toBe(raw);
  });
  it('never moves coordinates/fingerprint on a recompile or exports until confirmed',async()=>{
    const {session}=await setup();session.replace([note('a')]);await session.save();session.setFingerprint('B');
    session.replace([]);expect(session.getSnapshot().data).toMatchObject({fingerprint:'A',annotations:[note('a')]});
    await expect(session.exportPdf(new Uint8Array())).rejects.toThrow('layout');
    session.confirmCurrentLayout();await session.save();expect(session.getSnapshot().data).toMatchObject({fingerprint:'B',annotations:[note('a')]});
  });
  it('does not route stale work to a second host with the same path',async()=>{
    const {session,port,leave}=await setup();const write=vi.spyOn(port,'write');
    session.replace([note('old')]);leave();await expect(session.save()).rejects.toThrow();expect(write).not.toHaveBeenCalled();
  });
  it('without CAS, an editable local-export draft is never reported saved in the workspace',async()=>{
    const h=testHost();h.port.write=undefined;const {session}=await setup(h);session.replace([note('local')]);
    await expect(session.save()).rejects.toThrow('blocked');expect(session.getSnapshot().dirty).toBe(true);expect(h.disk.size).toBe(0);
  });
  it('workspace PDF export compares the inspected destination and preserves the original PDF',async()=>{
    const {PDFDocument}=await import('pdf-lib'),pdf=await PDFDocument.create();pdf.addPage();const base=await pdf.save();
    const {session,disk,port}=await setup();disk.set(path,base);disk.set('source.annotated.pdf',utf8('old'));
    const write=vi.spyOn(port,'write');
    const conflict=await session.savePdf(base).catch((e:unknown)=>e);expect(conflict).toBeInstanceOf(PdfDestinationConflict);
    expect(write).not.toHaveBeenCalled();await session.savePdf(base,(conflict as PdfDestinationConflict).hash);
    expect(write.mock.calls[0]?.[0]).toBe('source.annotated.pdf');expect(disk.get(path)).toBe(base);
  });
});
it('a stale compiled proxy resolving late cannot approve its fingerprint for a newer paper',async()=>{
  const {session}=await setup(),old=session.beginLayout(),next=session.beginLayout();
  session.setFingerprint('new',next);session.setFingerprint('old',old);session.importEmbedded(JSON.parse(data('old')),old);
  expect(session.getSnapshot()).toMatchObject({fingerprint:'new',data:{annotations:[]}});
});
it('failed sidecar load allows a non-destructive retry only after the host record is repaired',async()=>{
  const h=testHost();h.disk.set(side,utf8('{unreadable'));
  const {session}=await setup(h);await expect(session.retrySidecar()).rejects.toThrow();
  h.disk.set(side,utf8(data('repaired')));await session.retrySidecar();
  expect(session.getSnapshot()).toMatchObject({readOnly:false,data:{unknown:true,annotations:[note('repaired')]}});
});
