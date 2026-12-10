import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, vi } from 'vitest';
import { sha256 } from '@/daemon-sdk/domains/document-tools/bytes';
import type { DocumentPort } from '@/daemon-sdk/domains/document-tools/types';
export function cryptoForTests() {beforeEach(()=>vi.stubGlobal('crypto',webcrypto));afterEach(()=>vi.unstubAllGlobals());}
export const utf8=(s:string)=>new TextEncoder().encode(s);
export function deferred<T>() {
  let resolve!:(t:T)=>void,reject!:(e:unknown)=>void;
  const promise=new Promise<T>((res,rej)=>{resolve=res;reject=rej;});return {promise,resolve,reject};
}
/** In-memory execution host with a genuine atomic compare at commit (never check then await). */
export function testHost() {
  const disk=new Map<string,Uint8Array>();
  let current=true;
  const assertCurrent=()=>{if(!current)throw new Error('Document route changed');};
  const port:DocumentPort={origin:{kind:'peer',workspaceId:'w',surfaceId:'p',workspacePath:'/paper'},assertCurrent,
    async read(path){assertCurrent();const value=disk.get(path);if(!value)throw new Error('Missing file');return value.slice();},
    async readOptional(path){assertCurrent();return disk.get(path)?.slice() ?? null;},
    async write(path,bytes,expected) {
      assertCurrent();const version=disk.get(path), hash=version?await sha256(version):'';
      assertCurrent();
      if(hash!==expected || disk.get(path)!==version)throw new Error('FILE_CONFLICT');
      disk.set(path,bytes.slice());
    }};
  return {port,disk,leave:()=>{current=false;}};
}
