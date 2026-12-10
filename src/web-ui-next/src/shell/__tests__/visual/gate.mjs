// Stage a read-only snapshot: parallel polish lanes and the shared registry
// are never rewritten. Both stock and supplemental scenes run through the
// same tests/visual driver, recording context, sampler, thresholds and gallery.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { gallery } from '../../../../tests/visual/gallery.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const temp = mkdtempSync(path.join(os.tmpdir(), 'flint-lane-a-'));
const copy = path.join(temp, 'src/web-ui-next');
const out = path.resolve(process.env.FLINT_POLISH_OUTPUT_DIR ?? path.join(root, 'docs/polish/lane-A/final'));
try {
  mkdirSync(copy, { recursive: true });
  for (const name of ['package.json', 'tsconfig.json', 'index.html', 'src', 'tests']) {
    cpSync(path.join(root, name), path.join(copy, name), { recursive: true });
  }
  for (const [from, to] of [[root, copy], [path.resolve(root, '../..'), temp]]) {
    symlinkSync(path.join(from, 'node_modules'), path.join(to, 'node_modules'), 'junction');
  }
  const digest = dir => {
    const h = createHash('sha256');
    const walk = local => {
      for (const name of readdirSync(path.join(copy, local), { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
        const file = local + '/' + name.name;
        if (name.isDirectory()) walk(file);
        else h.update(file).update(Uint8Array.of(0)).update(createHash('sha256').update(readFileSync(path.join(copy, file))).digest());
      }
    };
    walk(dir); return h.digest('hex');
  };
  mkdirSync(out, { recursive: true });
  const paths = ['src', 'src/shell', 'src/ui/primitives', 'src/ui/motion', 'tests/visual'];
  writeFileSync(path.join(out, 'snapshot.json'), JSON.stringify(Object.fromEntries(paths.map(p => [p, digest(p)])), null, 2));
  const registry = path.join(copy, 'tests/visual/scenes.mjs');
  cpSync(registry, path.join(copy, 'tests/visual/stock.mjs'));
  writeFileSync(registry, `import { shellScenes as stock, desktop } from './stock.mjs';
import { interactionScenes } from '../../src/shell/__tests__/visual/scenes.mjs';
export { desktop }; export const shellScenes = [...stock, ...interactionScenes];
`);
  const test = spawnSync(process.execPath, ['tests/visual/capture.mjs', '--shell-only'], {
    cwd: copy, stdio: 'inherit', windowsHide: true, env: { ...process.env, FLINT_POLISH_OUTPUT_DIR: out },
  });
  if (test.error) throw test.error;
  process.exitCode = test.status ?? 1;
  // The stock formatter has only shell/recipe headings. Identify the three
  // primitive fixtures in the offline reader without changing any gate data.
  const results = path.join(out, 'shell-only', 'metrics.json');
  if (existsSync(results)) {
    const r = JSON.parse(readFileSync(results, 'utf8'));
    const reader = gallery({ ...r, scope: 'Lane A · 真实壳层与生产原语',
      scenes: r.scenes.map(s => s.url.endsWith('/overlays.html') ? { ...s, group: 'fixture' } : s) });
    writeFileSync(path.join(out, 'shell-only', 'index.html'), reader.replaceAll('独立配方样机', '生产原语 · 独立夹具')
      .replace('FLINT / ARC · 第 0 棒', 'FLINT / ARC · 车道 A').replace('交互采集基线', '车道 A · 交互验收'));
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
