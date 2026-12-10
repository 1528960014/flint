import type { JSONContent } from '@tiptap/core';
import type { Slice as PMSlice } from '@tiptap/pm/model';
import type { MarkdownDocument } from '@/domains/document-tools/MarkdownDocument';
import type { RewriteTarget } from '@/domains/document-tools/inlineAi';
import { observe } from '@/domains/document-tools/observable';
import { SourceLedger } from '@/domains/document-tools/markdown/sourceLedger';
import { markdownToEditableTiptapDoc, tiptapDocToMarkdown } from '@/domains/document-tools/markdown/tiptapMarkdown';
import { detailsExtensions } from './details';
import { markdownClipboard } from './clipboard';
import { markdownExtensions } from './schemaHelpers';
import { documentNodes } from './nodes';
import './rich.css';

export interface RichController {
  destroy(): void;
  selection(): RewriteTarget;
  format(mark: 'bold'|'italic'|'strike'): void;
  focus(): void;
}
function markdownOfSlice(slice: PMSlice) {
  const content: JSONContent[] = slice.content.toJSON() ?? [];
  const nodes = slice.content.firstChild?.isInline ? [{type:'paragraph',content}] : content;
  return tiptapDocToMarkdown({type:'doc',content:nodes});
}
export async function mountRich(element: HTMLElement, owner: MarkdownDocument, readOnly: boolean,
  signal: AbortSignal, fallback: (e: unknown) => void): Promise<RichController> {
  const [{ Editor }, {default:StarterKit}, {default:Link}, details,
    {default:TaskList}, {default:TaskItem}, {Slice}, helpers, atoms, clipboard] = await Promise.all([
    import('@tiptap/core'),import('@tiptap/starter-kit'),import('@tiptap/extension-link'),
    detailsExtensions(),import('@tiptap/extension-task-list'),import('@tiptap/extension-task-item'),
    import('@tiptap/pm/model'),markdownExtensions(),documentNodes(owner),markdownClipboard(),
  ]);
  signal.throwIfAborted(); owner.host.assertCurrent();
  let projected=owner.getSnapshot().source, ledger=new SourceLedger(projected,owner);
  let plainPaste = false;
  const editor=new Editor({
    element,editable:!readOnly,enableContentCheck:true,injectCSS:false,content:ledger.content,
    extensions:[StarterKit.configure({link:false,trailingNode:false}), Link.extend({
      addAttributes(){return {...this.parent?.(),title:{default:null}};}
    }).configure({openOnClick:false,autolink:false,linkOnPaste:false}),
      TaskList,TaskItem.configure({nested:true}),...details,...helpers,...atoms],
    onContentError({error}) { throw error; },
    editorProps:{
      attributes:{'data-slot':'rich-markdown-canvas','role':'textbox','aria-multiline':'true','aria-label':'Rich Markdown'},
      handleClick: (_view,_pos,event) => { if ((event.target as Element)?.closest('a')) { event.preventDefault(); return true; } return false; },
      clipboardTextSerializer:markdownOfSlice,
      handleDOMEvents: {
        paste: () => { plainPaste = false; return false; },
        copy(view, event) {
          if (!event.clipboardData || view.state.selection.empty) return false;
          const md=markdownOfSlice(view.state.selection.content());
          event.clipboardData.setData('text/markdown',md);
          event.clipboardData.setData('text/plain',md);
          event.preventDefault();
          return true;
        },
      },
      clipboardTextParser(text, context, plain, view) {
        plainPaste = plain;
        return clipboard.parseMarkdownClipboardText(text, context, plain, view);
      },
      handlePaste(view, event) {
        const plain = plainPaste; plainPaste = false;
        return !view.composing && clipboard.handleMarkdownSourcePaste(view, event, plain);
      },
    },
    onUpdate({editor: ed}) {
      if (signal.aborted || readOnly) return;
      try {
        const source=ledger.serialize(ed.getJSON());
        if (source!==projected) { projected=source; owner.edit(source); }
      } catch (e) { fallback(e); }
    },
  });
  const normalize = (n: JSONContent): JSONContent => {
    const node=editor.schema.nodeFromJSON(n); node.check(); return node.toJSON();
  };
  try {
    ledger.bind(normalize);
    if (ledger.serialize(editor.getJSON())!==projected) throw new Error('Rich import changed the document; use source mode');
  } catch(e) {editor.destroy(); throw e;}
  // Guard imperative PM transactions as well as React rendering/engine initialization.
  const dispatch = editor.view.props.dispatchTransaction!;
  editor.view.setProps({dispatchTransaction(tr) {
    try { dispatch.call(editor.view,tr); } catch(e) { fallback(e); }
  }});
  const off=observe(owner, s=>s.source, next => {
    if (projected===next || signal.aborted) return;
    try {
      projected=next; ledger=new SourceLedger(next,owner).bind(normalize);
      editor.commands.setContent(ledger.content,{emitUpdate:false,errorOnInvalidContent:true});
      if (ledger.serialize(editor.getJSON())!==next) throw new Error('Rich refresh would change the document');
    } catch(e) {fallback(e);}
  });
  return {
    focus:()=>{editor.commands.focus();},
    format(mark){ if (!readOnly) editor.chain().focus().toggleMark(mark).run(); },
    selection(){
      const {from,to}=editor.state.selection, revision=owner.getSnapshot().revision;
      const current=()=> !readOnly && !signal.aborted && !editor.isDestroyed && owner.getSnapshot().revision===revision &&
        editor.state.selection.from===from && editor.state.selection.to===to;
      return {selected:markdownOfSlice(editor.state.selection.content()),current,apply(md) {
        if (!current()) throw new Error('Selection changed');
        const node=editor.schema.nodeFromJSON(markdownToEditableTiptapDoc(md)); node.check();
        editor.view.dispatch(editor.state.tr.replaceSelection(Slice.maxOpen(node.content)).scrollIntoView());
      }};
    },
    destroy(){off();editor.destroy();},
  };
}
