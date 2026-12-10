import {act,createRef} from 'react';
import {expect,it,vi} from 'vitest';
import {MarkdownDocument} from '@/domains/document-tools/MarkdownDocument';
import {testHost} from '@/domains/document-tools/testHost';
import {MEditor,type MEditorHandle} from './markdown/MEditor';
import {LatexWorkspaceView} from './LatexWorkspaceView';
import {PlanViewer} from './PlanViewer';
import {ImageViewer} from './ImageViewer';
import {viewHarness} from './testView';
const view=viewHarness();
it('bad plan YAML opens as exact editable source, disables Build and refuses a destructive rich projection',async()=>{
  const raw='---\r\nname: [\r\n---\r\n  \r\nBody',doc=new MarkdownDocument(testHost().port,'a.plan.md',raw);
  const v=await view(<PlanViewer document={doc} onBuild={vi.fn()} sessionId="x"/>);
  await act(async()=>{await vi.dynamicImportSettled();});
  expect(v.el.querySelector('textarea')?.value).toBe(raw.replaceAll('\r\n','\n'));
  expect([...v.el.querySelectorAll('button')].find(b=>b.textContent==='Build plan')?.disabled).toBe(true);
  expect(doc.getSnapshot()).toMatchObject({source:raw,dirty:false});
});
it('source selection and gotoLine address CRLF without marking the document dirty',async()=>{
  const doc=new MarkdownDocument(testHost().port,'a','a\r\nbold here\r\nc'),ref=createRef<MEditorHandle>();
  const v=await view(<MEditor ref={ref} document={doc} initialMode="edit"/>);
  await act(async()=>{ref.current!.gotoLine(2);});expect(ref.current?.getSelection()).toBe('bold here');
  expect(v.el.querySelector('textarea')).toBe(document.activeElement);expect(doc.getSnapshot().dirty).toBe(false);
});
it('shows TeX diagnostics from its own compiler and never enables a local fallback for remote source',async()=>{
  const h=testHost(),owner=new MarkdownDocument(h.port,'main.tex','source');
  const unsupported=await view(<LatexWorkspaceView document={owner}/>);
  expect(unsupported.el.textContent).toContain('will not be compiled on this device');
  expect([...unsupported.el.querySelectorAll('button')].find(b=>b.textContent==='Compile')?.disabled).toBe(true);
  const h2=testHost();h2.port.compile=vi.fn(async(_path,_engine,log)=>{log('Searching PATH');throw new Error('TeX Live not installed');});
  const doc=new MarkdownDocument(h2.port,'doc.tex','saved');await unsupported.render(<LatexWorkspaceView document={doc}/>);
  await act(async()=>{[...unsupported.el.querySelectorAll('button')].find(b=>b.textContent==='Compile')?.click();});
  expect(unsupported.el.querySelector('[role=log]')?.textContent).toMatch(/Searching PATH[\s\S]*TeX Live not installed/);
  expect(unsupported.el.querySelector('canvas')).toBeNull();
});
it('rejects text mislabeled as an image rather than rendering binary/text garbage',async()=>{
  const h=testHost();h.disk.set('bad.png',new TextEncoder().encode('<html>not image data</html>'));
  const v=await view(<ImageViewer host={h.port} path="bad.png"/>);
  expect(v.el.querySelector('[role=alert]')?.textContent).toContain('invalid image');expect(v.el.querySelector('img')).toBeNull();
  expect(v.el.textContent).not.toContain('<html>');
});
