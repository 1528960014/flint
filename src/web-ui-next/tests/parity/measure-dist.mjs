// Run after FLINT_CHUNK_AUDIT=<absolute path> pnpm run build, then parity-boot.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { gzipSync } from 'node:zlib';

const [graphFile, bootFile] = process.argv.slice(2);
assert.ok(graphFile && bootFile, 'Usage: node tests/parity/measure-dist.mjs <chunk-audit.json> <boot.json>');
const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
const graph = new Map(JSON.parse(fs.readFileSync(graphFile)).chunks.map(c=>[c.fileName,c]));
const home = JSON.parse(fs.readFileSync(bootFile));
const html = fs.readFileSync(path.join(dist,'index.html'),'utf8');
const clean = s=>s.replace(/^(?:\.\/|\/)/,'');
const tags = [...html.matchAll(/<(?:link|script)\b[^>]*>/gi)].map(m=>m[0]);
const files = new Set();
function follow(name) {
  if (files.has(name)) return;
  const chunk = graph.get(name); assert.ok(chunk,'Missing emitted chunk: '+name);
  files.add(name); chunk.imports.forEach(follow);
}
for(const tag of tags) {
  const url = tag.match(/\b(?:src|href)="([^"]+)"/i)?.[1]; if (!url) continue;
  const name = clean(url);
  if (name.endsWith('.js')) follow(name);
  if (name.endsWith('.css')) files.add(name);
}
assert.ok([...files].some(f=>f.endsWith('.js')) && [...files].some(f=>f.endsWith('.css')));
const weights=new Map();
function weigh(name) {
  if(!weights.has(name)){const b=fs.readFileSync(path.join(dist,name));weights.set(name,[b.length,gzipSync(b).length]);}
  return weights.get(name);
}
function sum(names) {
  const out={files:0,raw:0,gzip:0};
  for(const n of new Set(names)){const [raw,gzip]=weigh(n);out.files++;out.raw+=raw;out.gzip+=gzip;}
  return out;
}
function* walk(dir='') {
  for(const item of fs.readdirSync(path.join(dist,dir),{withFileTypes:true})){
    const name=path.posix.join(dir,item.name);if(item.isDirectory())yield*walk(name);else yield name;
  }
}
const actual=home.loaded.map(([p,raw,gzip])=>{
  const name=clean(p);assert.deepEqual(weigh(name),[raw,gzip],'Boot receipt and current dist do not match: '+name);return name;
});
const report={initial:sum(files),home:sum(actual),dist:sum(walk())};
assert.equal(report.home.raw,home.rawBytes);assert.equal(report.home.gzip,home.gzipBytes);
for(const [gate,b] of [['initial',report.initial],['Home',report.home]]){
  assert.ok(b.raw<=8*1024**2,gate+' exceeds 8 MiB raw');
  if(b.raw>=7*1024**2)console.warn(gate+' reaches the 7 MiB warning threshold');
}
console.log(JSON.stringify(report,null,2));
