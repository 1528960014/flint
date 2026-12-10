import {useCallback} from 'react';
import {staticDocument} from '@/domains/visual-tools/staticDocument';
import {useVisualPalette} from './useVisualPalette';
import {useVisualTask} from './useVisualTask';

export interface StaticDocumentProps {html:string; css?:string; title:string; readOnly?:boolean}
export function StaticDocument({html,css,title,readOnly}: StaticDocumentProps) {
  const skin=useVisualPalette();
  const result=useVisualTask(useCallback(()=>staticDocument(html,css,skin,readOnly),[html,css,skin,readOnly]));
  return result.status==='ready'?<iframe data-slot="visual-static-document" sandbox="" referrerPolicy="no-referrer"
    title={title} srcDoc={result.value} className="h-72 w-full rounded-lg border border-border bg-surface"/>:
    <p role="status">{result.status==='error'?result.error:'正在净化文档…'}</p>;
}
