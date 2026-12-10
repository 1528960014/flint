// Run the unmodified tests/visual collector in an isolated package copy. Only
// its *scene registration* is lane-specific. --stock instead keeps the stock
// shell + recipe registry and output entirely out of the shared baseline.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../../..'), repo = path.resolve(root, '../..');
const args = process.argv.slice(2), snapshot = args.find(s => s.startsWith('--before='))?.slice(9);
const stock = args.includes('--stock');
if (args.some(s => s !== '--stock' && !s.startsWith('--before=')) || (stock && snapshot)) throw Error('Usage: gate.mjs [--before=<incoming package> | --stock]');
const source = snapshot ? path.resolve(snapshot) : root;
const temp = mkdtempSync(path.join(os.tmpdir(), 'flint-b-gate-')), pkg = path.join(temp, 'src/web-ui-next');
const out = path.resolve(process.env.FLINT_POLISH_OUTPUT_DIR || path.join(root, 'docs/polish/lane-B'), stock ? 'shared' : snapshot ? 'before' : 'after');
const baseline = path.join(pkg, 'docs/polish/baseline');
try {
  mkdirSync(pkg, { recursive: true });
  for (const name of ['index.html', 'package.json', 'tsconfig.json', 'src', 'tests']) {
    cpSync(path.join(source, name), path.join(pkg, name), { recursive: true, filter: f => path.basename(f) !== 'evidence' });
  }
  symlinkSync(path.join(repo, 'node_modules'), path.join(temp, 'node_modules'), 'junction');
  symlinkSync(path.join(root, 'node_modules'), path.join(pkg, 'node_modules'), 'junction');
  if (!stock) {
    const fixture = path.join(pkg, path.relative(root, here));
    mkdirSync(fixture, { recursive: true });
    for (const f of ['controls.html', 'controls.tsx', 'control-scenes.mjs']) cpSync(path.join(here, f), path.join(fixture, f));
    writeFileSync(path.join(pkg, 'tests/visual/scenes.mjs'), "export { shellScenes, desktop } from '../../src/ui/primitives/__tests__/visual/control-scenes.mjs';\n");
  }
  const run = spawnSync(process.execPath, ['tests/visual/capture.mjs', ...(stock ? [] : ['--shell-only'])], {
    cwd: pkg, stdio: 'inherit', windowsHide: true, env: { ...process.env, FLINT_POLISH_OUTPUT_DIR: baseline, LANE_B_BEFORE: snapshot ? '1' : '0' },
  });
  if (run.error) throw run.error;
  const result = path.join(baseline, stock ? '' : 'shell-only');
  if (!existsSync(path.join(result, 'metrics.json'))) throw Error('Visual collector did not produce metrics.json');
  mkdirSync(out, { recursive: true });
  if (existsSync(result)) {
    cpSync(result, out, { recursive: true });
    if (!stock) {
      // The stock runner has only shell/recipe headings. Keep measurements
      // untouched; label this additional registry accurately in the reader.
      const index = path.join(out, 'index.html');
      writeFileSync(index, readFileSync(index, 'utf8').replaceAll('真实壳层', '车道 B 控件夹具')
        .replace('shell-only ·', '车道 B 定向 ·'));
    }
    const data = JSON.parse(readFileSync(path.join(out, 'metrics.json'), 'utf8'));
    for (const s of data.scenes) console.log(s.id, s.status, s.metrics?.slowFrames, '/', s.metrics?.frames, 'CLS', s.metrics?.cls, 'INP', s.metrics?.inpMs);
  }
  process.exitCode = run.status ?? 1;
} finally { rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); }
