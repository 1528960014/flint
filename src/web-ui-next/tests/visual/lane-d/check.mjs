// Typecheck the real transitive dependencies (no shims) and run just lane D.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url)), require = createRequire(import.meta.url);
const scenes = ['super-agent', 'editor', 'git', 'terminal', 'remote-workspaces', 'desktop-surfaces'];
const temp = mkdtempSync(path.join(tmpdir(), 'flint-lane-d-checks-'));
function run(entry, args) {
  const result = spawnSync(process.execPath, [entry, ...args], { cwd: root, windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
try {
  const tsc = require.resolve('typescript/bin/tsc');
  const laneTypeCheckExit = run(tsc, ['-p', 'tests/visual/lane-d/tsconfig.json', '--noEmit']);
  const packageTypeCheckExit = run(tsc, ['--noEmit']);
  const raw = path.join(temp, 'vitest.json');
  const vitestExit = run(path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs'),
    ['run', ...scenes.map(s => 'src/scenes/' + s), '--maxWorkers=4', '--reporter=json', '--outputFile=' + raw]);
  const data = JSON.parse(readFileSync(raw, 'utf8')), byScene = {};
  for (const result of data.testResults) {
    const scene = path.relative(path.join(root, 'src/scenes'), result.name).split(path.sep)[0];
    assert.ok(scenes.includes(scene));
    const tally = byScene[scene] ??= { files: 0, passed: 0, other: 0 };
    tally.files++;
    for (const row of result.assertionResults) {
      if (row.status === 'passed') tally.passed++;
      else { tally.other++; console.error(scene, row.fullName, row.failureMessages); }
    }
  }
  const result = { laneTypeCheckExit, packageTypeCheckExit, vitestExit, files: data.testResults.length,
    tests: data.numTotalTests, passed: data.numPassedTests, failed: data.numFailedTests, byScene };
  console.log(result);
  const out = path.join(root, 'docs/polish/lane-D');
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'checks.json'), JSON.stringify(result, null, 2) + '\n');
  if (laneTypeCheckExit || packageTypeCheckExit || vitestExit || result.passed !== result.tests ||
      scenes.some(scene => !byScene[scene]?.passed || byScene[scene].other)) process.exitCode = 1;
} finally { rmSync(temp, { recursive: true, force: true }); }
