import type { RestoredSessionView } from '@/daemon-sdk/types/session';
import { reduceRestoredSessionView } from '@/domains/chat-engine/turnReducer';
import { flattenSessionItemIds } from '@/domains/stores/chatStreamStore';

/** The virtual list intentionally has no DOM for most of a long conversation.
 * Project a fresh, immutable persisted snapshot, not a clone of that viewport.
 * No iframe, HTML from a message, remote media or workspace path is loaded. */
export function imageRows(view:RestoredSessionView,withThinking:boolean) {
  if(view.isPartial!==false || !view.totalTurnCount || view.turns.length!==view.totalTurnCount)
    throw Error('会话数据不完整');
  const data=reduceRestoredSessionView({sessionsById:{},turnsById:{},roundsById:{},itemsById:{}},view);
  const rows=flattenSessionItemIds(data,view.sessionId).flatMap(id=>{
    const item=data.itemsById[id]!;
    if(item.kind==='thinking' && !withThinking)return [];
    const label=({thinking:'思考',assistant_text:'助手',user_text:'用户',error_card:'错误',tool_call:'工具',permission_card:'权限'})[item.kind];
    const text=item.kind==='tool_call'?[item.toolName,item.status,item.text].filter(Boolean).join(' · '):item.text;
    return text.trim()?[{label,text}]:[];
  });
  if(!rows.length)throw Error('没有可导出的正文');
  if(rows.length>10000 || rows.reduce((n,r)=>n+r.text.length,0)>1500000)throw Error('会话超过单张图片的安全范围，未截断导出');
  return rows;
}

export async function renderTranscript(view:RestoredSessionView,withThinking:boolean,signal:AbortSignal) {
  const rows=imageRows(view,withThinking);
  signal.throwIfAborted();
  const wrapper=document.createElement('div'),page=document.createElement('article');
  wrapper.inert=true;wrapper.setAttribute('aria-hidden','true');wrapper.style.cssText='position:fixed;left:-20000px;top:0;pointer-events:none';
  page.className='space-y-3 bg-canvas p-6 text-text';page.style.width='720px';
  const heading=document.createElement('h1');heading.textContent=view.metadata?.title || 'Flint 对话';
  heading.className='text-xl font-semibold';page.append(heading);
  for(const r of rows){
    const section=document.createElement('section'),label=document.createElement('strong'),body=document.createElement('p');
    label.textContent=r.label;label.className='text-sm text-text-muted';
    body.textContent=r.text;body.className='whitespace-pre-wrap break-words text-base';
    section.append(label,body);page.append(section);
  }
  wrapper.append(page);document.body.append(wrapper);
  try {
    await document.fonts.ready;signal.throwIfAborted();
    const height=page.scrollHeight,scale=Math.min(1,16000/height);
    if(height<=0 || scale<0.5)throw Error('会话过长，无法清晰导出为单张图片；未截取部分内容');
    const {domToCanvas}=await import('modern-screenshot');signal.throwIfAborted();
    const canvas=await domToCanvas(page,{scale,height,width:720,font:false,timeout:12000});
    signal.throwIfAborted();
    if(!canvas.width || canvas.height+1<height*scale || !canvas.getContext('2d'))throw Error('截图尺寸不完整，请重试');
    // A failed foreignObject raster can still encode to a valid, blank PNG.
    const ctx=canvas.getContext('2d')!,w=canvas.width,top=ctx.getImageData(0,0,w,Math.min(canvas.height,180)).data;
    let ink=false;for(let i=4;i<top.length;i+=4){
      if(top[i+3] && (top[i]!==top[0] || top[i+1]!==top[1] || top[i+2]!==top[2])){ink=true;break;}
    }
    if(!ink)throw Error('截图为空白，未写入文件，请重试');
    const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?.size?resolve(b):reject(Error('PNG 编码失败')),'image/png'));
    signal.throwIfAborted();return new Uint8Array(await blob.arrayBuffer());
  } finally {wrapper.remove();}
}
