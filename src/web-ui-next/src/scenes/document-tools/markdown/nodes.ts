import type { Node as PMNode } from '@tiptap/pm/model';
import type { MarkdownDocument } from '@/domains/document-tools/MarkdownDocument';
import { imageResource, relativeImagePath } from '@/domains/document-tools/images';
import { serializeMarkdownFrontmatter } from '@/domains/document-tools/markdown/markdownFrontmatter';

export async function documentNodes(owner: MarkdownDocument) {
  const { Node } = await import('@tiptap/core');
  function sourceNode(name: string, inline: boolean, fields: Record<string,unknown>, value: (n: PMNode)=>string) {
    return Node.create({
      name, group:inline ? 'inline' : 'block', inline, atom:true, selectable:true,
      addAttributes: () => Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,{default:v,rendered:false}])),
      // Never insert source HTML or arbitrary attributes into the DOM, including clipboard HTML.
      renderHTML: ({node}) => [inline ? 'span' : 'pre', {'data-slot':'markdown-source-atom'}, value(node)],
      addNodeView: () => ({node}) => {
        const dom = document.createElement(inline ? 'span' : 'pre');
        dom.dataset.slot = 'markdown-source-atom'; dom.contentEditable='false';
        const raw = value(node); dom.textContent=raw;
        dom.title='Preserved source · edit in source mode';
        let alive=true;
        if (name==='inlineMath' || node.attrs.kind==='math') {
          const math = raw.match(/^(\$+)([\s\S]*?)\1$/);
          if (math) void Promise.all([import('katex'),import('katex/dist/katex.min.css')]).then(([{default:katex}]) => {
            if (alive) katex.render(math[2]!.trim(),dom,{displayMode:!inline,trust:false,throwOnError:false,output:'htmlAndMathml'});
          }).catch(() => { if (alive) dom.textContent=raw; });
        }
        return { dom, destroy(){ alive=false; } };
      },
    });
  }
  const image = Node.create({
    name:'markdownImage',group:'inline',inline:true,atom:true,
    addAttributes: () => ({src:{default:''},alt:{default:''},title:{default:null}}),
    parseHTML: () => [{tag:'img[src]'}],
    renderHTML: ({node}) => ['span',{'data-slot':'markdown-image-label'}, String(node.attrs.alt || node.attrs.src)],
    addNodeView: () => ({node}) => {
      const dom=document.createElement('span');
      dom.contentEditable='false'; dom.dataset.slot='markdown-image';
      const alt=String(node.attrs.alt || node.attrs.src || 'Image'); dom.textContent=alt;
      const abort = new AbortController(); let url='';
      void (async () => {
        const path=relativeImagePath(owner.host,owner.path,String(node.attrs.src));
        const resource=await imageResource(owner.host,path,abort.signal);
        if (abort.signal.aborted) { URL.revokeObjectURL(resource.url); return; }
        url=resource.url;
        const img=document.createElement('img'); img.alt=alt; img.src=url;
        if (typeof node.attrs.title==='string') img.title=node.attrs.title;
        dom.replaceChildren(img);
      })().catch(error => { if (!abort.signal.aborted) dom.title=String(error); });
      return {dom,destroy(){ abort.abort(); if(url) URL.revokeObjectURL(url); }};
    },
  });
  return [image,sourceNode('inlineMath',true,{markdown:''},n => String(n.attrs.markdown)),
    sourceNode('rawHtmlInline',true,{html:''},n => String(n.attrs.html)),
    sourceNode('rawHtmlBlock',false,{html:''},n => String(n.attrs.html)),
    sourceNode('renderOnlyBlock',false,{markdown:'',kind:'markdown'},n => String(n.attrs.markdown)),
    sourceNode('frontmatter',false,{bom:false,delimiter:'---',yaml:'',openingLineEnding:'\n',closingLineEnding:'\n',contentLineEnding:'',bodyPrefix:''},
      n => serializeMarkdownFrontmatter({bom:n.attrs.bom===true,delimiter:n.attrs.delimiter,yaml:n.attrs.yaml,openingLineEnding:n.attrs.openingLineEnding,
        contentLineEnding:n.attrs.contentLineEnding,closingLineEnding:n.attrs.closingLineEnding}))];
}
