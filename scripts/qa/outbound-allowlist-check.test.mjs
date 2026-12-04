import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = fileURLToPath(new URL('.', import.meta.url));
const script = join(here, 'outbound-allowlist-check.mjs');
const fixtures = join(here, '__fixtures__', 'outbound-allowlist');

async function check(root, ...args) {
  const result = await run(process.execPath, [script, '--json', '--root', join(fixtures, root), ...args], {
    maxBuffer: 4 * 1024 * 1024,
  }).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (error) => ({ code: error.code, stdout: error.stdout }),
  );
  return { ...result, report: JSON.parse(result.stdout) };
}

test('passes local and user-configured third-party endpoints', async () => {
  const { code, report } = await check('pass');
  assert.equal(code, 0);
  assert.equal(report.violations.length, 0);
  assert.equal(report.errors.length, 0);
});

test('reports an upstream OpenBitFun endpoint', async () => {
  const { code, report } = await check('fail');
  assert.equal(code, 1);
  assert.equal(report.violations.length, 1);
  assert.equal(report.violations[0].host, 'api.openbitfun.com');
  assert.equal(report.violations[0].file, 'src/app.ts');
});

test('ignores comment-only historical endpoints', async () => {
  const { code, report } = await check('comment');
  assert.equal(code, 0);
  assert.equal(report.violations.length, 0);
});

test('accepts an exact host and file allowlist entry', async () => {
  const { code, report } = await check('allowlist', '--allowlist', join(fixtures, 'allowlist', 'allowlist.json'));
  assert.equal(code, 0);
  assert.equal(report.allowed.length, 1);
  assert.match(report.allowed[0].reason, /Fixture only/);
});

test('rejects a wildcard host allowlist entry', async () => {
  const { code, report } = await check('fail', '--allowlist', join(fixtures, 'broad-allowlist.json'));
  assert.equal(code, 2);
  assert.match(report.errors.join('\n'), /exact hostname/);
});

test('rejects a non-specific allowlist reason', async () => {
  const { code, report } = await check('fail', '--allowlist', join(fixtures, 'short-reason-allowlist.json'));
  assert.equal(code, 2);
  assert.match(report.errors.join('\n'), /reason is required/);
});

test('masks Rust test modules but not test-only helper functions', async () => {
  const { code, report } = await check('rust');
  assert.equal(code, 1);
  assert.deepEqual(
    report.violations.map((violation) => violation.token),
    [
      'https://api.openbitfun.com/production',
      'https://api.openbitfun.com/helper',
      'https://api.openbitfun.com/after-tests',
    ],
  );
});
