import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test, { mock } from 'node:test';
import {
  DEFAULT_QUIT_WATCHDOG_TIMEOUT_MS,
  QUIT_WATCHDOG_ESCALATION_EXTRA_MS,
  QUIT_WATCHDOG_MAX_TIMEOUT_MS,
  QUIT_WATCHDOG_MIN_TIMEOUT_MS,
  buildQuitWatchdogWorkerScript,
  createQuitWatchdog,
  resolveQuitWatchdogTimeoutMs,
} from './quitWatchdog.ts';

const ENV_VAR = 'FLINT_QUIT_WATCHDOG_TIMEOUT_MS';

test('resolveQuitWatchdogTimeoutMs defaults, clamps, and honors an explicit disable', () => {
  assert.equal(resolveQuitWatchdogTimeoutMs({}), DEFAULT_QUIT_WATCHDOG_TIMEOUT_MS);
  assert.equal(resolveQuitWatchdogTimeoutMs({ [ENV_VAR]: '   ' }), DEFAULT_QUIT_WATCHDOG_TIMEOUT_MS);
  assert.equal(resolveQuitWatchdogTimeoutMs({ [ENV_VAR]: 'not-a-number' }), DEFAULT_QUIT_WATCHDOG_TIMEOUT_MS);
  // Explicit disable stays available for QA, but is never the default.
  assert.equal(resolveQuitWatchdogTimeoutMs({ [ENV_VAR]: '0' }), 0);
  assert.equal(resolveQuitWatchdogTimeoutMs({ [ENV_VAR]: '-5' }), 0);
  assert.equal(resolveQuitWatchdogTimeoutMs({ [ENV_VAR]: '45000' }), 45_000);
  assert.equal(resolveQuitWatchdogTimeoutMs({ [ENV_VAR]: '500' }), QUIT_WATCHDOG_MIN_TIMEOUT_MS);
  assert.equal(
    resolveQuitWatchdogTimeoutMs({ [ENV_VAR]: '99999999' }),
    QUIT_WATCHDOG_MAX_TIMEOUT_MS,
  );
});

test('quit watchdog escalates app.exit then process.exit exactly once, in order', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logs: string[] = [];
  const calls: string[] = [];
  const wd = createQuitWatchdog({
    timeoutMs: 5_000,
    log: message => logs.push(message),
    exitNow: () => calls.push('app.exit'),
    hardExit: () => calls.push('process.exit'),
    spawnWorker: () => null,
  });
  assert.equal(wd.armed, false);
  wd.arm('unit-test');
  assert.equal(wd.armed, true);
  assert.ok(logs.some(l => l.includes('quit watchdog armed') && l.includes('unit-test')));

  t.mock.timers.tick(4_999);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, ['app.exit']);
  assert.ok(logs.some(l => l.includes('WATCHDOG: shutdown exceeded 5000ms; forcing app.exit(0)')));

  t.mock.timers.tick(QUIT_WATCHDOG_ESCALATION_EXTRA_MS - 1);
  assert.deepEqual(calls, ['app.exit']);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, ['app.exit', 'process.exit']);
  assert.ok(logs.some(l => l.includes('process survived app.exit; calling process.exit(0)')));

  // One-shot: later ticks must not re-fire, and re-arm while armed is a no-op.
  t.mock.timers.tick(120_000);
  wd.arm();
  assert.deepEqual(calls, ['app.exit', 'process.exit']);
});

test('quit watchdog arm/disarm cycles stay one-shot per arm and cancel escalations', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: string[] = [];
  const wd = createQuitWatchdog({
    timeoutMs: 1_000,
    exitNow: () => calls.push('app.exit'),
    hardExit: () => calls.push('process.exit'),
    spawnWorker: () => null,
  });
  wd.arm();
  wd.disarm();
  assert.equal(wd.armed, false);
  t.mock.timers.tick(60_000);
  assert.deepEqual(calls, []);

  wd.arm();
  assert.equal(wd.armed, true);
  t.mock.timers.tick(1_000);
  assert.deepEqual(calls, ['app.exit']);
  wd.disarm();
  t.mock.timers.tick(60_000);
  assert.deepEqual(calls, ['app.exit'], 'disarm must cancel the pending hard-exit stage');
});

test('a disabled budget (0ms) makes arm() a no-op', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: string[] = [];
  const wd = createQuitWatchdog({
    timeoutMs: 0,
    exitNow: () => calls.push('app.exit'),
    hardExit: () => calls.push('process.exit'),
    spawnWorker: () => {
      calls.push('worker');
      return null;
    },
  });
  wd.arm('qa-disable');
  t.mock.timers.tick(600_000);
  assert.deepEqual(calls, []);
  assert.equal(wd.armed, false);
});

test('quit watchdog arms the worker-thread killer with the escalated deadline', () => {
  const spawned: Array<{ script: string; timeoutMs: number }> = [];
  let terminated = 0;
  const wd = createQuitWatchdog({
    timeoutMs: 2_000,
    log: () => {},
    exitNow: () => {},
    hardExit: () => {},
    spawnWorker: (script, timeoutMs) => {
      spawned.push({ script, timeoutMs });
      return { terminate: () => { terminated += 1; } };
    },
  });
  wd.arm();
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].timeoutMs, 2_000 + QUIT_WATCHDOG_ESCALATION_EXTRA_MS);
  assert.match(spawned[0].script, /worker_threads/);
  assert.match(spawned[0].script, /SIGKILL/);
  assert.match(spawned[0].script, /process\.exit\(0\)/);
  wd.disarm();
  assert.equal(terminated, 1, 'disarm must terminate the armed worker');
});

test('quit watchdog keeps in-process timers working when the worker cannot spawn', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logs: string[] = [];
  const calls: string[] = [];
  const wd = createQuitWatchdog({
    timeoutMs: 1_000,
    log: message => logs.push(message),
    exitNow: () => calls.push('app.exit'),
    hardExit: () => calls.push('process.exit'),
    spawnWorker: () => {
      throw new Error('worker_threads unavailable');
    },
  });
  wd.arm();
  assert.ok(logs.some(l => l.includes('worker-thread killer unavailable')));
  t.mock.timers.tick(1_000 + QUIT_WATCHDOG_ESCALATION_EXTRA_MS);
  assert.deepEqual(calls, ['app.exit', 'process.exit']);
});

// Real end-to-end proof for the layer the timers cannot provide: a host whose
// main thread is parked in a synchronous loop (timers and I/O dead, exactly
// like a native-call hang) must still be killed by the worker-thread watchdog.
test('worker-thread watchdog kills a hung host while its event loop is blocked', () => {
  const victim = `
    const { Worker } = require('node:worker_threads');
    new Worker(process.env.FLINT_WATCHDOG_WORKER_SCRIPT, {
      eval: true,
      workerData: { timeoutMs: 300 },
    });
    const start = Date.now();
    while (Date.now() - start < 10_000) { /* hang the main thread */ }
    process.exit(7); // A healthy host would only reach this after the hang.
  `;
  const result = spawnSync(process.execPath, ['-e', victim], {
    env: { ...process.env, FLINT_WATCHDOG_WORKER_SCRIPT: buildQuitWatchdogWorkerScript() },
    timeout: 15_000,
    encoding: 'utf8',
  });
  // POSIX: killed by signal SIGKILL. Windows: TerminateProcess exit code 1.
  const killedByWatchdog = result.signal === 'SIGKILL' || result.status === 1;
  assert.ok(
    killedByWatchdog,
    `expected the worker watchdog to terminate the hung host (status=${result.status}, signal=${result.signal})`,
  );
  assert.notEqual(result.status, 7, 'the hung host must never reach its own exit');
});
