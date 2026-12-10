import type { JSONContent } from '@tiptap/core';
import { markdownToEditableTiptapDoc, sourceRegions, tiptapDocToMarkdown } from './tiptapMarkdown';

type Region = ReturnType<typeof sourceRegions>[number];
type Spelling = { id: string; type?: string; raw: string };
type Signature = { key: string; raw: string };
const spelling = (node: JSONContent) => tiptapDocToMarkdown({ type: 'doc', content: [node] });
const key = (node: JSONContent) => JSON.stringify(node, (k,v) => k === 'blockId' ? undefined : v);
const emptyParagraph = (n: JSONContent) => n.type === 'paragraph' && !n.content?.length;

/** IDs are view metadata, not Markdown comments. Retain exact/moved blocks before
 * assigning old IDs to changed blocks at the same position. Drop history with its owner. */
const identities = new WeakMap<object, Spelling[]>();
function restoreIds(previous: Spelling[], regions: Region[], source: string) {
  const byRaw = new Map<string, Spelling[]>();
  for (const old of previous) {
    const group = byRaw.get(old.raw) ?? [];
    group.push(old); byRaw.set(old.raw,group);
  }
  const used = new Set<string>();
  const matched = regions.map(r => {
    const group = byRaw.get(source.slice(r.start,r.end));
    const i = group?.findIndex(b => b.type === r.node.type) ?? -1;
    const old = i >= 0 ? group!.splice(i,1)[0] : undefined;
    if (old) used.add(old.id);
    return old;
  });
  regions.forEach((r,i) => {
    const at = previous[i];
    const id = matched[i]?.id ?? (at && !used.has(at.id) && at.type===r.node.type ? at.id : null);
    if (id) { used.add(id); r.node = {...r.node,attrs:{...r.node.attrs,blockId:id}}; }
  });
}

/** Keep the user's spelling, inter-block whitespace and unknown HTML/YAML bytes.
 * Only changed native blocks traverse the serializer. Baseline keys use the REAL
 * schema (defaults, mark ordering); unrepresentable schema changes fail closed. */
export class SourceLedger {
  readonly content: JSONContent;
  private regions: Region[];
  private records = new Map<string,Signature & {index:number}>();
  private recent = new Map<string,Signature>();
  private normalize: (node: JSONContent) => JSONContent = n => n;
  constructor(private original: string, private owner?: object) {
    this.regions = sourceRegions(original);
    if (owner) restoreIds(identities.get(owner) ?? [],this.regions,original);
    this.content = {type:'doc',content:this.regions.map(r => r.node)};
  }
  bind(normalize: (node: JSONContent) => JSONContent) {
    this.normalize = normalize;
    this.regions.forEach((r,index) => {
      const node = normalize(r.node);
      if (spelling(node)!==spelling(r.node)) throw new Error('Rich schema cannot represent this block; use source mode');
      this.records.set(String(node.attrs?.blockId), {raw:this.original.slice(r.start,r.end), key:key(node), index});
    });
    return this;
  }
  private renderChanged(node: JSONContent, eol: string) {
    const rendered = spelling(node);
    // Rich HTML paste can carry attributes with no Markdown encoding. Never
    // commit a lossy projection of the transaction to the user's draft.
    if (!emptyParagraph(node) && node.type!=='frontmatter') {
      const recovered = markdownToEditableTiptapDoc(rendered).content ?? [];
      if (recovered.length!==1 || key(this.normalize(recovered[0]!))!==key(node)) {
        throw new Error('This edit cannot round-trip through Markdown. The previous source was kept.');
      }
    }
    return rendered.replace(/\r?\n/g,eol);
  }
  serialize(doc: JSONContent) {
    const eol = this.original.match(/\r\n|\n/)?.[0] ?? '\n';
    const chunks = doc.content ?? [];
    const next = new Map<string,Signature>(), blocks: Spelling[] = [];
    let result = this.original.slice(0,this.regions[0]!.start);
    let previous: number | undefined;
    let structural = chunks.length !== this.regions.length;
    for (let i=0;i<chunks.length;i++) {
      const node = chunks[i]!, id = String(node.attrs?.blockId);
      if (!node.attrs?.blockId || next.has(id)) throw new Error('Missing or duplicate block identity');
      const record = this.records.get(id);
      if (record?.index!==i || this.regions[i]?.node.type!==node.type) structural = true;
      if (i>0) {
        if (previous!==undefined && record?.index===previous+1) {
          result += this.original.slice(this.regions[previous]!.end,this.regions[record.index]!.start);
        } else result += chunks[i-1]!.type==='frontmatter' && result.endsWith('\n') ? eol : eol+eol;
      }
      const signature = key(node), cached = this.recent.get(id);
      const raw = record?.key === signature ? record.raw : cached?.key === signature ? cached.raw : this.renderChanged(node,eol);
      next.set(id,{key:signature,raw}); blocks.push({id,type:node.type,raw});
      result += raw; previous = record?.index;
    }
    result += this.original.slice(this.regions.at(-1)!.end);
    if (structural) {
      // E.g. two independent PM lists may become ONE Markdown list. Per-block
      // validation alone cannot see this. Empty PM paragraphs denote blank lines.
      const expected = chunks.filter(n => !emptyParagraph(n)).map(key);
      const actual = sourceRegions(result).map(r => this.normalize(r.node)).filter(n => !emptyParagraph(n)).map(key);
      if (JSON.stringify(expected)!==JSON.stringify(actual)) throw new Error('Changed block boundaries require source mode');
    }
    this.recent = next;
    if (this.owner) identities.set(this.owner,blocks);
    return result;
  }
}
