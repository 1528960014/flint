'use strict';

const { spawn } = require('node:child_process');
const { browserCommand } = require('./browser-command');

const DEFAULT_WAIT_MS = 30000;
const MAX_REPLY_BYTES = 96 * 1024 * 1024;

/** Runs one CLI command and returns the parsed `data` of its JSON reply. */
function invoke(binary, args, { input, timeout = DEFAULT_WAIT_MS, env, children, signal, browser = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const cmd = browser ? browserCommand(binary, args, env) : { binary, args, env: env ?? process.env };
    const child = spawn(cmd.binary, cmd.args, { windowsHide: true, env: cmd.env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    children?.add(child);
    let out = '', size = 0, settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      children?.delete(child);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, Object.assign(new Error('No answer within ' + timeout + ' ms.'), { code: 'TIMEOUT' }));
    }, timeout);
    const abort = () => {
      child.kill();
      finish(reject, signal.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_REPLY_BYTES) { child.kill(); return finish(reject, new Error('The reply is too large.')); }
      out += chunk;
    });
    let diagnostic = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { if (diagnostic.length < 512) diagnostic += chunk.slice(0, 512); });
    child.stdin?.on('error', () => {}); // Early admission refusal can close stdin.
    child.on('error', err => finish(reject, new Error('Cannot run ' + binary + ' (' + (err.code ?? err.message) + ')')));
    child.on('close', () => {
      if (settled) return;
      if (!out && diagnostic.startsWith('Flint browser guard:')) {
        return finish(reject, Object.assign(new Error(diagnostic.trim()), { code: 'BROWSER_BUSY' }));
      }
      let reply;
      try { reply = JSON.parse(out); } catch { return finish(reject, new Error('The command printed no JSON reply.')); }
      if (reply.ok ?? reply.success) return finish(resolve, reply.data);
      const error = new Error(String(reply.error?.message ?? reply.error ?? 'Command refused'));
      if (reply.error?.code) Object.assign(error, { code: reply.error.code, details: reply.error.details, disposition: reply.error.disposition, suggestion: reply.error.suggestion });
      finish(reject, error);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

function foregroundInterruption(report) {
  const stopped = report?.stopped;
  const last = stopped?.reason === 'foreground_taken' ? report.results?.[stopped.index] : undefined;
  const body = last?.data ?? last?.error ?? report;
  const action = body?.after_action ?? body?.details?.after_action ?? body;
  const foreground = action?.details?.foreground ?? report?.details?.foreground;
  if (foreground?.outcome !== 'taken' && report?.stopped?.reason !== 'foreground_taken') return;
  return Object.assign(new Error('The background app took the foreground. Ask the user to switch back to their working window. Check what the last action did before continuing. Do not repeat it automatically.'), {
    code: 'FOREGROUND_TAKEN', details: { ...action?.details, ...(last ? { batch_index: stopped.index } : {}) },
    disposition: { delivery: action?.disposition?.delivery ?? 'unknown', retry: 'unsafe' },
  });
}

module.exports = { invoke, foregroundInterruption };
