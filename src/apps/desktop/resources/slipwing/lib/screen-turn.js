'use strict';

const { openSync, writeSync, closeSync, readFileSync, rmSync, utimesSync, statSync, mkdirSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { stateDir } = require('./routine-store');

const HEARTBEAT_MS = 2000;
const STALE_MS = 15000;
const POLL_MS = 250;

const turnPath = () => join(stateDir(), 'screen-turn.json');

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/**
 * One run at a time on the real mouse and keyboard. Any number of runs work in the background side by side; the first
 * step of a run that takes the mouse and keyboard waits while another run holds them, and that run keeps them until
 * it ends or stops to wait for the user. Two runs on the screen at once would click and type into each other's
 * windows.
 *
 * The turn is a file in the state folder with the holding run's process id and a heartbeat in its modification time.
 * A holder whose process is gone or whose heartbeat stopped for STALE_MS is passed over, so a run that crashed
 * never blocks the screen.
 */
function createScreenTurn({ path = turnPath(), alive = isAlive, now = Date.now, sleep = delay, heartbeatMs = HEARTBEAT_MS } = {}) {
  const token = randomBytes(8).toString('hex');
  let held = false, closed = false, beat;

  function holder() {
    try { return { ...JSON.parse(readFileSync(path, 'utf8')), beat: statSync(path).mtimeMs }; } catch { return undefined; }
  }

  const stale = other => !alive(other.pid) || now() - other.beat > STALE_MS;

  function passOver(other) {
    const again = holder();
    if (again?.token === other.token) rmSync(path, { force: true });
  }

  /** Takes the turn when nobody holds it; false while another live run does. */
  function tryTake(what) {
    if (held) return true;
    mkdirSync(dirname(path), { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      let fd;
      try { fd = openSync(path, 'wx'); } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const other = holder();
        if (other && !stale(other)) return false;
        if (other) passOver(other);
        continue;
      }
      try { writeSync(fd, JSON.stringify({ pid: process.pid, token, since: new Date(now()).toISOString(), what })); } finally { closeSync(fd); }
      held = true;
      beat = setInterval(() => { try { const at = new Date(); utimesSync(path, at, at); } catch { /* The next take passes over a stopped heartbeat. */ } }, heartbeatMs);
      beat.unref?.();
      return true;
    }
    return false;
  }

  function busy(other, waitedMs) {
    const who = other ? 'another task (process ' + other.pid + (other.what ? ', at ' + other.what : '') + ', since ' + other.since + ')' : 'another task';
    return Object.assign(new Error('The mouse and keyboard are in use by ' + who + '; this run waited ' + Math.round(waitedMs / 1000) +
      ' s and sent nothing. Run the remaining steps again once it finishes.'), { code: 'INPUT_BUSY', details: { holder: other && { pid: other.pid, since: other.since, what: other.what } } });
  }

  /** Waits for the turn and takes it. Resolves with how long it waited, in ms. */
  async function take(what, { limitMs } = {}) {
    const started = now();
    let other;
    while (!tryTake(what)) {
      other = holder() ?? other;
      if (closed) throw busy(other, now() - started);
      if (limitMs !== undefined && now() - started >= limitMs) throw busy(other, now() - started);
      await sleep(POLL_MS);
    }
    return now() - started;
  }

  /** Gives the turn back; the next step that needs the mouse and keyboard takes it again. */
  function release() {
    if (beat) clearInterval(beat);
    beat = undefined;
    if (!held) return;
    held = false;
    try {
      if (holder()?.token === token) rmSync(path, { force: true });
    } catch { /* A file left behind stops getting a heartbeat and is passed over. */ }
  }

  /** Gives the turn back for good: a step still waiting for it stops. */
  function close() {
    closed = true;
    release();
  }

  return { take, tryTake, release, close, held: () => held, holder };
}

module.exports = { createScreenTurn, turnPath };
