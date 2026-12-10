import {expect,it,vi} from 'vitest';
import {loadPlanYaml,parsePlan,planBuildFor} from './plan';
import {MarkdownDocument} from './MarkdownDocument';
import {cryptoForTests,deferred,testHost} from './testHost';
cryptoForTests();
const text='---\r\nname: Mission\r\nunknown: 42 # keep\r\ntodos:\r\n  - id: a\r\n    content: first # keep comment\r\n    status: pending\r\n    extra: untouched\r\n---\r\n\r\nBody  \r\n';
it('changes a single todo scalar without regenerating the body, CRLF, comments or unknown fields',async()=>{
  const yaml=await loadPlanYaml(),plan=parsePlan(text,yaml);
  const changed=plan.update({kind:'set',index:0,field:'content',value:'x: [#]'});
  expect(changed).toBe(text.replace('first #','"x: [#]" #'));
  const added=parsePlan(changed,yaml).update({kind:'add'});
  expect(parsePlan(added,yaml).todos).toHaveLength(2);expect(added).toContain('extra: untouched');expect(added.endsWith(plan.body)).toBe(true);
});
it.each(['---\r\nname: [\r\n---\r\nuntouched','---\nname: unclosed','---\ntodos: wrong\n---\nBody'])('keeps broken YAML in one source buffer and blocks build: %s',async raw=>{
  const save=vi.fn(),dispatch=vi.fn(),owner=new MarkdownDocument(testHost().port,'a.plan.md',raw,save);
  await expect(planBuildFor(owner).run('s',dispatch)).rejects.toThrow();
  expect(owner.getSnapshot().source).toBe(raw);expect(save).not.toHaveBeenCalled();expect(dispatch).not.toHaveBeenCalled();
});
it('dispatches once only after the exact saved revision; two panes share the build lock',async()=>{
  const ack=deferred<void>(),save=vi.fn(()=>ack.promise),dispatch=vi.fn(async()=>{});
  const owner=new MarkdownDocument(testHost().port,'a.plan.md',text,save);owner.edit(text+'!');
  const a=planBuildFor(owner),first=a.run('session',dispatch);
  await planBuildFor(owner).run('session',dispatch);await vi.waitFor(()=>expect(save).toHaveBeenCalledOnce());
  expect(dispatch).not.toHaveBeenCalled();ack.resolve();await first;
  await a.run('session',dispatch);expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({source:text+'!',sessionId:'session',path:'a.plan.md',revision:1}));
});
it('failed save and typing during save never mark a plan built',async()=>{
  const ack=deferred<void>(),save=vi.fn(()=>ack.promise),dispatch=vi.fn();
  const owner=new MarkdownDocument(testHost().port,'a.plan.md',text,save);owner.edit(text+'!');
  const build=planBuildFor(owner),first=build.run('s',dispatch);
  await vi.waitFor(()=>expect(save).toHaveBeenCalled());owner.edit(text+'!!');ack.resolve();
  await expect(first).rejects.toThrow('changed');expect(owner.getSnapshot().dirty).toBe(true);
  save.mockRejectedValueOnce(new Error('denied'));await expect(build.run('s',dispatch)).rejects.toThrow('denied');
  expect(build.getSnapshot().built).toBeUndefined();expect(dispatch).not.toHaveBeenCalled();
});
