import { useEffect, useState } from 'react';
import { RotateCw, Scan, ZoomIn, ZoomOut } from 'lucide-react';
import type { DocumentPort } from '@/domains/document-tools';
import { imageResource } from '@/domains/document-tools/images';
import { Button } from '@/ui/primitives';
import { objectKey } from './identity';
export interface ImageViewerProps {host:DocumentPort;path:string;version?:number|string}
export function ImageViewer(props:ImageViewerProps) {
  return <ImageDocument {...props} key={JSON.stringify([objectKey(props.host),props.path,props.version])}/>;
}
function ImageDocument({host,path}:ImageViewerProps) {
  const [file,setFile]=useState<Awaited<ReturnType<typeof imageResource>>>(), [error,setError]=useState('');
  const [dims,setDims]=useState({w:0,h:0}), [zoom,setZoom]=useState(100), [rotation,setRotation]=useState(0);
  useEffect(()=>{
    const abort=new AbortController();let owned:string | undefined;
    void imageResource(host,path,abort.signal).then(resource=>{
      if(abort.signal.aborted){URL.revokeObjectURL(resource.url);return;}
      owned=resource.url;setFile(resource);
    }).catch(e=>{if(!abort.signal.aborted)setError(String(e));});
    return ()=>{abort.abort();if(owned)URL.revokeObjectURL(owned);};
  },[host,path]);
  const w=dims.w*zoom/100,h=dims.h*zoom/100;
  return <section data-slot="image-viewer" className="flex h-full min-h-48 min-w-0 flex-col bg-canvas text-text">
    <header className="flex flex-wrap items-center gap-2 border-b border-border p-3">
      <h2 className="me-auto truncate text-sm font-medium">{path.split(/[\\/]/).pop()}</h2>
      <Button size="icon" aria-label="Zoom out" disabled={!!error || zoom<=25} onClick={()=>setZoom(zoom-25)}><ZoomOut size={16}/></Button>
      <span className="tabular-nums">{zoom}%</span>
      <Button size="icon" aria-label="Zoom in" disabled={!!error || zoom>=500} onClick={()=>setZoom(zoom+25)}><ZoomIn size={16}/></Button>
      <Button size="icon" aria-label="Rotate image clockwise" onClick={()=>setRotation((rotation+90)%360)}><RotateCw size={16}/></Button>
      <Button size="icon" aria-label="Reset image view" onClick={()=>{setRotation(0);setZoom(100);}}><Scan size={16}/></Button></header>
    {error ? <p role="alert" className="p-4 text-danger">{error}</p> : !file ? <p role="status" className="p-4">Reading image bytes…</p> :
    <><div className="min-h-0 flex-1 overflow-auto p-4"><figure className="relative mx-auto" style={{width:rotation%180?h:w,height:rotation%180?w:h}}>
      <img data-slot="image-preview" src={file.url} alt={path} draggable={false} className="absolute left-1/2 top-1/2 max-w-none"
        style={{width:w||undefined,height:h||undefined,transform:'translate(-50%, -50%) rotate('+rotation+'deg)'}}
        onLoad={e=>setDims({w:e.currentTarget.naturalWidth,h:e.currentTarget.naturalHeight})} onError={()=>setError('Image bytes could not be decoded')}/></figure></div>
      <p className="border-t border-border p-2 text-xs text-text-muted">{file.type} · {file.size} bytes · {dims.w} × {dims.h} px · {rotation}°</p></>}
  </section>;
}
