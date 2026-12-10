import {it,expect,vi} from 'vitest';
const entered=vi.hoisted(()=>vi.fn());
vi.mock('../MermaidFenceBlock',()=>{entered('mermaid');return {MermaidFenceBlock:()=>null};});
vi.mock('../VisualAnswerView',()=>{entered('answer');return {VisualAnswerView:()=>null};});
vi.mock('../GenerativeWidgetView',()=>{entered('genui');return {GenerativeWidgetView:()=>null};});
vi.mock('../FigureSandboxFrame',()=>{entered('figure');return {FigureSandboxFrame:()=>null};});
vi.mock('../LiveResourceBinding',()=>{entered('resource');return {LiveResourceBinding:()=>null};});

it('registration evaluates no renderer; a requested loader resolves exactly one default component',async()=>{
  const api=await import('../index');
  expect(entered).not.toHaveBeenCalled();
  for(const [name,load] of [['answer',api.loadVisualAnswerView],['mermaid',api.loadMermaidFenceBlock],
    ['figure',api.loadFigureSandboxFrame],['genui',api.loadGenerativeWidgetView],['resource',api.loadLiveResourceBinding]] as const){
    entered.mockClear();expect((await load()).default).toBeTypeOf('function');
    expect(entered.mock.calls).toEqual([[name]]);
  }
});
