import { daemonRpc } from '../../rpcClient';
import { getMainWindowBridge } from '../../hostBridge';
import { object, type Row } from './operations';

export function createSettingsTools(rpc = daemonRpc) {
  const read=<T>(command:string,request:Row={},signal?:AbortSignal)=>rpc.invoke<T>(command,{request},{idempotent:true,signal});
  const settings={
    async exportBackup() {
      const result=object(await read('export_config')); object(result.config);
      if(typeof result.version!=='string')throw Error('无法验证备份格式');
      return result;
    },
    async verifyRestore(file:Row) {
      const config=object(file.config);
      if(file.version!=='1.0.0' || !Object.keys(config).length || Object.keys(config).some(k=>!k || ['.','[',']'].some(c=>k.includes(c)) ||
          ['__proto__','constructor','prototype'].includes(k)))throw Error('不支持的备份版本或配置字段');
      const receipt=await rpc.invoke<Row>('import_config',{request:{configData:file}});
      if(receipt?.success!==true || !Array.isArray(receipt.errors) || receipt.errors.length)throw Error('恢复未全部完成。已应用的字段可能生效，请核对配置。');
      const got=object((await settings.exportBackup()).config);
      const stable=(v:unknown):unknown=>Array.isArray(v)?v.map(stable):v && typeof v==='object'?
        Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,x])=>[k,stable(x)])):v;
      if(!Object.keys(config).every(k=>Object.hasOwn(got,k)&&JSON.stringify(stable(got[k]))===JSON.stringify(stable(config[k]))))
        throw Error('导入后的回读不一致，请检查恢复结果');
      return Object.keys(config).length;
    },
    async saveBackup() {
      const host=getMainWindowBridge(); if(!host)throw Error('需要桌面文件对话框');
      const path=await host.dialog.save({defaultPath:'flint-config-backup.json',filters:[{name:'JSON',extensions:['json']}]});
      if(!path)return false;
      await host.fs.writeTextFile(path,JSON.stringify(await settings.exportBackup(),null,2)); return true;
    },
    validate:()=>read<{valid:boolean;errors:unknown[]}>('validate_config'),
    storage:(signal:AbortSignal)=>read<{totalBytes:number;workspaces:{name:string;bytes:number}[]}>('inspect_snapshot_storage',{period:'thirtyDays'},signal),
    usage:(signal:AbortSignal)=>read<{totalTokens:number;totalRequests:number}>('get_token_usage_statistics',{timeRange:'thisMonth',granularity:'day'},signal),
    mcp:(signal:AbortSignal)=>read<Row[]>('get_mcp_servers',{},signal),
    diagnostics:()=>rpc.invoke<Row>('export_diagnostics_bundle',{request:{}}),
    update:()=>rpc.invoke<{currentVersion:string;updateAvailable:boolean;latestRelease?:{tagName:string}}>('app_update_check'),
    accounts:(signal:AbortSignal)=>read<{provider:string;connected:boolean}[]>('list_subscription_accounts',{},signal),
    quota:(provider:string)=>read<{provider:string;account_id:string;state:string;plan?:string;windows:{id:string;used_percent?:number|null}[]}>(
      'get_subscription_account_quota',{provider,accountId:provider,forceRefresh:true}),
  };
  return settings;
}
export const settingsTools=createSettingsTools();
