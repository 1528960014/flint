import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test, { mock, type TestContext } from 'node:test';
import type { HostEventEnvelope } from '../../src/protocol.ts';

const READY = 'flint://daemon-ready';
const LAGGED = 'flint://event-stream-lagged';
const LIMIT = 256;
const blob = 'x'.repeat(1024);

class Child extends EventEmitter {
  stdin = new PassThrough();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  signalCode = null;
  killed = false;

  send(frame: unknown) {
    this.stdout.emit('data', Buffer.from(JSON.stringify(frame) + '\n'));
  }

  event(event: string, payload: unknown = {}) {
    this.send({ jsonrpc: '2.0', method: 'host/event', params: { event, payload } });
  }

  reply(id: string, result: unknown) {
    this.send({ jsonrpc: '2.0', id, result });
  }

  requestId(): string {
    return JSON.parse(this.stdin.read().toString()).id;
  }

  exit() {
    this.exitCode = 1;
    this.emit('exit', this.exitCode, null);
  }

  kill() {
    this.killed = true;
    this.exit();
  }
}

const spawn = mock.fn(() => new Child());
mock.module('node:child_process', { namedExports: { spawn, execFile: () => { throw new Error('Unexpected real process cleanup in fixture'); } } });
const { FlintDaemonClient } = await import('../../src/daemonClient.ts');

function setup(t: TestContext) {
  const children: Child[] = [];
  spawn.mock.mockImplementation(() => {
    const child = new Child();
    children.push(child);
    return child;
  });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = (ms: number) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  const attempts: number[] = [];
  const events: HostEventEnvelope[] = [];
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    autoRestart: true,
    maxRestartAttempts: 2,
    restartBaseDelayMs: 10,
    maxLineBytes: LIMIT,
    onStateChange: (state, _detail, attempt) => {
      if (state === 'recovering') attempts.push(attempt!);
    },
    onHostEvent: event => events.push(event),
  });
  t.after(async () => {
    // These children have no OS PID; complete their simulated exit instead
    // of waiting for a force-kill or a timer on the frozen fixture clock.
    const stopped = client.stopAndWait(0);
    for (const child of children) if (child.exitCode === null) child.exit();
    await stopped;
  });
  client.start();
  return { client, children, events, attempts, tick };
}

test('daemon transport: ready/crash loops exhaust the budget and forward ready once per child', t => {
  const { client, children, events, attempts, tick } = setup(t);
  for (const delay of [10, 20, 8_000]) {
    const child = children.at(-1)!;
    child.event(READY);
    child.event(READY);
    child.exit();
    tick(delay);
  }
  assert.deepEqual(attempts, [1, 2]);
  assert.equal(children.length, 3);
  assert.deepEqual(events.map(e => e.event), [READY, READY, READY]);
  assert.equal(client.getConnectionState(), 'disconnected');
});

test('daemon transport: only continuous uptime since the first ready restores the budget', t => {
  const { children, attempts, tick } = setup(t);
  children[0].exit();
  tick(10);
  tick(60_000); // Time spent starting must not restore the budget.
  children[1].event(READY);
  tick(29_999);
  children[1].exit();
  tick(20);
  children[2].event(READY);
  tick(29_999);
  children[2].event(READY); // Must not postpone the stability threshold either.
  tick(1);
  children[2].emit('error', new Error('daemon failed'));
  assert.deepEqual(attempts, [1, 2, 1]);
  tick(10);
  assert.equal(children.length, 4);
});

test('daemon transport: a child draining after stop cannot publish events or settle new requests', async t => {
  const { client, children, events, attempts } = setup(t);
  const [old] = children;
  const stopped = client.stopAndWait();
  client.start();
  const current = children[1];
  const reply = client.invoke('echo');
  const id = current.requestId();

  old.event(READY);
  old.event('large', { blob });
  old.reply(id, 'stale');
  old.exit();
  await stopped;
  assert.equal(client.getConnectionState(), 'starting');
  assert.deepEqual(events, []);
  assert.deepEqual(attempts, []);
  current.event(READY);
  current.reply(id, 'current');
  assert.equal(await reply, 'current');
  assert.deepEqual(events.map(e => e.event), [READY]);
});

test('daemon transport: oversized notifications signal lag even when idle; only exact replies reject', async t => {
  const { client, children: [child], events } = setup(t);
  const lag = {
    event: LAGGED,
    payload: { dropped: 1, droppedCount: 1, reason: 'oversized_event_frame', limitBytes: LIMIT },
  };
  child.event('large', { blob });
  assert.deepEqual(events, [lag]);

  const kept = client.invoke('keep');
  const keptId = child.requestId();
  const oversized = client.invoke('large-reply');
  const largeId = child.requestId();
  child.event('large', { id: keptId, blob });
  child.reply(largeId, { method: 'host/event', id: keptId, blob });
  await assert.rejects(oversized, /response for 'large-reply' exceeded maximum line size/);
  child.reply(largeId, { blob }); // A late response is not the sole pending caller's.
  assert.deepEqual(events, [lag, lag]);

  // A truncated prefix without routing fields cannot safely identify a caller.
  child.send({ jsonrpc: '2.0', result: { id: keptId, blob }, id: largeId });
  assert.deepEqual(events[2], {
    event: LAGGED,
    payload: { dropped: 1, droppedCount: 1, reason: 'uncorrelated_oversized_frame',
      limitBytes: LIMIT, inFlightRequests: 1 },
  });
  child.reply(keptId, 'ok');
  assert.equal(await kept, 'ok');
});

test('daemon transport: daemon lag notifications preserve metadata and expose both count names', t => {
  const { children: [child], events } = setup(t);
  const meta = { reason: 'broadcast_lag', sessionId: 'session' };
  child.event(LAGGED, { ...meta, droppedCount: 4 });
  child.event(LAGGED, { ...meta, dropped: 2 });
  assert.deepEqual(events, [4, 2].map(count => ({
    event: LAGGED, payload: { ...meta, dropped: count, droppedCount: count },
  })));
});

test('daemon transport: rejects an oversized UTF-8 request before writing or waiting for a reply', async t => {
  const { client, children: [child] } = setup(t);
  child.event(READY, { maxRequestBytes: 200 });
  await assert.rejects(client.invoke('large', { text: '猫'.repeat(100) }, 0), /frame exceeds 200 bytes/);
  assert.equal(child.stdin.readableLength, 0);
  const reply = client.invoke('small');
  child.reply(child.requestId(), 1);
  assert.equal(await reply, 1);
});

test('daemon transport: stopAndWait logs the graceful shutdown stages and resolves on exit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children: Child[] = [];
  spawn.mock.mockImplementation(() => {
    const child = new Child();
    children.push(child);
    return child;
  });
  const logs: Array<{ level: string; message: string }> = [];
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    onHostEvent: () => {},
    onLog: (level, message) => logs.push({ level, message }),
  });
  client.start();
  const [child] = children;
  const stopped = client.stopAndWait(1_000);
  assert.ok(
    logs.some(l => l.level === 'info' && l.message.includes('daemon_shutdown sent') && l.message.includes('1000ms')),
    logs.map(l => l.message).join('|'),
  );
  child.exit();
  await stopped;
  assert.ok(logs.some(l => l.level === 'info' && l.message.includes('exit confirmed (graceful)')));
});

test('daemon transport: stopAndWait escalates to force termination when the grace expires', async t => {
  if (process.platform === 'win32') {
    t.skip('fixture forbids real taskkill; the forced path is covered on posix');
    return;
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children: Child[] = [];
  spawn.mock.mockImplementation(() => {
    const child = new Child();
    children.push(child);
    return child;
  });
  const logs: Array<{ level: string; message: string }> = [];
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    onHostEvent: () => {},
    onLog: (level, message) => logs.push({ level, message }),
  });
  client.start();
  // The fixture has no OS pid; forceTerminateDaemon bails out silently without
  // one, so give this child a pid to exercise the real posix kill path.
  children[0].pid = 4242;
  const stopped = client.stopAndWait(1_000);
  t.mock.timers.tick(1_000); // grace expires -> forceTerminateDaemon -> kill
  await stopped;
  assert.equal(children[0].killed, true, 'the daemon must be force-killed after the grace');
  assert.ok(logs.some(l => l.level === 'warn' && l.message.includes('grace expired; force terminating')));
  assert.ok(logs.some(l => l.level === 'warn' && l.message.includes('exit confirmed (forced)')));
});
