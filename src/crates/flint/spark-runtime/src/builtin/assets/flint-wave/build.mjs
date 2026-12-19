#!/usr/bin/env node
/**
 * 零依赖构建脚本：将 src/worker/*.cjs 与 src/ui/*.js 按依赖拓扑打包为单文件
 * worker.js 与 ui.js，供 Rust spark-runtime 的 include_str! 内联嵌入。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

function stripCjsWrapper(code) {
  return code
    .replace(/^\s*['"]use strict['"];?\s*\r?\n/m, '')
    .replace(/const\s+\{[^}]+\}\s*=\s*require\(['"]\.\/[^'"]+['"]\);?\s*\r?\n?/g, '')
    .replace(/module\.exports\s*=\s*\{[\s\S]*?\};\s*$/m, '')
    .trim();
}

function buildWorker() {
  const dir = path.join(ROOT, 'src', 'worker');
  const lrcFormat = stripCjsWrapper(fs.readFileSync(path.join(dir, 'lrc-format.cjs'), 'utf8'));
  const metadata = stripCjsWrapper(fs.readFileSync(path.join(dir, 'metadata.cjs'), 'utf8'));
  const streamServer = stripCjsWrapper(fs.readFileSync(path.join(dir, 'stream-server.cjs'), 'utf8'));
  const library = stripCjsWrapper(fs.readFileSync(path.join(dir, 'library.cjs'), 'utf8'));
  const entryRaw = fs.readFileSync(path.join(dir, 'index.cjs'), 'utf8')
    .replace(/^\s*['"]use strict['"];?\s*\r?\n/m, '')
    .replace(/const\s+\{[^}]+\}\s*=\s*require\(['"]\.\/[^'"]+['"]\);?\s*\r?\n?/g, '')
    .trim();

  // 去重顶部重复的 node:* require
  const combined = [lrcFormat, metadata, streamServer, library, entryRaw].join('\n\n');
  const nodeReqs = new Map();
  const body = combined.replace(
    /^const\s+(\w+)\s*=\s*require\(['"](node:[^'"]+)['"]\);?\s*$/gm,
    (_, name, mod) => {
      nodeReqs.set(name, mod);
      return '';
    },
  );
  const reqHeader = Array.from(nodeReqs.entries())
    .map(([name, mod]) => `const ${name} = require('${mod}');`)
    .join('\n');

  const out = `// Auto-generated from src/worker/*.cjs by build.mjs — do not edit directly.\n'use strict';\n\n${reqHeader}\n\n${body.trim()}\n`;
  fs.writeFileSync(path.join(ROOT, 'worker.js'), out, 'utf8');
}

function stripEsm(code) {
  return code
    .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|class)\b)/gm, '')
    .trim();
}

function buildUi() {
  const dir = path.join(ROOT, 'src', 'ui');
  const order = [
    'presets.js',
    'cover-color.js',
    'spectrum-math.js',
    'audio-engine.js',
    'visualizer.js',
    'lyrics.js',
    'surfaces.js',
    'ui-views.js',
    'stage-render.js',
    'controller.js',
    'controls.js',
    'app.js',
  ];
  const chunks = order.map((file) => {
    const raw = fs.readFileSync(path.join(dir, file), 'utf8');
    return `// --- ${file} ---\n${stripEsm(raw)}`;
  });
  const out = `// Auto-generated from src/ui/*.js by build.mjs — do not edit directly.\n${chunks.join('\n\n')}\n`;
  fs.writeFileSync(path.join(ROOT, 'ui.js'), out, 'utf8');
}

function buildStyle() {
  const dir = path.join(ROOT, 'src', 'style');
  const order = ['base.css', 'stage.css', 'panel.css'];
  const chunks = order.map((file) => `/* --- ${file} --- */\n${fs.readFileSync(path.join(dir, file), 'utf8').trim()}`);
  const out = `/* Auto-generated from src/style/*.css by build.mjs — do not edit directly. */\n${chunks.join('\n\n')}\n`;
  fs.writeFileSync(path.join(ROOT, 'style.css'), out, 'utf8');
}

buildWorker();
buildUi();
buildStyle();
console.log('Built flint-wave worker.js, ui.js, and style.css successfully.');
