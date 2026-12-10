import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {Button} from '@/ui/primitives';
import {safeLink} from '@/domains/visual-tools/genui/genUIOpenUI';

/** A generated card cannot activate host file links or load a remote tracking image. */
export function OpenMarkdown({content,onOpen}:{content:string;onOpen?:(url:string)=>void}){
  return <div data-slot="openui-markdown" className="space-y-2 text-sm leading-6 [&_ul]:list-inside [&_ul]:list-disc [&_ol]:list-inside [&_ol]:list-decimal">
    <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{
      img:({alt})=><span>{alt}</span>,
      a:({href,children})=>{const url=safeLink(href);return <Button size="sm" variant="ghost" disabled={!onOpen||!url} onClick={()=>url&&onOpen?.(url)}>{children}</Button>;},
    }}>{content}</ReactMarkdown>
  </div>;
}
