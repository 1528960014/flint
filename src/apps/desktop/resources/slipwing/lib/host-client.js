'use strict';

const net = require('node:net');
const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { pipePath, tokenPath } = require('./host-paths');

const START_WAIT_MS = 8000;

function readToken() {
  try { return readFileSync(tokenPath(), 'utf8').trim(); } catch { return undefined; }
}

/** Sends one request to the host and returns its data. A host that is not running fails with code HOST_NOT_RUNNING. */
function request(op, body = {}, { token = readToken(), timeout = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipePath());
    let text = '';
    let timer;
    const fail = err => { clearTimeout(timer); socket.destroy(); reject(err); };
    if (timeout) timer = setTimeout(() => fail(Object.assign(new Error('The host did not answer within ' + timeout + ' ms.'), { code: 'TIMEOUT' })), timeout);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify({ token, op, ...body }) + '\n'));
    socket.on('data', chunk => {
      text += chunk;
      const end = text.indexOf('\n');
      if (end < 0) return;
      clearTimeout(timer);
      socket.end();
      let reply;
      try { reply = JSON.parse(text.slice(0, end)); } catch { return reject(new Error('The host sent an unreadable reply.')); }
      if (reply.ok) return resolve(reply.data);
      reject(Object.assign(new Error(reply.error?.message ?? 'The host refused the request.'), { code: reply.error?.code, details: reply.error?.details }));
    });
    socket.on('error', err => fail(['ENOENT', 'ECONNREFUSED'].includes(err.code)
      ? Object.assign(new Error('The host is not running. host start starts it; run --detach starts it on its own.'), { code: 'HOST_NOT_RUNNING' })
      : err));
    socket.on('close', () => { if (!text.includes('\n')) fail(Object.assign(new Error('The host closed the connection.'), { code: 'HOST_NOT_RUNNING' })); });
  });
}

async function running() {
  try { return await request('status', {}, { timeout: 3000 }); } catch (err) {
    if (err.code === 'HOST_NOT_RUNNING') return undefined;
    throw err;
  }
}

/**
 * Starts the host in the background, without a window, unless one is running; returns its status. A host that has just
 * started listens a moment before its token is in the state folder, so a refused token while it starts means wait.
 */
async function ensureHost(workflowPath) {
  const now = await running();
  const epoch = process.env.SLIPWING_GUARD_EPOCH;
  if (now && epoch && epoch !== now.epoch) {
    // Never take over an independent host. Only retire the previous generation
    // of this same Flint process through the authenticated host channel.
    if (!now.epoch || now.flintOwner !== Number(process.env.SLIPWING_OWNER_PID)) {
      throw Object.assign(new Error('Another host owns this workspace. Wait for it to exit.'), { code: 'HOST_BUSY' });
    }
    await request('stop', { expectedEpoch: now.epoch }, { timeout: 3000 });
    const until = Date.now() + START_WAIT_MS;
    while (Date.now() < until) {
      await delay(100);
      const status = await running();
      if (!status) break;
      if (status.epoch === epoch) return status;
      if (Date.now() >= until) throw Object.assign(new Error('Previous host is still stopping.'), { code:'HOST_BUSY' });
    }
  } else if (now) return now;
  const child = spawn(process.execPath, [workflowPath, 'host', 'serve'], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
  child.unref();
  const until = Date.now() + START_WAIT_MS;
  for (;;) {
    let status;
    try { status = await running(); } catch (err) {
      if (err.code !== 'TOKEN_REFUSED' || Date.now() > until) throw err;
    }
    if (status && epoch && epoch !== status.epoch) throw Object.assign(new Error('A different host became active.'), { code:'HOST_BUSY' });
    if (status) return status;
    if (Date.now() > until) throw Object.assign(new Error('The host did not start within ' + START_WAIT_MS + ' ms.'), { code: 'TIMEOUT' });
    await delay(100);
  }
}

module.exports = { request, running, ensureHost, readToken };
