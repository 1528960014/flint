import {describe,it,expect} from 'vitest';
import fixtures from '../../../../../shared/generative-ui/contract-fixtures.json';
import examples from '../../../../../shared/generative-ui/examples.json';
import {genUICatalog,preflightGenUIApp} from './genUIContract';
import {compileOpenUI,renderOpenUI,planAction,type OpenNode} from './genUIOpenUI';
import {recordedGenUIState} from './genUIState';
const lib=genUICatalog.libraries['openui.v1']!;
describe('archive contracts and lang-core',()=>{
  it.each(fixtures)('$name agrees with the product validator',f=>{expect(preflightGenUIApp(f.app).accepted).toBe(f.valid);});
  it('evaluates product expressions without installing a React renderer, preserving zero and recorded defaults',async()=>{
    const app=examples.ledger;
    const p=await compileOpenUI(app.source.content,genUICatalog.libraries[app.libraryId]!);
    const tree=renderOpenUI(p,{total:0});
    expect((tree.props.children as OpenNode[])[1]?.props.text).toBe('0');
    const prog=await compileOpenUI('root = Col([Text(@Join(["a","b"], ", "))])',lib);
    expect((renderOpenUI(prog,{}).props.children as OpenNode[])[0]?.props.text).toBe('a, b');
    expect(recordedGenUIState(app as Parameters<typeof recordedGenUIState>[0],{total:null}).total).toBeNull();
  });
  it('plans local writes in order and exposes only typed user actions, never a tool dispatcher',async()=>{
    const prog=await compileOpenUI('root = Col([Button("Save", Action([@Set($n,2), @ToAssistant("OK")]))])',lib);
    const plan=(renderOpenUI(prog,{n:0}).props.children as OpenNode[])[0]!.action!;
    expect(planAction(plan,prog,{n:0},{n:0})).toEqual({values:{n:2},actions:[{type:'follow-up',prompt:'OK'}]});
    expect(()=>planAction({steps:[{type:'run',statementId:'other',refType:'mutation'}]},prog,{n:0},{})).toThrow();
  });
  it.each(['root = Col([Text("incomplete")','root = Col([NotInLibrary("x")])','root = Col([missingRef])',
    'root = Col([Text("safe")])\nq = Query("server","run",{})'])('diagnoses truncated, unknown, unresolved and connector documents',async source=>{
    await expect(compileOpenUI(source,lib)).rejects.toThrow();
  });
});
