import {act} from 'react';
import {expect,it,vi} from 'vitest';
import {deferred,testHost} from '@/domains/document-tools/testHost';
import {viewHarness} from '../testView';
const spies=vi.hoisted(()=>({getDocument:vi.fn(),exportLoaded:vi.fn(),text:vi.fn(),cancelText:vi.fn()}));
vi.mock('pdfjs-dist',()=>({getDocument:spies.getDocument,GlobalWorkerOptions:{},PermissionFlag:{COPY:16},PasswordResponses:{INCORRECT_PASSWORD:2},
  TextLayer:class{render=spies.text;cancel=spies.cancelText;}}));
vi.mock('pdf-lib',()=>{spies.exportLoaded();throw new Error('Reader touched PDF export engine');});
const view=viewHarness();
function fixture(copy=true){
  const cancel=vi.fn(),cleanup=vi.fn(),destroy=vi.fn(async()=>{}),raster=vi.fn(()=>({promise:new Promise<void>(()=>{}),cancel}));
  const getPage=vi.fn(async()=>({rotate:0,cleanup,render:raster,streamTextContent:vi.fn(),
    getViewport:({scale,rotation=0}:{scale:number;rotation?:number})=>({scale,width:(rotation%180?400:200)*scale,
      height:(rotation%180?200:400)*scale,userUnit:1,convertToViewportPoint:(x:number,y:number)=>[x,y]})}));
  const doc={numPages:6,fingerprints:['A'],getPermissions:async()=>copy?null:[],getPage};
  return {doc,getPage,cancel,cleanup,raster,destroy,task:{promise:Promise.resolve(doc),destroy,onPassword:vi.fn()}};
}
it('loads reader/worker without export; rasterizes only near pages, cancels render/text and destroys the owner on switch',async()=>{
  const {PdfReader}=await import('./PdfReader'),observed:IntersectionObserverCallback[]=[];
  vi.stubGlobal('IntersectionObserver',class{constructor(fn:IntersectionObserverCallback){observed.push(fn);}observe(){}unobserve(){}disconnect(){}});
  const a=fixture(),b=fixture(false);
  spies.getDocument.mockReturnValueOnce(a.task).mockReturnValueOnce(b.task);
  const h=testHost(),first=Uint8Array.of(1),second=Uint8Array.of(2);
  const v=await view(<PdfReader host={h.port} path="test.pdf" bytes={first}/>);
  await act(async()=>{await vi.waitFor(()=>expect(spies.getDocument).toHaveBeenCalled());});
  await vi.waitFor(()=>expect(a.raster).toHaveBeenCalledTimes(1));expect(observed.length).toBe(1);
  expect(a.getPage.mock.calls).toEqual([[1]]);
  await act(async()=>{observed[0]!([{target:v.el.querySelector('[data-page="4"]')!,isIntersecting:true} as IntersectionObserverEntry],{} as IntersectionObserver);});
  expect(a.getPage.mock.calls).toEqual([[1],[4]]);
  const input=spies.getDocument.mock.calls[0]![0];expect(input.data).not.toBe(first);expect(input.isEvalSupported).toBe(false);
  expect(input.CMapReaderFactory).toBeTypeOf('function');
  const textCalls=spies.text.mock.calls.length;
  await v.render(<PdfReader host={h.port} path="test.pdf" bytes={second}/>);
  await vi.waitFor(()=>expect(b.getPage).toHaveBeenCalledOnce());
  expect(spies.text).toHaveBeenCalledTimes(textCalls);expect(v.el.textContent).toContain('copying is restricted');
  expect(a.cancel).toHaveBeenCalledTimes(2);expect(a.cleanup).toHaveBeenCalledTimes(2);expect(a.destroy).toHaveBeenCalledOnce();
  expect(spies.cancelText).toHaveBeenCalledTimes(2);
  await v.close();expect(b.destroy).toHaveBeenCalledOnce();expect(b.cancel).toHaveBeenCalledOnce();expect(spies.exportLoaded).not.toHaveBeenCalled();
}, 15_000);
it('releases a password-blocked loading task even before a PDFDocumentProxy exists',async()=>{
  const {PdfReader}=await import('./PdfReader'),f=fixture(),gate=deferred<typeof f.doc>();
  f.task.promise=gate.promise;spies.getDocument.mockReturnValue(f.task);
  const v=await view(<PdfReader host={testHost().port} path="locked.pdf" bytes={Uint8Array.of(1)}/>);
  await vi.waitFor(()=>expect(f.task.onPassword).not.toHaveProperty('mock'));
  const unlock=vi.fn();
  await act(async()=>{f.task.onPassword(unlock,2);});
  expect(v.el.querySelector('input[type=password]')).not.toBeNull();expect(v.el.textContent).toContain('Incorrect password');
  await v.close();expect(f.destroy).toHaveBeenCalledOnce();
}, 15_000);
it('looks up packed CMaps and standard fonts by bundled local URLs, not a CDN or one inlined asset blob',async()=>{
  const {localPdfResources:r}=await import('./readerEngine');
  const fetcher=vi.fn(async(_url:string)=>new Response(new Uint8Array([1,2,3])));
  vi.stubGlobal('fetch',fetcher);
  expect((await new r.CMapReaderFactory().fetch({name:'Adobe-Japan1-UCS2'})).isCompressed).toBe(true);
  await new r.StandardFontDataFactory().fetch({filename:'LiberationSans-Regular.ttf'});
  expect(fetcher.mock.calls.map(c=>c[0])).toEqual([expect.stringContaining('Adobe-Japan1-UCS2'),expect.stringContaining('LiberationSans-Regular')]);
  for(const [url] of fetcher.mock.calls)expect(url).not.toMatch(/^(?:data:|https?:\/\/)/);
  await expect(new r.StandardFontDataFactory().fetch({filename:'../../other'})).rejects.toThrow('Unknown');
}, 15_000);
