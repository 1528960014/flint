/** Keep the full offline guest distribution as a separate asset, NOT an ECharts
 * manualChunk module on the host's modular chart path. The digest is for the
 * exact echarts 6.0.0 tarball pinned in M0. No user-controlled URLs or redirects. */
const digest='baa8dfe7e1d9336b98e8986ba7e20ea15e7cdbea1ef42a59d59478632fa45a1d';
export async function guestECharts(signal?:AbortSignal) {
  signal?.throwIfAborted();
  let bytes:Uint8Array<ArrayBuffer>;
  if(import.meta.env.DEV){
    // Dev servers transform .js responses; request the package's unmodified text.
    const {default:source}=await import('echarts/dist/echarts.min.js?raw');
    bytes=new TextEncoder().encode(source);
  }else{
    const url=new URL('../../../../node_modules/echarts/dist/echarts.min.js',import.meta.url);
    if(url.protocol==='file:'){
      bytes=new Uint8Array(await new Promise<ArrayBuffer>((ok,no)=>{
        const xhr=new XMLHttpRequest(),abort=()=>xhr.abort();
        xhr.open('GET',url.href);xhr.responseType='arraybuffer';xhr.timeout=10000;
        xhr.onload=()=>xhr.response?ok(xhr.response):no(Error('缺少图形运行时'));
        xhr.onerror=xhr.ontimeout=()=>no(Error('无法读取本地图形运行时'));
        xhr.onabort=()=>no(new DOMException('已取消','AbortError'));
        xhr.onloadend=()=>signal?.removeEventListener('abort',abort);
        signal?.addEventListener('abort',abort,{once:true});xhr.send();
      }));
    }else{
      const res=await fetch(url,{signal,credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'});
      if(!res.ok)throw Error('缺少离线图形运行时');bytes=new Uint8Array(await res.arrayBuffer());
    }
  }
  signal?.throwIfAborted();
  const hash=await crypto.subtle.digest('SHA-256',bytes);
  if(Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')!==digest)throw Error('离线 ECharts 摘要不符');
  return new TextDecoder().decode(bytes);
}
