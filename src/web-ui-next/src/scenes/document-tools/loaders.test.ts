import { expect, it, vi } from 'vitest';
const loaded=vi.hoisted(()=>vi.fn((name:string)=>{throw new Error('Unexpected eager engine: '+name);}));
vi.mock('pdfjs-dist',()=>loaded('reader'));
vi.mock('pdf-lib',()=>loaded('export'));
vi.mock('@tiptap/core',()=>loaded('rich editor'));
vi.mock('yaml',()=>loaded('YAML'));
vi.mock('katex',()=>loaded('math'));
it('exports independent React.lazy loaders; discovery, export controls & source surfaces do not evaluate engines',async()=>{
  const registry=await import('./index');
  expect(Object.keys(registry.documentToolLoaders).sort()).toEqual(['annotatedExport','image','latex','mEditor','pdfReader','pdfReview','plan']);
  for(const load of Object.values(registry.documentToolLoaders)) expect((await load()).default).toBeTypeOf('function');
  expect((await registry.loadAnnotatedExportEngine()).exportReviewedPdf).toBeTypeOf('function');
  expect(loaded).not.toHaveBeenCalled();
}, 15_000);
