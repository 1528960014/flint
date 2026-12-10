import { daemonRpc } from '../../rpcClient';

export interface PreviewOwner {
  workspaceId: string;
  workspacePath: string;
  control: 'local' | 'peer';
  execution: 'local' | 'ssh';
  assertCurrent(): void;
}

export function localPreviewPath(root: string, path: string) {
  const normalize = (s:string) => s.replace(/\\/g,'/');
  const base = normalize(root).replace(/\/$/,''), file = normalize(path);
  if (!root || !file || Array.from(file).some(ch=>ch.charCodeAt(0)<32) || file.split('/').some(p=>p==='..') || /^(?:\/\/|[a-z][\w+.-]*:(?!\/))/i.test(file))
    throw Error('预览路径无效');
  const absolute = /^(?:\/|[a-z]:\/)/i.test(file);
  const comparison = (s:string) => /^[a-z]:\//i.test(base) ? s.toLowerCase() : s;
  if (absolute && !comparison(file).startsWith(comparison(base)+'/')) throw Error('文件不属于预览工作区');
  const relative = absolute ? file.slice(base.length+1) : file;
  if (!relative || relative.includes(':') || relative.split('/').some(p=>!p || p==='.' || /[. ]$/.test(p))) throw Error('文件路径无效');
  return base + '/' + relative;
}

export function assertLocal(owner:PreviewOwner) {
  owner.assertCurrent();
  if (!owner.workspaceId || !owner.workspacePath || owner.control !== 'local' || owner.execution !== 'local')
    throw Error('预览仅支持已绑定的本机工作区，不会读取控制端替代文件');
}
export function previewWebUrl(value:string) {
  const url = new URL(value);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error('仅支持不含凭据的 HTTP(S) 地址');
  return url.href;
}

export function createPreviews(rpc = daemonRpc) {
  return {
    async html(owner:PreviewOwner,file:string) {
      assertLocal(owner);
      const filePath = localPreviewPath(owner.workspacePath,file);
      if (!/\.html?$/i.test(filePath)) throw Error('需要 HTML 文件');
      // Never cancel the allocation's receipt: a late token must still be released.
      const result = await rpc.invoke<{sessionId:string;url:string;confinedPreview?:boolean;scriptsAllowed?:boolean}>(
        'html_preview_create',{request:{workspaceId:owner.workspaceId,filePath,peerDeviceMode:false,allowScripts:false}});
      if (!result || !/^[a-f0-9]{32}$/i.test(result.sessionId)) throw Error('预览没有返回有效会话');
      const release = () => rpc.invoke<void>('html_preview_release',{request:{sessionId:result.sessionId}});
      try {
        assertLocal(owner);
        const url = new URL(result.url);
        if (url.protocol !== 'flint-preview:' || url.hostname !== result.sessionId || url.port || url.username || url.password ||
            !url.searchParams.get('previewToken') || result.confinedPreview !== true || result.scriptsAllowed !== false) throw Error('宿主未确认隔离的静态预览');
        // The Electron protocol owns all html_preview_read_resource calls, including nested assets.
        return {url:url.href,release};
      } catch(e) { await release(); throw e; }
    },
    async browser(owner:PreviewOwner,raw:string) {
      assertLocal(owner);
      const result = await rpc.invoke<{profileId:string;targetId:string;pageWsUrl:string;cdpPort:number}>(
        'fingerprint_browser_open_preview_target',{request:{url:previewWebUrl(raw)}});
      if (!result?.profileId || !result.targetId) throw Error('宿主未确认浏览器目标');
      const release = async () => {
        if (await rpc.invoke('fingerprint_browser_close_preview_target',{request:{profileId:result.profileId,targetId:result.targetId}}) !== true)
          throw Error('宿主未确认关闭浏览器目标');
      };
      try {
        assertLocal(owner);
        const ws = new URL(result.pageWsUrl);
        if (ws.protocol !== 'ws:' || !['127.0.0.1','localhost','[::1]'].includes(ws.hostname) || ws.username || ws.password ||
          Number(ws.port) !== result.cdpPort || ws.pathname !== '/devtools/page/'+result.targetId || ws.search || ws.hash)
          throw Error('未返回本机专属页面的实时视图');
        return {url:ws.href,release};
      } catch(e) { await release(); throw e; }
    },
  };
}
