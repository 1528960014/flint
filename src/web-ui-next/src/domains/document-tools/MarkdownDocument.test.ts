import {expect,it,vi} from 'vitest';
import {MarkdownDocument,applyTextareaEdit,sourceOffset} from './MarkdownDocument';
import {documentSaveParticipants} from './saveParticipants';
import {deferred,testHost,utf8,cryptoForTests} from './testHost';
cryptoForTests();
it('preserves unaffected mixed line endings and offsets used by rewrite/go-to-line',()=>{
  expect(applyTextareaEdit('A\r\nB\nC\r\n','A\nXY\nC\n')).toBe('A\r\nXY\nC\r\n');
  expect(sourceOffset('A\r\nBCD',4)).toBe(5);
});
it('protects a dirty draft on disk change, requires consent to save against the observed version',async()=>{
  const h=testHost();h.disk.set('a.md',utf8('one'));const d=await MarkdownDocument.open(h.port,'a.md');
  d.edit('local');h.disk.set('a.md',utf8('theirs'));d.externalChange('theirs');
  expect(d.getSnapshot()).toMatchObject({source:'local',external:{source:'theirs'},dirty:true});
  await expect(d.save()).rejects.toThrow();d.resolveExternal('keep');await d.save();
  expect(new TextDecoder().decode(h.disk.get('a.md'))).toBe('local');expect(d.getSnapshot().dirty).toBe(false);
  d.externalChange('new');expect(d.getSnapshot().source).toBe('new');
});
it('markSaved/save receipt cannot clear later typing or stale close consent',async()=>{
  const gate=deferred<void>(),save=vi.fn(()=>gate.promise),host=testHost().port;
  const owner=new MarkdownDocument(host,'a','saved',save),group=documentSaveParticipants(host);
  owner.edit('in-flight');const revision=group.getSnapshot().revision,writing=owner.save();owner.edit('new');
  expect(()=>group.discard(revision)).toThrow();expect(()=>group.release(owner)).toThrow();
  gate.resolve();await writing;expect(owner.getSnapshot().dirty).toBe(true);owner.markSaved('in-flight');
  expect(group.canClose()).toBe(false);group.discard(group.getSnapshot().revision);
  expect(owner.getSnapshot().source).toBe('in-flight');expect(group.canClose()).toBe(true);group.release(owner);
});
