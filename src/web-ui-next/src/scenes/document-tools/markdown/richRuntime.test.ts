import type {Editor} from '@tiptap/core';
import {expect,it,vi} from 'vitest';
import {MarkdownDocument} from '@/domains/document-tools/MarkdownDocument';
import {testHost,cryptoForTests} from '@/domains/document-tools/testHost';
import {mountRich} from './richRuntime';
cryptoForTests();
it('mounts real ProseMirror: unedited source exact; one block edit leaves all other source intervals untouched',async()=>{
  const raw=['---','unknown: "01" # keep','---','','SETEXT','======','','+ [x] Task','+ [ ] More','','a soft','wrap','','<details><summary>More</summary>','','Contents','','</details>','','| a | b |','| :- | -: |','| x | y |','','$$','E=mc^2','$$','','<script>raw()</script>','','Edit me','',''].join('\r\n');
  const owner=new MarkdownDocument(testHost().port,'chapter.md',raw);
  const element=document.createElement('div');document.body.append(element);
  const crash=vi.fn(),abort=new AbortController(),runtime=await mountRich(element,owner,false,abort.signal,crash);
  try {
    const dom=element.querySelector<HTMLElement & {editor:Editor}>('[contenteditable=true]')!;
    expect(dom).not.toBeNull();expect(element.querySelector('script')).toBeNull();
    const ed=dom.editor, ids=ed.getJSON().content!.map(n=>n.attrs?.blockId);
    expect(new Set(ids).size).toBe(ids.length);expect(owner.getSnapshot()).toMatchObject({dirty:false,source:raw});
    const pos=ed.state.doc.content.size-1;
    ed.view.dispatch(ed.state.tr.insertText('!',pos));
    expect(crash.mock.calls).toEqual([]);expect(owner.getSnapshot().source).toBe(raw.replace('Edit me','Edit me!'));
    expect(ed.getJSON().content!.map(n=>n.attrs?.blockId)).toEqual(ids);
    ed.commands.undo();expect(owner.getSnapshot().source).toBe(raw);expect(owner.getSnapshot().dirty).toBe(false);
    // A disk change while clean replaces the real schema, not just the textarea.
    owner.externalChange('Next');expect(ed.getText()).toBe('Next');expect(crash).not.toHaveBeenCalled();
  } finally {abort.abort();runtime.destroy();element.remove();}
});
it('uses relative images from the original host and revokes the object URL on destroy',async()=>{
  const h=testHost(),read=vi.spyOn(h.port,'read').mockResolvedValue(Uint8Array.of(137,80,78,71,13,10,26,10));
  const create=vi.fn(()=> 'blob:test'),revoke=vi.fn();Object.defineProperties(URL,{createObjectURL:{configurable:true,value:create},revokeObjectURL:{configurable:true,value:revoke}});
  const owner=new MarkdownDocument(h.port,'chapters/intro.md','![Plot](../media/plot.png)');
  const el=document.createElement('div'),abort=new AbortController(),controller=await mountRich(el,owner,false,abort.signal,vi.fn());
  try{await vi.waitFor(()=>expect(el.querySelector('img')?.src).toBe('blob:test'));expect(read.mock.calls[0]![0]).toBe('media/plot.png');}
  finally{abort.abort();controller.destroy();}
  expect(revoke).toHaveBeenCalledWith('blob:test');
});
it('retains block identities across a source-mode edit, including moved and unchanged blocks',async()=>{
  const doc=new MarkdownDocument(testHost().port,'doc.md','# TITLE\n\nBody\n\nThird'),el=document.createElement('div');
  const ids=()=>el.querySelector<HTMLElement & {editor:Editor}>('.tiptap')!.editor.getJSON().content!.map(n=>n.attrs?.blockId);
  const abort=new AbortController(),a=await mountRich(el,doc,false,abort.signal,vi.fn()),before=ids();abort.abort();a.destroy();
  doc.edit('Third\n\nChanged\n\n# TITLE');
  const again=new AbortController(),b=await mountRich(el,doc,false,again.signal,vi.fn());
  try{expect(ids()).toEqual([before[2],before[1],before[0]]);}finally{again.abort();b.destroy();}
});
it('toggles a native details at document position zero without regenerating neighboring source',async()=>{
  const raw='<details><summary>Read more</summary>\n\nText\n\n</details>\n\nNeighbor __kept__';
  const owner=new MarkdownDocument(testHost().port,'a.md',raw),el=document.createElement('div'),crash=vi.fn();
  const abort=new AbortController(),r=await mountRich(el,owner,false,abort.signal,crash);
  try{
    const details=el.querySelector('details')!;
    expect(details.querySelector('summary')?.textContent).toBe('Read more');
    details.open=true;details.dispatchEvent(new Event('toggle'));
    expect(crash.mock.calls).toEqual([]);
    expect(owner.getSnapshot().source).toMatch(/^<details open>/);
    expect(owner.getSnapshot().source.endsWith('Neighbor __kept__')).toBe(true);
  }finally{abort.abort();r.destroy();}
});
it.each(['\uFEFFFirst','\uFEFF---\r\nextra: 01\r\n---\r\n\r\nFirst'])('retains a UTF-8 BOM outside the first edited body block: %s',async raw=>{
  const doc=new MarkdownDocument(testHost().port,'a.md',raw),el=document.createElement('div'),crash=vi.fn();
  const abort=new AbortController(),controller=await mountRich(el,doc,false,abort.signal,crash);
  try{
    const editor=el.querySelector<HTMLElement & {editor:Editor}>('.tiptap')!.editor;
    editor.view.dispatch(editor.state.tr.insertText('!',editor.state.doc.content.size-1));
    expect(crash.mock.calls).toEqual([]);expect(doc.getSnapshot().source).toBe(raw+'!');
  }finally{abort.abort();controller.destroy();}
});
